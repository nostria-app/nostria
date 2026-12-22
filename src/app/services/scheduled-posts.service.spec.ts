import { EnvironmentInjector, PLATFORM_ID, createEnvironmentInjector, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { deleteDB } from 'idb';
import { Event, UnsignedEvent, finalizeEvent, generateSecretKey, nip19, verifyEvent } from 'nostr-tools';
import { PublishService } from './publish.service';
import { SCHEDULED_POSTS_DATABASE, ScheduledPostsService } from './scheduled-posts.service';

describe('ScheduledPostsService', () => {
  const databaseName = 'nostria-scheduled-posts-test';
  const secret = generateSecretKey();
  let now: number;
  let service: ScheduledPostsService;
  const publisher = {
    getRelayUrlsForPublish: vi.fn<PublishService['getRelayUrlsForPublish']>(),
    publish: vi.fn<PublishService['publish']>(),
  } satisfies Pick<PublishService, 'publish' | 'getRelayUrlsForPublish'>;

  function setup(platform = 'browser'): ScheduledPostsService {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(),
        { provide: PLATFORM_ID, useValue: platform },
        { provide: SCHEDULED_POSTS_DATABASE, useValue: databaseName },
        { provide: PublishService, useValue: publisher }],
    });
    return TestBed.inject(ScheduledPostsService);
  }

  function event(content = 'Scheduled note', kind = 1): Event {
    return structuredClone(finalizeEvent({ kind, content, tags: [], created_at: now / 1000 + 60 }, secret));
  }

  beforeEach(async () => {
    now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    publisher.getRelayUrlsForPublish.mockReset().mockResolvedValue(['wss://author.example']);
    publisher.publish.mockReset().mockImplementation(async event => ({
      success: true, event, relayResults: new Map([['wss://author.example', { success: true }]]),
    }));
    await deleteDB(databaseName);
    service = setup();
  });

  afterEach(async () => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    await deleteDB(databaseName);
  });

  it('persists signed events without publishing early, then sends the exact payload and destinations', async () => {
    const signed = event();
    await service.add([signed]);
    await service.processDue();
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(service.posts()[0].events[0]).toEqual(signed);
    now += 60_000;
    await service.processDue();
    expect(publisher.publish).toHaveBeenCalledWith(signed, {
      relayUrls: ['wss://author.example'], useOptimizedRelays: false,
    });
    expect(service.posts()).toEqual([]);
  });

  it('delivers overdue posts after restart without an account or signer', async () => {
    const signed = event();
    await service.add([signed]);
    TestBed.resetTestingModule();
    service = setup();
    now += 3_600_000;
    service.start();
    await vi.waitFor(() => expect(publisher.publish).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(service.posts()).toEqual([]));
  });

  it('automatically wakes for a changed deadline while the app stays open', async () => {
    const original = event();
    await service.add([original]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      service.start();
      await vi.waitUntil(() => vi.getTimerCount() > 0);
      const due = now / 1000 + 5;
      await service.reschedule(service.posts()[0], due, sign);
      now += 4999;
      await vi.advanceTimersByTimeAsync(4999);
      expect(publisher.publish).not.toHaveBeenCalled();
      now++;
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitUntil(() => service.posts().length === 0);
      expect(publisher.publish).toHaveBeenCalledTimes(1);
      expect(publisher.publish.mock.calls[0][0].created_at).toBe(due);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps failed posts and retries with the original timestamp and signature', async () => {
    const signed = event();
    publisher.publish.mockResolvedValueOnce({ success: false, event: signed, relayResults: new Map() });
    await service.add([signed]);
    now += 60_000;
    await service.processDue();
    expect(service.posts()[0].attempts).toBe(1);
    await service.processDue();
    expect(publisher.publish).toHaveBeenCalledTimes(1);
    now += 30_000;
    await service.processDue();
    expect(publisher.publish.mock.calls[1][0]).toEqual(signed);
    expect(service.posts()).toEqual([]);
  });

  it('never sends a canceled post', async () => {
    const signed = event();
    await service.add([signed]);
    await service.cancel(signed.id);
    now += 60_000;
    await service.processDue();
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('keeps paused work across launches and publishes overdue work only on resume', async () => {
    const signed = event();
    await service.add([signed]);
    await service.setPaused(signed.id, true);
    TestBed.resetTestingModule();
    service = setup();
    now += 90_000;
    await service.processDue();
    expect(service.posts()[0].paused).toBe(true);
    expect(publisher.publish).not.toHaveBeenCalled();
    await service.setPaused(signed.id, false);
    await service.processDue();
    expect(publisher.publish.mock.calls[0][0]).toEqual(signed);
    expect(service.posts()).toEqual([]);
  });

  const sign = async (unsigned: UnsignedEvent) => finalizeEvent(unsigned, secret);

  it('replaces content and attachments atomically at the same time, retaining the paused state', async () => {
    const before = event('First draft');
    await service.add([before]);
    await service.setPaused(before.id, true);
    const [post] = service.posts();
    const image = event('New image', 20);
    const note = event('New caption');
    await service.replace(post, [image, note]);
    expect(service.posts()).toHaveLength(1);
    expect(service.posts()[0]).toMatchObject({
      id: image.id, events: [image, note], paused: true,
      relayUrls: [['wss://author.example'], ['wss://author.example']],
    });
    await service.replace(service.posts()[0], [note]);
    await service.setPaused(note.id, false);
    now += 60_000;
    await service.processDue();
    expect(publisher.publish.mock.calls.map(([event]) => event.id)).toEqual([note.id]);
  });

  it('keeps the signed original on invalid companion signatures, account switches or missing media relays', async () => {
    const before = event();
    await service.add([before]);
    const [post] = service.posts();
    const image = event('Photo', 20);
    const other = finalizeEvent({ kind: 1, content: 'Other', tags: [], created_at: before.created_at },
      generateSecretKey());
    await expect(service.replace(post, [image, { ...before, content: 'Invalid' }])).rejects.toThrow();
    await expect(service.replace(post, [other])).rejects.toThrow();
    publisher.getRelayUrlsForPublish.mockResolvedValueOnce([]);
    await expect(service.replace(post, [image, before])).rejects.toThrow();
    await service.refresh();
    expect(service.posts()).toEqual([post]);
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('rejects a stale edit even if only the media companion changed', async () => {
    const photo = event('Photo', 20);
    await service.add([photo, event('First note')]);
    const [post] = service.posts();
    const note = event('Changed elsewhere');
    await service.replace(post, [photo, note]);
    await expect(service.replace(post, [event('Stale change')])).rejects.toThrow();
    await service.refresh();
    expect(service.posts()[0].events).toEqual([photo, note]);
  });

  it('re-signs media and both companion references while preserving the saved relays and pause', async () => {
    const media = event('Photo', 20);
    const reference = (event: Event) => nip19.neventEncode({
      id: event.id, kind: event.kind, author: event.pubkey,
    });
    const note = finalizeEvent({
      kind: 1, created_at: media.created_at, content: 'Photo\n\nnostr:' + reference(media),
      tags: [['q', media.id, '', media.pubkey]],
    }, secret);
    await service.add([media, note]);
    await service.setPaused(media.id, true);
    const later = media.created_at + 60;
    await service.reschedule(service.posts()[0], later, sign);
    expect(service.posts()).toHaveLength(1);
    const [post] = service.posts();
    const [photo, companion] = post.events;
    expect(post.paused).toBe(true);
    expect(post.id).toBe(photo.id);
    expect(photo.id).not.toBe(media.id);
    expect(companion.content).toBe('Photo\n\nnostr:' + reference(photo));
    expect(companion.tags).toEqual([['q', photo.id, '', media.pubkey]]);
    expect(post.events.every(event => event.created_at === later && verifyEvent(event))).toBe(true);
    expect(publisher.getRelayUrlsForPublish).toHaveBeenCalledTimes(2);
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('preserves originals on rejection, unexpected signer changes, and duplicate times for identical posts', async () => {
    const original = event();
    await service.add([original]);
    now += 10_000;
    const duplicate = event();
    await service.add([duplicate]);
    const [post] = service.posts();
    await expect(service.reschedule(post, duplicate.created_at, sign)).rejects.toThrow();
    await expect(service.reschedule(post, duplicate.created_at + 1,
      async () => { throw new Error('Declined'); })).rejects.toThrow('Declined');
    await expect(service.reschedule(post, duplicate.created_at + 2,
      async unsigned => sign({ ...unsigned, content: 'changed' }))).rejects.toThrow();
    await service.refresh();
    expect(service.posts().map(post => post.id)).toEqual([original.id, duplicate.id]);
  });

  it('does not reinsert a post canceled while waiting for the signer', async () => {
    const original = event();
    await service.add([original]);
    await expect(service.reschedule(service.posts()[0], original.created_at + 60, async unsigned => {
      await service.cancel(original.id);
      return sign(unsigned);
    })).rejects.toThrow();
    await service.refresh();
    expect(service.posts()).toEqual([]);
  });

  it('blocks scheduling past expiration and retains expired posts without sending on late launch', async () => {
    const expiration = now / 1000 + 120;
    const signed = finalizeEvent({ kind: 1, content: 'Temporary', created_at: expiration - 60,
      tags: [['expiration', String(expiration)]] }, secret);
    await service.add([signed]);
    await expect(service.reschedule(service.posts()[0], expiration, sign)).rejects.toThrow();
    now = expiration * 1000;
    await service.processDue();
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(service.posts()[0].attempts).toBe(0);
  });

  it('rejects past dates, invalid signatures, and missing destinations', async () => {
    const signed = event();
    await expect(service.add([{ ...signed, sig: '0'.repeat(128) }])).rejects.toThrow();
    publisher.getRelayUrlsForPublish.mockResolvedValueOnce([]);
    await expect(service.add([signed])).rejects.toThrow();
    now += 60_000;
    await expect(service.add([signed])).rejects.toThrow();
    expect(service.posts()).toEqual([]);
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('checkpoints a media story before retrying its companion note', async () => {
    const media = event('Media', 20);
    const note = event('Companion');
    await service.add([media, note]);
    publisher.publish.mockResolvedValueOnce({ success: true, event: media, relayResults: new Map() });
    publisher.publish.mockRejectedValueOnce(new Error('offline'));
    now += 60_000;
    await service.processDue();
    expect(service.posts()[0].nextEvent).toBe(1);
    await service.retry(media.id);
    expect(publisher.publish.mock.calls.map(call => call[0].id)).toEqual([media.id, note.id, note.id]);
  });

  it('does not race overlapping delivery checks or allow cancellation during delivery', async () => {
    const signed = event();
    await service.add([signed]);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    publisher.publish.mockImplementationOnce(async event => {
      await pending;
      return { success: true, event, relayResults: new Map() };
    });
    now += 60_000;
    const processing = service.processDue();
    await vi.waitFor(() => expect(publisher.publish).toHaveBeenCalledTimes(1));
    await service.processDue();
    await expect(service.cancel(signed.id)).rejects.toThrow();
    finish();
    await processing;
    expect(publisher.publish).toHaveBeenCalledTimes(1);
  });

  it('does not access browser storage or publish during SSR', async () => {
    TestBed.resetTestingModule();
    service = setup('server');
    service.start();
    await service.processDue();
    expect(service.posts()).toEqual([]);
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('claims delivery across independent app instances sharing the same database', async () => {
    const signed = event();
    await service.add([signed]);
    const otherInjector = createEnvironmentInjector([ScheduledPostsService], TestBed.inject(EnvironmentInjector));
    const other = otherInjector.get(ScheduledPostsService);
    now += 60_000;
    try {
      await Promise.all([service.processDue(), other.processDue()]);
      expect(publisher.publish).toHaveBeenCalledTimes(1);
    } finally { otherInjector.destroy(); }
  });

  it('does not restore canceled work when an expired delivery attempt fails later', async () => {
    const signed = event();
    await service.add([signed]);
    let fail!: () => void;
    const pending = new Promise<void>((_, reject) => { fail = () => reject(new Error('offline')); });
    publisher.publish.mockImplementationOnce(async event => {
      await pending;
      return { success: true, event, relayResults: new Map() };
    });
    now += 60_000;
    const processing = service.processDue();
    await vi.waitFor(() => expect(publisher.publish).toHaveBeenCalledTimes(1));
    now += 60_000;
    await service.cancel(signed.id);
    fail();
    await processing;
    expect(service.posts()).toEqual([]);
  });
});
