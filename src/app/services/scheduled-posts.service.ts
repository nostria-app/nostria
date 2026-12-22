import { isPlatformBrowser } from '@angular/common';
import { DestroyRef, Injectable, InjectionToken, PLATFORM_ID, inject, signal } from '@angular/core';
import { DBSchema, IDBPDatabase, openDB } from 'idb';
import { Event, UnsignedEvent, getEventHash, nip19, verifyEvent } from 'nostr-tools';
import { PublishService } from './publish.service';

export interface ScheduledPost {
  id: string;
  events: Event[];
  relayUrls: string[][];
  nextEvent: number;
  attempts: number;
  retryAt: number;
  leaseUntil: number;
  claim: number;
  paused?: boolean;
}

// NIP-40: a delayed launch must not send expired content, including its media.
export function scheduledExpiration(events: Event[]): number {
  return Math.min(...events.flatMap(event => event.tags
    .filter(tag => tag[0] === 'expiration').map(tag => Number(tag[1]) * 1000)));
}

type SignEvent = (event: UnsignedEvent) => Promise<Event>;

export async function signScheduledEvent(event: UnsignedEvent, sign: SignEvent): Promise<Event> {
  const expectedId = getEventHash(event);
  const signed = await sign(event);
  if (signed?.id !== expectedId) {
    throw new Error($localize`:@@scheduled.invalid:Choose a future time and sign the post again.`);
  }
  return signed;
}

interface ScheduledPostsDatabase extends DBSchema {
  posts: { key: string; value: ScheduledPost };
}

export const SCHEDULED_POSTS_DATABASE = new InjectionToken<string>('Scheduled posts database', {
  providedIn: 'root',
  factory: () => 'nostria-scheduled-posts',
});

