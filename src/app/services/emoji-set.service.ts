import { inject, OnDestroy, signal, Service } from '@angular/core';
import { DataService } from './data.service';
import { DatabaseService } from './database.service';
import { UserDataService } from './user-data.service';
import { NostrService } from './nostr.service';
import { Event as NostrEvent } from 'nostr-tools';
import { LoggerService } from './logger.service';

interface EmojiSet {
  id: string;
  title: string;
  emojis: Map<string, string>; // shortcode -> URL
  event: NostrEvent;
}

export interface EmojiSetGroup {
  id: string;
  title: string;
  emojis: { shortcode: string; url: string }[];
}

interface EmojiPreferences {
  byShortcode: Map<string, string>;
  groups: EmojiSetGroup[];
}

@Service()
export class EmojiSetService implements OnDestroy {
  private readonly data = inject(DataService);
  private readonly database = inject(DatabaseService);
  private readonly userData = inject(UserDataService);
  private readonly nostr = inject(NostrService);
  private readonly logger = inject(LoggerService);

  // Cache for emoji sets by event ID
  private emojiSetCache = new Map<string, EmojiSet>();

  // Cache for user's preferred emoji sets (kind 10030)
  private readonly userEmojiPreferences = new Map<string, {
    result: Promise<EmojiPreferences>;
    expires: number;
  }>();

  // Pending requests to prevent duplicate fetches
  private pendingRequests = new Map<string, Promise<EmojiSet | null>>();

  // Store interval handle for cleanup
  private cacheCleanupIntervalHandle: ReturnType<typeof setInterval> | null = null;

  /**
   * Signal that increments whenever the user's emoji preferences change.
   * Components can use this in an effect() to reload emoji data.
   */
  readonly preferencesChanged = signal(0);

