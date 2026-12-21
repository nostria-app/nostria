import '@angular/compiler';
import { signal } from '@angular/core';
import { FeedService, FeedItem } from './feed.service';
import { Event } from 'nostr-tools';

describe('FeedService', () => {
  // FeedService has a heavy constructor with many injected deps.
  // For these unit tests, bypass the constructor and set only the fields needed
  // by handleFollowingIncrementalUpdate.
  function createServiceForIncrementalFollowingTests(): FeedService {
    const service = Object.create(FeedService.prototype) as FeedService;

    (service as any).accountState = {
      muted: () => false,
    };
    (service as any).appState = {
      feedHasInitialContent: signal(false),
    };
    (service as any)._feedData = signal(new Map<string, FeedItem>());
    (service as any)._hasInitialContent = signal(false);

    const map = new Map<string, unknown>();
    (service as any).eventProcessor = {
      shouldAcceptEvent: () => true,
    };

    (service as any).saveEventToDatabase = vi.fn();
    return service;
  }

  function makeEvent(id: string, createdAt: number, kind = 1): Event {
    return {
      id,
      kind,
      created_at: createdAt,
      pubkey: 'pubkey',
      content: '',
      tags: [],
      sig: 'sig',
    } as unknown as Event;
  }

  function createServiceForNewEventsTests(): FeedService {
    const service = Object.create(FeedService.prototype) as FeedService;

    (service as any).accountState = {
      muted: () => false,
    };

    const dataMap = new Map<string, FeedItem>();
    (service as any).data = dataMap;
    (service as any)._feedData = signal(new Map<string, FeedItem>());
    (service as any)._activeFeedId = signal<string | null>(null);
    (service as any)._feedsPageActive = signal(true);
    (service as any).eventProcessor = {
      shouldAcceptEvent: () => true,
    };

    (service as any).logger = {
      debug: () => { },
      info: () => { },
      warn: () => { },
      error: () => { },
    };

    return service;
  }

  function createServiceForFeedSyncTests() {
    const service = Object.create(FeedService.prototype) as FeedService;

    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    (service as any).logger = logger;

    return { service, logger };
  }

  function createServiceForPaginationTests(): FeedService {
    const service = Object.create(FeedService.prototype) as FeedService;

    (service as any).logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    return service;
  }

  describe('handleFollowingIncrementalUpdate', () => {
    it('renders events directly when initialLoadComplete=true and feed is empty', () => {
      const service = createServiceForIncrementalFollowingTests();

      const feedData: any = {
        feed: { id: 'feed-following', kinds: [1] },
        events: signal<Event[]>([]),
        pendingEvents: signal<Event[]>([]),
        initialLoadComplete: true,
      };

      const originalMap = (service as any)._feedData();
      originalMap.set(feedData.feed.id, feedData);

      (service as any).handleFollowingIncrementalUpdate(feedData, [
        makeEvent('e1', 10),
        makeEvent('e2', 20),
      ]);

      expect(feedData.events().map((e: Event) => e.id)).toEqual(['e2', 'e1']);
      expect(feedData.pendingEvents().length).toBe(0);
      expect((service as any)._feedData()).not.toBe(originalMap);
    });

    it('queues events when initialLoadComplete=true and feed already has events', () => {
      const service = createServiceForIncrementalFollowingTests();

      const feedData: any = {
        feed: { id: 'feed-following', kinds: [1] },
        events: signal<Event[]>([makeEvent('existing', 50)]),
        pendingEvents: signal<Event[]>([]),
        initialLoadComplete: true,
      };

      (service as any).handleFollowingIncrementalUpdate(feedData, [
        makeEvent('newer', 100),
        makeEvent('older', 25),
      ]);

      expect(feedData.events().map((e: Event) => e.id)).toEqual(['existing']);
      expect(feedData.pendingEvents().map((e: Event) => e.id)).toEqual(['newer', 'older']);
    });
  });

  it('fills the tail from late Following batches before requesting another time window', async () => {
    const service = createServiceForPaginationTests();
    const events = signal([makeEvent('first', 75), makeEvent('last', 50)]);
    const pendingEvents = signal([
      makeEvent('newer', 100), makeEvent('between', 60), makeEvent('last', 50),
      makeEvent('older', 25), makeEvent('same-second', 50), makeEvent('older', 25),
    ]);
    const loaded = await service.loadMoreFollowingEvents({
      feed: {
        id: 'following', type: 'notes', label: 'Following', icon: 'people', source: 'following',
        relayConfig: 'account', kinds: [1], createdAt: 1, updatedAt: 1,
      },
      events, pendingEvents, filter: null, subscription: null,
    });
    expect(loaded).toBe(true);
    expect(events().map(event => event.id)).toEqual(['first', 'last', 'same-second', 'older']);
    expect(pendingEvents().map(event => event.id)).toEqual(['newer', 'between']);
  });

  describe('checkForNewEvents', () => {
    it('should not skip feeds without a persistent subscription', async () => {
      const service = createServiceForNewEventsTests();

      const feedData: any = {
        feed: { id: 'custom-feed', kinds: [0], source: 'custom', customUsers: ['pubkey1'] },
        events: signal<Event[]>([makeEvent('e1', 100)]),
        pendingEvents: signal<Event[]>([]),
        subscription: null, // Custom feeds don't have persistent subscriptions
        lastCheckTimestamp: 100,
        initialLoadComplete: true,
        isCheckingForNewEvents: signal(false),
      };

      (service as any).data.set('custom-feed', feedData);
      (service as any)._activeFeedId.set('custom-feed');

      // Mock checkColumnForNewEvents to track if it's called
      let checkColumnCalled = false;
      (service as any).checkColumnForNewEvents = vi.fn().mockImplementation(async () => { checkColumnCalled = true; });

      await (service as any).checkForNewEvents();

      expect(checkColumnCalled).toBe(true);
    });

    it('should skip feeds where initial load is not complete', async () => {
      const service = createServiceForNewEventsTests();

      const feedData: any = {
        feed: { id: 'custom-feed', kinds: [0], source: 'custom' },
        events: signal<Event[]>([]),
        pendingEvents: signal<Event[]>([]),
        subscription: null,
        lastCheckTimestamp: 100,
        initialLoadComplete: false, // Still loading
        isCheckingForNewEvents: signal(false),
      };

      (service as any).data.set('custom-feed', feedData);
      (service as any)._activeFeedId.set('custom-feed');

      (service as any).checkColumnForNewEvents = vi.fn();

      await (service as any).checkForNewEvents();

      expect((service as any).checkColumnForNewEvents).not.toHaveBeenCalled();
    });
  });

  describe('shouldUseSyncedFeeds', () => {
    it('should keep local custom feeds when synced feeds only contain defaults', () => {
      const { service } = createServiceForFeedSyncTests();

      const localFeeds = [
        { id: 'default-feed-for-you', updatedAt: 1000 },
        { id: 'feed-custom', updatedAt: 1000 },
      ] as any;
      const syncedFeeds = [
        { id: 'default-feed-for-you', updatedAt: 2000 },
        { id: 'default-feed-following', updatedAt: 2000 },
      ] as any;

      expect((service as any).shouldUseSyncedFeeds(localFeeds, syncedFeeds)).toBe(false);
    });

    it('should use newer synced feeds when they include custom feeds too', () => {
      const { service } = createServiceForFeedSyncTests();

      const localFeeds = [
        { id: 'default-feed-for-you', updatedAt: 1000 },
        { id: 'feed-custom', updatedAt: 1000 },
      ] as any;
      const syncedFeeds = [
        { id: 'default-feed-for-you', updatedAt: 2000 },
        { id: 'feed-custom', updatedAt: 2000 },
      ] as any;

      expect((service as any).shouldUseSyncedFeeds(localFeeds, syncedFeeds)).toBe(true);
    });

    it('should ignore synced feeds when they are not newer', () => {
      const { service, logger } = createServiceForFeedSyncTests();

      const localFeeds = [
        { id: 'default-feed-for-you', updatedAt: 2000 },
        { id: 'feed-custom', updatedAt: 2000 },
      ] as any;
      const syncedFeeds = [
        { id: 'default-feed-for-you', updatedAt: 1000 },
        { id: 'default-feed-following', updatedAt: 1000 },
      ] as any;

      expect((service as any).shouldUseSyncedFeeds(localFeeds, syncedFeeds)).toBe(false);
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe('shouldUseBackupFeeds', () => {
    it('should restore backup when current feeds only contain defaults', () => {
      const { service } = createServiceForFeedSyncTests();

      const currentFeeds = [
        { id: 'default-feed-for-you' },
        { id: 'default-feed-following' },
      ] as any;
      const backupFeeds = [
        { id: 'default-feed-for-you' },
        { id: 'feed-custom' },
      ] as any;

      expect((service as any).shouldUseBackupFeeds(currentFeeds, backupFeeds)).toBe(true);
    });

    it('should not restore backup when current feeds already contain the same custom feed ids', () => {
      const { service } = createServiceForFeedSyncTests();

      const currentFeeds = [
        { id: 'default-feed-for-you' },
        { id: 'feed-custom' },
      ] as any;
      const backupFeeds = [
        { id: 'default-feed-for-you' },
        { id: 'feed-custom' },
      ] as any;

      expect((service as any).shouldUseBackupFeeds(currentFeeds, backupFeeds)).toBe(false);
    });
  });

  describe('loadMoreEvents', () => {
    it('should keep following feeds pageable after an empty older window', async () => {
      const service = createServiceForPaginationTests();

      const feedData: any = {
        feed: { id: 'feed-following', source: 'following' },
        isLoadingMore: signal(false),
        hasMore: signal(true),
      };

      (service as any).data = new Map([[feedData.feed.id, feedData]]);
      (service as any).loadMoreFollowingEvents = vi.fn().mockResolvedValue(false);

      await service.loadMoreEvents(feedData.feed.id);

      expect((service as any).loadMoreFollowingEvents).toHaveBeenCalledWith(feedData);
      expect(feedData.hasMore()).toBe(true);
    });
  });

  describe('feed type configuration', () => {
    it('returns poll defaults for the polls feed type', () => {
      const service = Object.create(FeedService.prototype) as FeedService;

      expect(service.getFeedType('polls')).toEqual({
        label: 'Polls',
        icon: 'poll',
        kinds: [1068, 6969],
      });
    });

    it('includes polls in the available feed types list', () => {
      const service = Object.create(FeedService.prototype) as FeedService;

      expect(service.getFeedTypes()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: 'polls',
            label: 'Polls',
            icon: 'poll',
            kinds: [1068, 6969],
          }),
        ])
      );
    });
  });

  describe('updateFeedIncremental - reactivity', () => {
    it('should trigger _feedData reactivity when queuing events to pending', () => {
      const service = createServiceForIncrementalFollowingTests();
      (service as any).logger = {
        debug: () => { },
        info: () => { },
        warn: () => { },
        error: () => { },
      };

      const existingEvent = makeEvent('existing', 50);
      const feedData: any = {
        feed: { id: 'custom-feed', kinds: [0] },
        events: signal<Event[]>([existingEvent]),
        pendingEvents: signal<Event[]>([]),
        initialLoadComplete: true,
        lastTimestamp: Date.now(),
      };

      // Track the initial _feedData reference
      const initialFeedData = (service as any)._feedData();

      // Build a userEventsMap with new events
      const userEventsMap = new Map<string, Event[]>();
      userEventsMap.set('pubkey1', [makeEvent('new-1', 100, 0)]);

      (service as any).updateFeedIncremental(userEventsMap, feedData, 1, 1);

      // Pending events should have the new event
      expect(feedData.pendingEvents().length).toBe(1);
      expect(feedData.pendingEvents()[0].id).toBe('new-1');

      // _feedData signal should have been updated (new reference)
      const updatedFeedData = (service as any)._feedData();
      expect(updatedFeedData).not.toBe(initialFeedData);
    });

    it('should trigger _feedData reactivity when merging events directly', () => {
      const service = createServiceForIncrementalFollowingTests();
      (service as any).logger = {
        debug: () => { },
        info: () => { },
        warn: () => { },
        error: () => { },
      };

      const feedData: any = {
        feed: { id: 'custom-feed', kinds: [0] },
        events: signal<Event[]>([]),
        pendingEvents: signal<Event[]>([]),
        initialLoadComplete: false,
        lastTimestamp: Date.now(),
      };

      // Track the initial _feedData reference
      const initialFeedData = (service as any)._feedData();

      const userEventsMap = new Map<string, Event[]>();
      userEventsMap.set('pubkey1', [makeEvent('new-1', 100, 0)]);

      (service as any).updateFeedIncremental(userEventsMap, feedData, 1, 1);

      // Events should be merged directly
      expect(feedData.events().length).toBe(1);
      expect(feedData.events()[0].id).toBe('new-1');

      // _feedData signal should have been updated (new reference)
      const updatedFeedData = (service as any)._feedData();
      expect(updatedFeedData).not.toBe(initialFeedData);
    });
  });

  describe('finalizeIncrementalFeed - reactivity', () => {
    it('should trigger _feedData reactivity when queuing events to pending', () => {
      const service = createServiceForIncrementalFollowingTests();
      (service as any).logger = {
        debug: () => { },
        info: () => { },
        warn: () => { },
        error: () => { },
      };
      (service as any).saveCachedEvents = vi.fn();
      (service as any).updateColumnLastRetrieved = vi.fn();

      const existingEvent = makeEvent('existing', 50);
      const feedData: any = {
        feed: { id: 'custom-feed', kinds: [0] },
        events: signal<Event[]>([existingEvent]),
        pendingEvents: signal<Event[]>([]),
        initialLoadComplete: true,
        isRefreshing: signal(true),
        lastTimestamp: Date.now(),
      };

      const initialFeedData = (service as any)._feedData();

      const userEventsMap = new Map<string, Event[]>();
      userEventsMap.set('pubkey1', [makeEvent('new-1', 100, 0)]);

      (service as any).finalizeIncrementalFeed(userEventsMap, feedData);

      // Pending events should have the new event
      expect(feedData.pendingEvents().length).toBe(1);
      expect(feedData.pendingEvents()[0].id).toBe('new-1');

      // _feedData signal should have been updated (new reference)
      const updatedFeedData = (service as any)._feedData();
      expect(updatedFeedData).not.toBe(initialFeedData);
    });

    it('should trigger _feedData reactivity when merging events directly on empty feed', () => {
      const service = createServiceForIncrementalFollowingTests();
      (service as any).logger = {
        debug: () => { },
        info: () => { },
        warn: () => { },
        error: () => { },
      };
      (service as any).saveCachedEvents = vi.fn();
      (service as any).updateColumnLastRetrieved = vi.fn();

      const feedData: any = {
        feed: { id: 'custom-feed', kinds: [0] },
        events: signal<Event[]>([]),
        pendingEvents: signal<Event[]>([]),
        initialLoadComplete: false,
        isRefreshing: signal(true),
        lastTimestamp: Date.now(),
      };

      const initialFeedData = (service as any)._feedData();

      const userEventsMap = new Map<string, Event[]>();
      userEventsMap.set('pubkey1', [makeEvent('new-1', 100, 0)]);

      (service as any).finalizeIncrementalFeed(userEventsMap, feedData);

      // Events should be merged directly
      expect(feedData.events().length).toBe(1);
      expect(feedData.events()[0].id).toBe('new-1');

      // _feedData signal should have been updated (new reference)
      const updatedFeedData = (service as any)._feedData();
      expect(updatedFeedData).not.toBe(initialFeedData);

      // isRefreshing should be set to false
      expect(feedData.isRefreshing()).toBe(false);
    });

    it('should mark initialLoadComplete and stop refreshing after finalize', () => {
      const service = createServiceForIncrementalFollowingTests();
      (service as any).logger = {
        debug: () => { },
        info: () => { },
        warn: () => { },
        error: () => { },
      };
      (service as any).saveCachedEvents = vi.fn();
      (service as any).updateColumnLastRetrieved = vi.fn();

      const feedData: any = {
        feed: { id: 'custom-feed', kinds: [0] },
        events: signal<Event[]>([]),
        pendingEvents: signal<Event[]>([]),
        initialLoadComplete: false,
        isRefreshing: signal(true),
      };

      const userEventsMap = new Map<string, Event[]>();
      // Empty map - no events fetched

      (service as any).finalizeIncrementalFeed(userEventsMap, feedData);

      expect(feedData.initialLoadComplete).toBe(true);
      expect(feedData.isRefreshing()).toBe(false);
    });
  });

  describe('checkColumnForNewEvents', () => {
    it('should use lastCheckTimestamp as sinceTimestamp, not currentTime', async () => {
      const service = createServiceForNewEventsTests();

      const lastCheck = Math.floor(Date.now() / 1000) - 60; // 60 seconds ago
      const feedData: any = {
        feed: { id: 'custom-feed', kinds: [0], source: 'custom', customUsers: ['pubkey1'] },
        events: signal<Event[]>([makeEvent('e1', lastCheck - 10)]),
        pendingEvents: signal<Event[]>([]),
        lastCheckTimestamp: lastCheck,
        initialLoadComplete: true,
      };

      (service as any).data.set('custom-feed', feedData);

      // Track which sinceTimestamp is passed to fetchNewEventsForCustom
      let capturedSinceTimestamp: number | undefined;
      (service as any).fetchNewEventsForCustom = vi.fn().mockImplementation(async (_fd: unknown, since: number) => {
        capturedSinceTimestamp = since;
        return [];
      });

      await (service as any).checkColumnForNewEvents('custom-feed');

      expect((service as any).fetchNewEventsForCustom).toHaveBeenCalled();
      expect(capturedSinceTimestamp).toBe(lastCheck);
    });

    it('should route for-you feeds to fetchNewEventsForFollowing', async () => {
      const service = createServiceForNewEventsTests();

      const lastCheck = Math.floor(Date.now() / 1000) - 30;
      const feedData: any = {
        feed: { id: 'for-you-feed', kinds: [1], source: 'for-you' },
        events: signal<Event[]>([makeEvent('e1', lastCheck - 10)]),
        pendingEvents: signal<Event[]>([]),
        lastCheckTimestamp: lastCheck,
        initialLoadComplete: true,
      };

      (service as any).data.set('for-you-feed', feedData);

      (service as any).fetchNewEventsForFollowing = vi.fn().mockReturnValue(Promise.resolve([]));

      await (service as any).checkColumnForNewEvents('for-you-feed');

      expect((service as any).fetchNewEventsForFollowing).toHaveBeenCalledWith(feedData, lastCheck);
    });

    it('should filter out events already in the feed from pending', async () => {
      const service = createServiceForNewEventsTests();

      const lastCheck = Math.floor(Date.now() / 1000) - 30;
      const existingEvent = makeEvent('existing-1', lastCheck + 5);
      const newEvent = makeEvent('new-1', lastCheck + 10);
      const feedData: any = {
        feed: { id: 'custom-feed', kinds: [1], source: 'custom', customUsers: ['pubkey1'] },
        events: signal<Event[]>([existingEvent]),
        pendingEvents: signal<Event[]>([]),
        lastCheckTimestamp: lastCheck,
        initialLoadComplete: true,
      };

      (service as any).data.set('custom-feed', feedData);

      // Return both an existing event and a new one
      (service as any).fetchNewEventsForCustom = vi.fn().mockReturnValue(Promise.resolve([existingEvent, newEvent]));

      await (service as any).checkColumnForNewEvents('custom-feed');

      // Only the new event should be in pending, not the existing one
      const pending = feedData.pendingEvents();
      expect(pending.length).toBe(1);
      expect(pending[0].id).toBe('new-1');
    });
  });
});