@Injectable({ providedIn: 'root' })
export class ScheduledPostsService {
  private readonly publisher = inject(PublishService);
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly databaseName = inject(SCHEDULED_POSTS_DATABASE);
  private readonly destroyRef = inject(DestroyRef);
  private database?: Promise<IDBPDatabase<ScheduledPostsDatabase>>;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private started = false;
  private destroyed = false;
  private readonly _posts = signal<ScheduledPost[]>([]);
  readonly posts = this._posts.asReadonly();
  private readonly _now = signal(Date.now());
  readonly now = this._now.asReadonly();
  private readonly _error = signal(false);
  readonly error = this._error.asReadonly();
  private readonly wake = () => { void this.processDue(); };

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      clearTimeout(this.timer);
      if (this.isBrowser) {
        window.removeEventListener('online', this.wake);
        document.removeEventListener('visibilitychange', this.wake);
      }
      void this.database?.then(db => db.close(), () => undefined);
    });
  }

  start(): void {
    if (!this.isBrowser || this.started) return;
    this.started = true;
    window.addEventListener('online', this.wake);
    document.addEventListener('visibilitychange', this.wake);
    this.wake();
  }

  private db(): Promise<IDBPDatabase<ScheduledPostsDatabase>> {
    if (!this.isBrowser) throw new Error('Scheduled posts require local device storage');
    this.database ??= openDB<ScheduledPostsDatabase>(this.databaseName, 1, {
      upgrade(db) { db.createObjectStore('posts', { keyPath: 'id' }); },
    }).catch(error => {
      this.database = undefined;
      throw error;
    });
    return this.database;
  }

  async refresh(): Promise<void> {
    const posts = await (await this.db()).getAll('posts');
    this._now.set(Date.now());
    this._posts.set(posts.sort((a, b) => a.events[0].created_at - b.events[0].created_at));
  }

  private validate(events: Event[]): void {
    const first = events[0];
    if (!first || !Number.isSafeInteger(first.created_at) || first.created_at * 1000 <= Date.now() ||
      events.some(event => event.pubkey !== first.pubkey ||
        event.created_at !== first.created_at || !verifyEvent(structuredClone(event)))) {
      throw new Error($localize`:@@scheduled.invalid:Choose a future time and sign the post again.`);
    }
    if (!(scheduledExpiration(events) > first.created_at * 1000)) {
      throw new Error($localize`:@@scheduled.expiration:Expiration must be after the scheduled time.`);
    }
  }

  async add(events: Event[]): Promise<void> {
    this.validate(events);
    // Capture the author's destinations now; account switching must not change delivery.
    const relayUrls = await Promise.all(events.map(event => this.resolveRelays(event)));
    const db = await this.db();
    if (events[0].created_at * 1000 <= Date.now()) {
      throw new Error($localize`:@@scheduled.invalid:Choose a future time and sign the post again.`);
    }
    const tx = db.transaction('posts', 'readwrite');
    if (await tx.store.getKey(events[0].id)) {
      await tx.done;
      throw new Error($localize`:@@scheduled.changed:Schedule changed or post already exists. Refresh and try again.`);
    }
    await tx.store.add({
      id: events[0].id, events, relayUrls, nextEvent: 0, attempts: 0, retryAt: 0, leaseUntil: 0, claim: 0,
    });
    await tx.done;
    await this.refresh();
    this.armTimer();
  }

  private async resolveRelays(event: Event): Promise<string[]> {
    const urls = await this.publisher.getRelayUrlsForPublish(event, { useOptimizedRelays: false });
    if (!urls.length) {
      throw new Error($localize`:@@scheduled.noRelays:Configure a write relay before scheduling a post.`);
    }
    return urls;
  }

  async reschedule(original: ScheduledPost, createdAt: number, sign: SignEvent): Promise<void> {
    if (original.claim || createdAt === original.events[0].created_at ||
      !Number.isSafeInteger(createdAt) || createdAt * 1000 <= Date.now()) {
      throw new Error($localize`:@@scheduled.invalid:Choose a future time and sign the post again.`);
    }
    if (scheduledExpiration(original.events) <= createdAt * 1000) {
      throw new Error($localize`:@@scheduled.expiration:Expiration must be after the scheduled time.`);
    }
    const events: Event[] = [];
    for (const event of original.events) {
      const { kind, pubkey } = event;
      let content = event.content;
      let tags = event.tags.map(tag => [...tag]);
      if (events.length) {
        // NIP-19 / NIP-18: the companion note quotes the newly signed media ID.
        const reference = ({ id, pubkey: author, kind }: Event) =>
          'nostr:' + nip19.neventEncode({ id, author, kind });
        content = content.replace(reference(original.events[0]), reference(events[0]));
        tags = tags.map(tag => tag[0] === 'q' && tag[1] === original.id
          ? ['q', events[0].id, ...tag.slice(2)] : tag);
      }
      events.push(await signScheduledEvent({ kind, pubkey, content, tags, created_at: createdAt }, sign));
    }
    await this.replace(original, events);
  }

  async replace(original: ScheduledPost, events: Event[]): Promise<void> {
    this.validate(events);
    if (original.claim || events[0].pubkey !== original.events[0].pubkey) {
      throw new Error($localize`:@@scheduled.changed:Schedule changed or post already exists. Refresh and try again.`);
    }
    // Keep pinned destinations unless an edit changes who is mentioned or adds a media event.
    const mentions = (event: Event) => event.tags.filter(tag => tag[0] === 'p')
      .map(tag => tag[1]).sort().join(',');
    const relayUrls = await Promise.all(events.map(event => {
      const index = original.events.findIndex(previous => previous.kind === event.kind &&
        mentions(previous) === mentions(event));
      return index < 0 ? this.resolveRelays(event) : original.relayUrls[index];
    }));
    // Never hold a transaction while waiting on a signer. The original may have been
    // canceled, claimed for delivery or paused in a different tab in the meantime.
    const tx = (await this.db()).transaction('posts', 'readwrite');
    const current = await tx.store.get(original.id);
    const id = events[0].id;
    if (!current || current.claim || current.paused !== original.paused ||
      current.events.length !== original.events.length ||
      current.events.some((event, index) => event.id !== original.events[index].id) ||
      events[0].created_at * 1000 <= Date.now() ||
      (id !== original.id && await tx.store.getKey(id))) {
      await tx.done;
      throw new Error($localize`:@@scheduled.changed:Schedule changed or post already exists. Refresh and try again.`);
    }
    await tx.store.put({ ...current, id, events, relayUrls });
    if (id !== original.id) await tx.store.delete(original.id);
    await tx.done;
    await this.refresh();
    this.armTimer();
  }

  async setPaused(id: string, paused: boolean): Promise<void> {
    const tx = (await this.db()).transaction('posts', 'readwrite');
    const post = await tx.store.get(id);
    if (!post || post.leaseUntil > Date.now()) {
      await tx.done;
      throw new Error($localize`:@@scheduled.busy:This post is being published. Try again shortly.`);
    }
    // Invalidate an expired lease so its late result cannot overwrite the pause.
    const claim = post.leaseUntil ? post.claim + 1 : post.claim;
    await tx.store.put({ ...post, paused, retryAt: 0, leaseUntil: 0, claim });
    await tx.done;
    await this.refresh();
    this.armTimer();
  }

  async cancel(id: string): Promise<void> {
    const tx = (await this.db()).transaction('posts', 'readwrite');
    const post = await tx.store.get(id);
    if (post && post.leaseUntil > Date.now()) {
      await tx.done;
      throw new Error($localize`:@@scheduled.busy:This post is being published. Try again shortly.`);
    }
    await tx.store.delete(id);
    await tx.done;
    await this.refresh();
    this.armTimer();
  }

  async retry(id: string): Promise<void> {
    const tx = (await this.db()).transaction('posts', 'readwrite');
    const post = await tx.store.get(id);
    if (post && post.leaseUntil <= Date.now()) {
      await tx.store.put({ ...post, retryAt: 0 });
    }
    await tx.done;
    await this.processDue();
  }

  private dueAt(post: ScheduledPost): number {
    if (post.paused || scheduledExpiration(post.events) <= Date.now()) return Infinity;
    return Math.max(post.events[0].created_at * 1000, post.retryAt, post.leaseUntil);
  }

  async processDue(): Promise<void> {
    if (!this.isBrowser || this.running || this.destroyed) return;
    this.running = true;
    clearTimeout(this.timer);
    try {
      await this.refresh();
      const due = this.posts().filter(post => this.dueAt(post) <= Date.now());
      for (const candidate of due) {
        if (this.destroyed) break;
        // An IndexedDB transaction claims each item across tabs. An interrupted attempt
        // can be retried after the lease expires, always with the same signed event ID.
        const db = await this.db();
        const tx = db.transaction('posts', 'readwrite');
        const post = await tx.store.get(candidate.id);
        const now = Date.now();
        if (!post || this.dueAt(post) > now) {
          await tx.done;
          continue;
        }
        post.leaseUntil = now + 60_000;
        post.claim++;
        await tx.store.put(post);
        await tx.done;
        await this.refresh();
        try {
          while (post.nextEvent < post.events.length) {
            if (scheduledExpiration(post.events) <= Date.now()) {
              post.leaseUntil = 0;
              await this.saveClaim(post);
              break;
            }
            const result = await this.publisher.publish(post.events[post.nextEvent], {
              relayUrls: post.relayUrls[post.nextEvent], useOptimizedRelays: false,
            });
            if (!result.success) throw new Error('No relay accepted the scheduled post');
            post.nextEvent++;
            post.leaseUntil = Date.now() + 60_000;
            if (!await this.saveClaim(post)) break;
          }
          if (post.nextEvent === post.events.length) await this.saveClaim(post, true);
        } catch {
          post.attempts++;
          post.retryAt = Date.now() + Math.min(300_000, 30_000 * 2 ** Math.min(post.attempts - 1, 4));
          post.leaseUntil = 0;
          await this.saveClaim(post);
        }
      }
      if (due.length) await this.refresh();
      this._error.set(false);
    } catch {
      this._error.set(true);
    } finally {
      this.running = false;
      this.armTimer();
    }
  }

  private async saveClaim(post: ScheduledPost, remove = false): Promise<boolean> {
    const tx = (await this.db()).transaction('posts', 'readwrite');
    const current = await tx.store.get(post.id);
    const owned = current?.claim === post.claim;
    if (owned) {
      if (remove) await tx.store.delete(post.id);
      else await tx.store.put(post);
    }
    await tx.done;
    return owned;
  }

  private armTimer(): void {
    if (!this.started || this.destroyed) return;
    clearTimeout(this.timer);
    // Also poll for changes made in another tab and clock changes after device sleep.
    const next = this.error() ? Date.now() + 15_000 :
      Math.min(Date.now() + 15_000, ...this.posts().map(post => this.dueAt(post)));
    this.timer = setTimeout(this.wake, Math.max(100, next - Date.now()));
  }
}