  constructor() {
    // Clean up cache periodically
    this.cacheCleanupIntervalHandle = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this.userEmojiPreferences) {
        if (entry.expires <= now) this.userEmojiPreferences.delete(key);
      }
      if (this.emojiSetCache.size > 100) {
        this.logger.debug(`Emoji set cache size: ${this.emojiSetCache.size}`);
        // Clear half of the cache if it gets too large
        if (this.emojiSetCache.size > 200) {
          const keysToDelete = Array.from(this.emojiSetCache.keys()).slice(0, 100);
          keysToDelete.forEach(key => this.emojiSetCache.delete(key));
          this.logger.info('Cleared emoji set cache due to size limit');
        }
      }
    }, 60000);
  }

  ngOnDestroy(): void {
    if (this.cacheCleanupIntervalHandle) {
      clearInterval(this.cacheCleanupIntervalHandle);
      this.cacheCleanupIntervalHandle = null;
    }
  }

  /**
   * Fetch an emoji set by its addressable identifier (kind:pubkey:d-tag)
   */
  async getEmojiSet(pubkey: string, identifier: string): Promise<EmojiSet | null> {
    const cacheKey = `30030:${pubkey}:${identifier}`;

    // Check cache first
    if (this.emojiSetCache.has(cacheKey)) {
      return this.emojiSetCache.get(cacheKey)!;
    }

    // Check if we're already fetching this set
    if (this.pendingRequests.has(cacheKey)) {
      return this.pendingRequests.get(cacheKey)!;
    }

    // Create new fetch promise
    const fetchPromise = this.fetchEmojiSet(pubkey, identifier);
    this.pendingRequests.set(cacheKey, fetchPromise);

    try {
      const result = await fetchPromise;
      return result;
    } finally {
      this.pendingRequests.delete(cacheKey);
    }
  }

  private async fetchEmojiSet(pubkey: string, identifier: string): Promise<EmojiSet | null> {
    try {
      const cacheKey = `30030:${pubkey}:${identifier}`;

      // Try to get from database first using DataService method
      const event = await this.data.getEventByPubkeyAndKindAndReplaceableEvent(
        pubkey,
        30030,
        identifier,
        { save: true, cache: false }
      );

      if (!event) {
        this.logger.warn(`Emoji set not found: ${cacheKey}`);
        return null;
      }

      // Parse emoji tags
      const emojis = new Map<string, string>();
      const title = event.event.tags.find(tag => tag[0] === 'title')?.[1] || event.event.tags.find(tag => tag[0] === 'd')?.[1] || 'Untitled';

      for (const tag of event.event.tags) {
        if (tag[0] === 'emoji' && tag[1] && tag[2]) {
          emojis.set(tag[1], tag[2]);
        }
      }

      const emojiSet: EmojiSet = {
        id: cacheKey,
        title,
        emojis,
        event: event.event,
      };

      // Cache the result
      this.emojiSetCache.set(cacheKey, emojiSet);

      return emojiSet;
    } catch (error) {
      this.logger.error('Error fetching emoji set:', error);
      return null;
    }
  }

  async getUserEmojiSets(pubkey: string): Promise<Map<string, string>> {
    return (await this.getPreferences(pubkey)).byShortcode;
  }

  async getUserEmojiSetsGrouped(pubkey: string): Promise<EmojiSetGroup[]> {
    return (await this.getPreferences(pubkey)).groups;
  }

  // All reaction buttons in a feed share the same in-flight NIP-51 request,
  // including the common case where the account has no emoji preferences.
  private getPreferences(pubkey: string): Promise<EmojiPreferences> {
    const cached = this.userEmojiPreferences.get(pubkey);
    if (cached && cached.expires > Date.now()) return cached.result;

    const result = this.loadPreferences(pubkey).catch(error => {
      this.logger.error('Error fetching user emoji sets:', error);
      return { byShortcode: new Map<string, string>(), groups: [] };
    });
    const entry = { result, expires: Infinity };
    this.userEmojiPreferences.set(pubkey, entry);
    result.then(preferences => {
      entry.expires = Date.now() + (preferences.groups.length ? 300_000 : 30_000);
    });
    return result;
  }

  private async loadPreferences(pubkey: string): Promise<EmojiPreferences> {
    const record = await this.userData.getEventByPubkeyAndKind(pubkey, 10030, { save: true });
    const groups: EmojiSetGroup[] = [];
    const byShortcode = new Map<string, string>();
    if (!record) return { groups, byShortcode };

    for (const [tag, shortcode, url] of record.event.tags) {
      if (tag === 'emoji' && shortcode && url) byShortcode.set(shortcode, url);
    }
    if (byShortcode.size) {
      const emojis = Array.from(byShortcode, ([shortcode, url]) => ({ shortcode, url }));
      groups.push({ id: 'inline', title: 'My Emojis', emojis });
    }

    const seen = new Set<string>();
    for (const [tag, address] of record.event.tags) {
      if (tag !== 'a' || !address?.startsWith('30030:') || seen.has(address)) continue;
      seen.add(address);
      const [, author, ...parts] = address.split(':');
      const identifier = parts.join(':');
      if (!author || !identifier) continue;
      const set = await this.getEmojiSet(author, identifier);
      if (!set) continue;
      const emojis = Array.from(set.emojis, ([shortcode, url]) => ({ shortcode, url }));
      groups.push({ id: set.id, title: set.title, emojis });
      for (const [shortcode, url] of set.emojis) {
        if (!byShortcode.has(shortcode)) byShortcode.set(shortcode, url);
      }
    }
    return { groups, byShortcode };
  }

  /**
   * Look up the emoji-set-address (kind:pubkey:d-tag) for a given shortcode in the user's installed sets.
   * Returns the address string if the emoji belongs to a known set, or undefined.
   */
  async getEmojiSetAddressForShortcode(userPubkey: string, shortcode: string): Promise<string | undefined> {
    const { groups } = await this.getPreferences(userPubkey);
    return groups.find(group =>
      group.id !== 'inline' && group.emojis.some(emoji => emoji.shortcode === shortcode)
    )?.id;
  }

  /**
   * Clear emoji set cache for a specific user and notify listeners
   */
  clearUserCache(pubkey: string): void {
    this.userEmojiPreferences.delete(pubkey);
    this.preferencesChanged.update(v => v + 1);
  }

  /**
   * Clear all emoji set caches
   */
  clearAllCaches(): void {
    this.emojiSetCache.clear();
    this.userEmojiPreferences.clear();
    this.preferencesChanged.update(v => v + 1);
  }

  /**
   * Check if a specific emoji set is installed in the user's kind 10030 preferences.
   * @param pubkey The user's pubkey
   * @param setATagValue The 'a' tag value, e.g. '30030:<author>:<d-tag>'
   */
  async isEmojiSetInstalled(pubkey: string, setATagValue: string): Promise<boolean> {
    try {
      const emojiListRecord = await this.database.getEventByPubkeyAndKind(pubkey, 10030);
      if (!emojiListRecord) return false;

      return emojiListRecord.tags.some(
        tag => tag[0] === 'a' && tag[1] === setATagValue
      );
    } catch (error) {
      this.logger.error('Error checking emoji set installation:', error);
      return false;
    }
  }

  /**
   * Preload user's emoji sets in the background
   * This should be called when the app initializes or when the user logs in
   */
  async preloadUserEmojiSets(pubkey: string): Promise<void> {
    try {
      this.logger.info('Preloading emoji sets for user:', pubkey);
      const emojis = await this.getUserEmojiSets(pubkey);
      this.logger.info(`Preloaded ${emojis.size} emojis from user's sets`);
    } catch (error) {
      this.logger.error('Failed to preload user emoji sets:', error);
    }
  }
}
