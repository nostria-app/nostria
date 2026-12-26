import '@angular/compiler';
import type { Mock, MockedObject } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { PLATFORM_ID, provideZonelessChangeDetection, signal } from '@angular/core';
import { ContentNotificationService } from './content-notification.service';
import { DesktopNotificationService } from './desktop-notification.service';
import { LoggerService } from './logger.service';
import { NotificationService } from './notification.service';
import { AccountRelayService } from './relays/account-relay';
import { AccountLocalStateService } from './account-local-state.service';
import { AccountStateService } from './account-state.service';
import { ContentNotification, DatabaseService, NotificationType } from './database.service';
import { findLikelySpam } from '../utils/notification-spam';
import { LocalSettingsService } from './local-settings.service';
import { UserRelayService } from './relays/user-relay';
import { UtilitiesService } from './utilities.service';
import { kinds } from 'nostr-tools';

describe('ContentNotificationService', () => {
  let service: ContentNotificationService;
  let mockAccountState: {
    pubkey: ReturnType<typeof signal<string | undefined>>;
    mutedAccounts: ReturnType<typeof signal<string[]>>;
  };
  let mockAccountLocalState: MockedObject<AccountLocalStateService>;
  let mockNotificationService: {
    likelySpamIds: ReturnType<typeof signal<ReadonlySet<string>>>;
    notifications: ReturnType<typeof signal<unknown[]>>;
    addNotification: Mock;
    removeNotification: Mock;
    persistNotificationToStorage: Mock;
  };
  let mockAccountRelay: MockedObject<AccountRelayService>;
  let mockDatabase: MockedObject<DatabaseService>;
  let mockLocalSettings: {
    maxTaggedAccountsFilter: ReturnType<typeof signal<number | 'none'>>;
  };
  let mockUserRelayService: {
    ensureRelaysForPubkey: Mock;
    getRelaysForPubkey: Mock;
  };
  let mockUtilities: {
    getShareRelayHints: Mock;
  };

  const TEST_PUBKEY_A = 'aaaa'.repeat(16);
  const TEST_PUBKEY_B = 'bbbb'.repeat(16);

  beforeEach(() => {
    TestBed.resetTestingModule();

    mockAccountState = {
      pubkey: signal<string | undefined>(TEST_PUBKEY_A),
      mutedAccounts: signal<string[]>([]),
    };

    mockAccountLocalState = {
      getNotificationLastCheck: vi.fn().mockName("AccountLocalStateService.getNotificationLastCheck"),
      setNotificationLastCheck: vi.fn().mockName("AccountLocalStateService.setNotificationLastCheck"),
      getNotificationClearedAt: vi.fn().mockName("AccountLocalStateService.getNotificationClearedAt"),
      setNotificationClearedAt: vi.fn().mockName("AccountLocalStateService.setNotificationClearedAt"),
      getFollowerNotificationsProcessedAt: vi.fn().mockName("AccountLocalStateService.getFollowerNotificationsProcessedAt"),
      hasProcessedFollowerNotification: vi.fn().mockName("AccountLocalStateService.hasProcessedFollowerNotification"),
      markFollowerNotificationProcessed: vi.fn().mockName("AccountLocalStateService.markFollowerNotificationProcessed"),
      markFollowerNotificationsBatchProcessed: vi.fn().mockName("AccountLocalStateService.markFollowerNotificationsBatchProcessed"),
      getFollowerCheckLastTimestamp: vi.fn().mockName("AccountLocalStateService.getFollowerCheckLastTimestamp"),
      setFollowerCheckLastTimestamp: vi.fn().mockName("AccountLocalStateService.setFollowerCheckLastTimestamp"),
      clearFollowerNotificationsProcessed: vi.fn().mockName("AccountLocalStateService.clearFollowerNotificationsProcessed")
    } as unknown as MockedObject<AccountLocalStateService>;
    mockAccountLocalState.getNotificationLastCheck.mockReturnValue(0);
    mockAccountLocalState.getNotificationClearedAt.mockReturnValue(0);
    mockAccountLocalState.getFollowerNotificationsProcessedAt.mockReturnValue({});
    mockAccountLocalState.getFollowerCheckLastTimestamp.mockReturnValue(1700000000);
    mockAccountLocalState.hasProcessedFollowerNotification.mockReturnValue(false);

    mockNotificationService = {
      likelySpamIds: signal<ReadonlySet<string>>(new Set()),
      notifications: signal<unknown[]>([]),
      addNotification: vi.fn(),
      removeNotification: vi.fn(),
      persistNotificationToStorage: vi.fn().mockReturnValue(Promise.resolve()),
    };

    mockAccountRelay = {
      getMany: vi.fn().mockName("AccountRelayService.getMany"),
      get: vi.fn().mockName("AccountRelayService.get")
    } as unknown as MockedObject<AccountRelayService>;
    mockAccountRelay.getMany.mockReturnValue(Promise.resolve([]));
    mockAccountRelay.get.mockReturnValue(Promise.resolve(null));

    mockDatabase = {
      getNotification: vi.fn().mockName("DatabaseService.getNotification"),
      deleteNotification: vi.fn().mockName("DatabaseService.deleteNotification"),
      getEventsByPubkeyAndKind: vi.fn().mockName("DatabaseService.getEventsByPubkeyAndKind"),
      getEventById: vi.fn().mockName("DatabaseService.getEventById")
    } as unknown as MockedObject<DatabaseService>;
    mockDatabase.getNotification.mockReturnValue(Promise.resolve(undefined));
    mockDatabase.deleteNotification.mockReturnValue(Promise.resolve());
    mockDatabase.getEventsByPubkeyAndKind.mockReturnValue(Promise.resolve([]));
    mockDatabase.getEventById.mockReturnValue(Promise.resolve(null));

    mockLocalSettings = {
      maxTaggedAccountsFilter: signal<number | 'none'>('none'),
    };

    mockUserRelayService = {
      ensureRelaysForPubkey: vi.fn().mockResolvedValue(undefined),
      getRelaysForPubkey: vi.fn().mockReturnValue([]),
    };

    mockUtilities = {
      getShareRelayHints: vi.fn().mockReturnValue([]),
    };

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        ContentNotificationService,
        { provide: DesktopNotificationService, useValue: { isDesktop: false, notifyContent: vi.fn() } },
        { provide: PLATFORM_ID, useValue: 'browser' },
        {
          provide: LoggerService,
          useValue: {
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
          },
        },
        { provide: NotificationService, useValue: mockNotificationService },
        { provide: AccountRelayService, useValue: mockAccountRelay },
        { provide: AccountLocalStateService, useValue: mockAccountLocalState },
        { provide: AccountStateService, useValue: mockAccountState },
        { provide: DatabaseService, useValue: mockDatabase },
        { provide: LocalSettingsService, useValue: mockLocalSettings },
        { provide: UserRelayService, useValue: mockUserRelayService },
        { provide: UtilitiesService, useValue: mockUtilities },
      ],
    });

    service = TestBed.inject(ContentNotificationService);
  });

  afterEach(() => {
    service?.ngOnDestroy();
  });

  it('should be created', () => {
    expect(service).toBeTruthy();
  });

  describe('onAccountChanged', () => {
    it('should reload lastCheckTimestamp for the new account', async () => {
      const accountATimestamp = 1700000000;
      mockAccountLocalState.getNotificationLastCheck.mockImplementation((pubkey: string) => {
        if (pubkey === TEST_PUBKEY_A)
          return accountATimestamp;
        if (pubkey === TEST_PUBKEY_B)
          return 1700001000;
        return 0;
      });

      // Initialize with account A
      await service.initialize();
      expect(service.lastCheckTimestamp()).toBe(accountATimestamp);

      // Switch to account B
      mockAccountState.pubkey.set(TEST_PUBKEY_B);
      await service.onAccountChanged();

      expect(service.lastCheckTimestamp()).toBe(1700001000);
      expect(mockAccountLocalState.getNotificationLastCheck).toHaveBeenCalledWith(TEST_PUBKEY_B);
    });

    it('should reset the rate limiter so immediate check is not blocked', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);

      await service.initialize();

      // Trigger a check to set the rate limiter
      await service.checkForNewNotifications();

      // Switch account and call onAccountChanged
      mockAccountState.pubkey.set(TEST_PUBKEY_B);
      await service.onAccountChanged();

      // A subsequent check should NOT be rate-limited
      // (we verify by checking that getMany is called again)
      mockAccountRelay.getMany.mockClear();
      await service.checkForNewNotifications();

      // getMany should have been called (6 parallel queries)
      expect(mockAccountRelay.getMany).toHaveBeenCalled();
    });

    it('should handle missing pubkey gracefully', async () => {
      mockAccountState.pubkey.set(undefined);
      await service.onAccountChanged();
      // Should not throw
      expect(service.lastCheckTimestamp()).toBe(0);
    });
  });

  describe('overlap buffer', () => {
    it('should apply overlap buffer when fetching notifications for returning users', async () => {
      const lastCheckTimestamp = Math.floor(Date.now() / 1000) - (2 * 60 * 60);
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(lastCheckTimestamp);

      await service.initialize();
      expect(service.lastCheckTimestamp()).toBe(lastCheckTimestamp);
      await service.reconcileRecentNotifications(7, true);
      mockAccountRelay.getMany.mockClear();
      await service.checkForNewNotifications();

      // Verify that getMany was called with a `since` value less than the last check timestamp
      // The overlap buffer is 1 hour, so since should be lastCheckTimestamp - 3600
      const expectedSince = lastCheckTimestamp - 3600;
      const calls = vi.mocked(mockAccountRelay.getMany).mock.calls;
      expect(calls.some(([filter]) => filter.since === expectedSince)).toBe(true);
    });

    it('should not apply overlap buffer for first-time users (since is 0)', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(0);

      await service.initialize();
      await service.checkForNewNotifications();

      // For first-time users, since should be capped at 7 days back, not negative
      const firstCall = vi.mocked(mockAccountRelay.getMany).mock.calls[0];
      expect(firstCall).toBeDefined();
      const [filter] = firstCall!;
      expect(filter.since).toBeGreaterThan(0);
    });
  });

  describe('polling lifecycle', () => {
    it('keeps checking every minute while the desktop window is hidden', async () => {
      service.ngOnDestroy();
      TestBed.resetTestingModule();
      vi.useFakeTimers();
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      const account = { pubkey: signal(TEST_PUBKEY_A) };
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          { provide: PLATFORM_ID, useValue: 'browser' },
          { provide: LoggerService, useValue: { info: vi.fn(), debug: vi.fn(), error: vi.fn() } },
          { provide: NotificationService, useValue: mockNotificationService },
          { provide: AccountRelayService, useValue: mockAccountRelay },
          { provide: AccountLocalStateService, useValue: mockAccountLocalState },
          { provide: AccountStateService, useValue: account },
          { provide: DatabaseService, useValue: mockDatabase },
          { provide: LocalSettingsService, useValue: mockLocalSettings },
          { provide: UserRelayService, useValue: mockUserRelayService },
          { provide: UtilitiesService, useValue: mockUtilities },
          { provide: DesktopNotificationService, useValue: { isDesktop: true, notifyContent: vi.fn() } },
        ],
      });
      service = TestBed.inject(ContentNotificationService);
      const check = vi.spyOn(service, 'checkForNewNotifications').mockResolvedValue();
      try {
        service.startPolling();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(check).toHaveBeenCalledTimes(1);
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(check).toHaveBeenCalledTimes(2);
        service.stopPolling();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(check).toHaveBeenCalledTimes(2);
      } finally {
        service.ngOnDestroy();
        hidden.mockRestore();
        vi.useRealTimers();
      }
    });

    it('should start polling on initialize', async () => {
      await service.initialize();
      expect(service.initialized()).toBe(true);
    });

    it('should stop polling on destroy', async () => {
      await service.initialize();
      service.ngOnDestroy();
      // No error should occur
      expect(service).toBeTruthy();
    });

    it('should not check when no authenticated user', async () => {
      mockAccountState.pubkey.set(undefined);
      await service.initialize();
      await service.checkForNewNotifications();
      expect(mockAccountRelay.getMany).not.toHaveBeenCalled();
    });

    it('should skip concurrent checks with isChecking guard', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);
      // Make getMany return a delayed promise to simulate ongoing check
      let resolveGetMany: () => void;
      const delayedPromise = new Promise<never[]>((resolve) => {
        resolveGetMany = () => resolve([]);
      });
      mockAccountRelay.getMany.mockReturnValue(delayedPromise);

      await service.initialize();

      // Start first check (it will hang)
      const firstCheck = service.checkForNewNotifications();
      await new Promise(resolve => setTimeout(resolve, 0));

      // Second check should be skipped due to isChecking guard
      mockAccountRelay.getMany.mockClear();
      await service.checkForNewNotifications();
      expect(mockAccountRelay.getMany).not.toHaveBeenCalled();

      // Resolve the first check
      resolveGetMany!();
      await firstCheck;
    });

    it('should immediately fetch notifications when timestamp is 0 (first-time or after cache clear)', async () => {
      // Simulate first-time user or after cache clear
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(0);

      await service.initialize();

      // Wait for the 1-second delay in the setTimeout
      await new Promise(resolve => setTimeout(resolve, 1100));

      // Verify that getMany was called to fetch notifications
      expect(mockAccountRelay.getMany).toHaveBeenCalled();
    });

    it('should not immediately fetch notifications when timestamp is not 0', async () => {
      // Simulate returning user with existing timestamp
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);

      await service.initialize();

      // Wait for a short time
      await new Promise(resolve => setTimeout(resolve, 1100));

      // Verify that getMany was not called automatically on initialize
      // (it would only be called by periodic polling or manual refresh)
      expect(mockAccountRelay.getMany).not.toHaveBeenCalled();
    });
  });

  describe('visibility change handling', () => {
    it('should check for notifications when app becomes visible', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);
      await service.initialize();

      // Clear previous calls from initialization
      mockAccountRelay.getMany.mockClear();

      // Simulate app hidden
      Object.defineProperty(document, 'hidden', {
        value: true,
        writable: true,
        configurable: true,
      });
      document.dispatchEvent(new Event('visibilitychange'));

      // Simulate app visible (with enough time passed to bypass rate limiter)
      Object.defineProperty(document, 'hidden', {
        value: false,
        writable: true,
        configurable: true,
      });

      // Reset the rate limiter by waiting
      await new Promise(resolve => setTimeout(resolve, 50));
      // Manually reset lastCheckTime to bypass rate limit in test
      (service as unknown as {
        lastCheckTime: number;
      }).lastCheckTime = 0;

      document.dispatchEvent(new Event('visibilitychange'));

      // Wait for async operations
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(mockAccountRelay.getMany).toHaveBeenCalled();

      // Restore document.hidden
      Object.defineProperty(document, 'hidden', {
        value: false,
        writable: true,
        configurable: true,
      });
    });
  });

  describe('refreshRecentNotifications', () => {
    it.each([
      { tag: 'AirDrop', alerts: 0 },
      { tag: 'crypto', alerts: 1 },
    ])('stores a linked mention tagged "$tag" and sends $alerts desktop alerts', async ({ tag, alerts }) => {
      const event = {
        id: 'giveaway', pubkey: TEST_PUBKEY_B, created_at: Math.floor(Date.now() / 1000),
        kind: kinds.ShortTextNote, tags: [['p', TEST_PUBKEY_A], ['t', tag]],
        content: 'Your invitation is ready! https://example.org/?ref=123', sig: '',
      };
      mockNotificationService.addNotification.mockImplementation((note: ContentNotification) => {
        mockNotificationService.likelySpamIds.set(findLikelySpam([note], new Set()));
      });
      mockAccountRelay.getMany.mockImplementation(async <T>(filter: { kinds?: number[] }) =>
        (filter.kinds?.includes(kinds.ShortTextNote) ? [event] : []) as T[],
      );
      await service.initialize();
      await service.refreshRecentNotifications();
      expect(mockNotificationService.persistNotificationToStorage).toHaveBeenCalledWith(
        expect.objectContaining({ type: NotificationType.MENTION, eventId: event.id }),
      );
      expect(TestBed.inject(DesktopNotificationService).notifyContent).toHaveBeenCalledTimes(alerts);
    });

    it.each(['recent', 'history'])('creates only a reply for a root-only note in %s scans', async (scan) => {
      const now = Math.floor(Date.now() / 1000);
      const event = {
        id: 'root-only-reply',
        pubkey: TEST_PUBKEY_B,
        created_at: now - 60,
        kind: kinds.ShortTextNote,
        tags: [['p', TEST_PUBKEY_A], ['e', 'parent-note', '', 'root'], ['t', 'crypto'], ['t', 'airdrop']],
        content: 'Hello',
        sig: '',
      };
      mockAccountRelay.getMany.mockImplementation(async <T>(filter: { kinds?: number[] }) =>
        (filter.kinds?.includes(kinds.ShortTextNote) ? [event] : []) as T[],
      );
      await service.initialize();

      if (scan === 'recent') {
        await service.refreshRecentNotifications();
      } else {
        await service.checkForOlderNotifications(now - 3600, now);
      }

      expect(mockNotificationService.addNotification).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: NotificationType.REPLY, eventId: event.id,
          metadata: expect.objectContaining({ hasAirdropTag: true }),
        }),
      );
    });

    it('should look back the specified number of days', async () => {
      await service.initialize();
      await service.refreshRecentNotifications(3);

      const firstCall = vi.mocked(mockAccountRelay.getMany).mock.calls[0];
      const now = Math.floor(Date.now() / 1000);
      const threeDaysAgo = now - (3 * 24 * 60 * 60);

      // The since timestamp should be approximately 3 days ago (within 5 seconds tolerance)
      expect(firstCall).toBeDefined();
      const [filter] = firstCall!;
      expect(filter.since).toBeGreaterThan(threeDaysAgo - 5);
      expect(filter.since).toBeLessThan(threeDaysAgo + 5);
    });

    it('should not update lastCheckTimestamp', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);
      await service.initialize();

      const timestampBefore = service.lastCheckTimestamp();
      await service.refreshRecentNotifications();
      const timestampAfter = service.lastCheckTimestamp();

      // lastCheckTimestamp should not change after refresh
      expect(timestampAfter).toBe(timestampBefore);
    });
  });

  describe('resetLastCheckTimestamp', () => {
    it('should reset timestamp to 0', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);
      await service.initialize();

      service.resetLastCheckTimestamp();

      expect(service.lastCheckTimestamp()).toBe(0);
      expect(mockAccountLocalState.setNotificationLastCheck).toHaveBeenCalledWith(TEST_PUBKEY_A, 0);
      expect(mockAccountLocalState.setNotificationClearedAt).toHaveBeenCalledWith(TEST_PUBKEY_A, 0);
      expect(mockAccountLocalState.clearFollowerNotificationsProcessed).toHaveBeenCalledWith(TEST_PUBKEY_A);
    });
  });

  describe('read watermark', () => {
    it('should create older loaded notifications as read after notifications were marked read', async () => {
      const clearedAt = 1700001000;
      mockAccountLocalState.getNotificationClearedAt.mockReturnValue(clearedAt);

      const oldMentionEvent = {
        id: 'mention-old',
        pubkey: TEST_PUBKEY_B,
        kind: kinds.ShortTextNote,
        created_at: clearedAt - 60,
        content: 'older mention',
        tags: [['p', TEST_PUBKEY_A]],
        sig: '',
      };

      mockAccountRelay.getMany.mockImplementation(async <T>(filter: {
        kinds?: number[];
      }) => {
        if (filter.kinds?.includes(kinds.ShortTextNote)) {
          return [oldMentionEvent] as unknown as T[];
        }
        return [] as T[];
      });

      await service.checkForOlderNotifications(clearedAt - 3600, clearedAt - 1);

      expect(mockNotificationService.addNotification).toHaveBeenCalled();
      const lastCall = vi.mocked(mockNotificationService.addNotification).mock.lastCall;
      expect(lastCall).toBeDefined();
      const [notification] = lastCall!;
      expect((notification as { read: boolean }).read).toBe(true);
    });

    it('should keep loaded notifications unread when they are newer than the read watermark', async () => {
      const clearedAt = 1700001000;
      mockAccountLocalState.getNotificationClearedAt.mockReturnValue(clearedAt);

      const newMentionEvent = {
        id: 'mention-new',
        pubkey: TEST_PUBKEY_B,
        kind: kinds.ShortTextNote,
        created_at: clearedAt + 60,
        content: 'newer mention',
        tags: [['p', TEST_PUBKEY_A]],
        sig: '',
      };

      mockAccountRelay.getMany.mockImplementation(async <T>(filter: {
        kinds?: number[];
      }) => {
        if (filter.kinds?.includes(kinds.ShortTextNote)) {
          return [newMentionEvent] as unknown as T[];
        }
        return [] as T[];
      });

      await service.checkForOlderNotifications(clearedAt + 1, clearedAt + 3600);

      expect(mockNotificationService.addNotification).toHaveBeenCalled();
      const lastCall = vi.mocked(mockNotificationService.addNotification).mock.lastCall;
      expect(lastCall).toBeDefined();
      const [notification] = lastCall!;
      expect((notification as { read: boolean }).read).toBe(false);
    });
  });

  describe('follower processing', () => {
    it('should create follower notification when user is tagged but not last p-tag', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);

      const now = Math.floor(Date.now() / 1000);
      const followerEvent = {
        id: 'follow-1',
        pubkey: TEST_PUBKEY_B,
        kind: kinds.Contacts,
        created_at: now,
        content: '',
        tags: [
          ['p', TEST_PUBKEY_A],
          ['p', 'cccc'.repeat(16)],
        ],
      };

      mockAccountRelay.getMany.mockImplementation(async <T>(filter: {
        kinds?: number[];
      }) => {
        if (filter.kinds?.includes(kinds.Contacts)) {
          return [followerEvent] as unknown as T[];
        }
        return [] as T[];
      });

      await service.initialize();
      await service.checkForNewNotifications();

      expect(mockNotificationService.addNotification).toHaveBeenCalled();
      expect(mockAccountLocalState.markFollowerNotificationProcessed)
        .toHaveBeenCalledWith(TEST_PUBKEY_A, TEST_PUBKEY_B, now);
    });

    it('should skip follower notification when already processed for this follower', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);
      mockAccountLocalState.getFollowerNotificationsProcessedAt.mockReturnValue({
        [TEST_PUBKEY_B]: 1700000000,
      });
      mockAccountLocalState.hasProcessedFollowerNotification.mockImplementation((recipient: string, follower: string) => {
        return recipient === TEST_PUBKEY_A && follower === TEST_PUBKEY_B;
      });

      const now = Math.floor(Date.now() / 1000);
      const followerEvent = {
        id: 'follow-2',
        pubkey: TEST_PUBKEY_B,
        kind: kinds.Contacts,
        created_at: now,
        content: '',
        tags: [['p', TEST_PUBKEY_A]],
      };

      mockAccountRelay.getMany.mockImplementation(async <T>(filter: {
        kinds?: number[];
      }) => {
        if (filter.kinds?.includes(kinds.Contacts)) {
          return [followerEvent] as unknown as T[];
        }
        return [] as T[];
      });

      await service.initialize();
      await service.checkForNewNotifications();

      expect(mockNotificationService.addNotification).not.toHaveBeenCalled();
      expect(mockAccountLocalState.markFollowerNotificationProcessed).not.toHaveBeenCalled();
    });

    it('should skip follower notification when author already followed in an earlier contact list event', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);
      mockAccountLocalState.getFollowerNotificationsProcessedAt.mockReturnValue({});

      const now = Math.floor(Date.now() / 1000);
      const olderFollowerEvent = {
        id: 'follow-old',
        pubkey: TEST_PUBKEY_B,
        kind: kinds.Contacts,
        created_at: now - 86400,
        content: '',
        tags: [['p', TEST_PUBKEY_A]],
      };
      const newerFollowerEvent = {
        id: 'follow-new',
        pubkey: TEST_PUBKEY_B,
        kind: kinds.Contacts,
        created_at: now,
        content: '',
        tags: [
          ['p', TEST_PUBKEY_A],
          ['p', 'cccc'.repeat(16)],
        ],
      };

      mockDatabase.getNotification.mockReturnValue(Promise.resolve(undefined));
      mockDatabase.getEventsByPubkeyAndKind = vi.fn().mockResolvedValue([olderFollowerEvent]) as unknown as typeof mockDatabase.getEventsByPubkeyAndKind;

      mockAccountRelay.getMany.mockImplementation(async <T>(filter: {
        kinds?: number[];
        authors?: string[];
      }) => {
        if (filter.authors?.includes(TEST_PUBKEY_B)) {
          return [olderFollowerEvent] as unknown as T[];
        }

        if (filter.kinds?.includes(kinds.Contacts)) {
          return [newerFollowerEvent] as unknown as T[];
        }

        return [] as T[];
      });

      await service.initialize();
      await service.checkForNewNotifications();

      expect(mockNotificationService.addNotification).not.toHaveBeenCalled();
      expect(mockAccountLocalState.markFollowerNotificationProcessed)
        .toHaveBeenCalledWith(TEST_PUBKEY_A, TEST_PUBKEY_B, now);
    });
  });

  describe('checkForNewNotifications updates lastCheckTimestamp', () => {
    it('should update lastCheckTimestamp after successful check', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);
      await service.initialize();

      const beforeCheck = Math.floor(Date.now() / 1000);
      await service.checkForNewNotifications();
      const afterCheck = Math.floor(Date.now() / 1000);

      // The lastCheckTimestamp should be updated to approximately now
      expect(service.lastCheckTimestamp()).toBeGreaterThanOrEqual(beforeCheck);
      expect(service.lastCheckTimestamp()).toBeLessThanOrEqual(afterCheck);
      expect(mockAccountLocalState.setNotificationLastCheck).toHaveBeenCalled();
    });
  });

  describe('reply notification identity', () => {
    it('should create separate notifications for multiple replies to the same note', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);

      const now = Math.floor(Date.now() / 1000);
      const replyEvents = [
        {
          id: 'reply-1',
          pubkey: TEST_PUBKEY_B,
          kind: kinds.ShortTextNote,
          created_at: now,
          content: 'first reply',
          tags: [
            ['e', 'parent-note', '', 'reply'],
            ['p', TEST_PUBKEY_A],
          ],
          sig: '',
        },
        {
          id: 'reply-2',
          pubkey: 'cccc'.repeat(16),
          kind: kinds.ShortTextNote,
          created_at: now - 1,
          content: 'second reply',
          tags: [
            ['e', 'parent-note', '', 'reply'],
            ['p', TEST_PUBKEY_A],
          ],
          sig: '',
        },
      ];

      mockAccountRelay.getMany.mockImplementation(async <T>(filter: {
        kinds?: number[];
      }) => {
        if (filter.kinds?.includes(kinds.ShortTextNote)) {
          return replyEvents as unknown as T[];
        }
        return [] as T[];
      });

      mockDatabase.getEventById.mockImplementation((eventId: string) => {
        if (eventId === 'parent-note') {
          return Promise.resolve({
            id: 'parent-note',
            pubkey: TEST_PUBKEY_A,
            content: 'parent',
            tags: [],
            kind: kinds.ShortTextNote,
            created_at: now - 100,
            sig: '',
          });
        }
        return Promise.resolve(null);
      });

      await service.initialize();
      await service.checkForNewNotifications();

      const notificationIds = vi
        .mocked(mockNotificationService.addNotification)
        .mock.calls.map(([notification]) => (notification as { id: string }).id);

      expect(notificationIds).toContain('content-reply-reply-1');
      expect(notificationIds).toContain('content-reply-reply-2');
    });
  });

  describe('reaction fallback message', () => {
    it('should create "mentioning you" reaction notification when reacted note mentions the current account', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);

      const now = Math.floor(Date.now() / 1000);
      const reactionEvent = {
        id: 'reaction-1',
        pubkey: TEST_PUBKEY_B,
        kind: kinds.Reaction,
        created_at: now,
        content: '+',
        tags: [
          ['e', 'target-note-1'],
          ['p', TEST_PUBKEY_A],
        ],
      };

      mockAccountRelay.getMany.mockImplementation(async <T>(filter: {
        kinds?: number[];
      }) => {
        if (filter.kinds?.includes(kinds.Reaction)) {
          return [reactionEvent] as unknown as T[];
        }
        return [] as T[];
      });

      mockDatabase.getEventById.mockImplementation((eventId: string) => {
        if (eventId === 'target-note-1') {
          return Promise.resolve({
            id: 'target-note-1',
            pubkey: 'cccc'.repeat(16),
            content: '',
            tags: [['p', TEST_PUBKEY_A]],
            kind: kinds.ShortTextNote,
            created_at: now - 100,
            sig: '',
          });
        }
        return Promise.resolve(null);
      });

      await service.initialize();
      await service.checkForNewNotifications();

      expect(mockNotificationService.addNotification).toHaveBeenCalled();
      const lastCall = vi.mocked(mockNotificationService.addNotification).mock.lastCall;
      expect(lastCall).toBeDefined();
      const [notification] = lastCall!;
      const typedNotification = notification as {
        message?: string;
      };
      expect(typedNotification.message).toBe('Reacted to a note mentioning you');
    });

    it('should ignore reaction when reacted note is neither authored by nor mentioning the current account', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);

      const now = Math.floor(Date.now() / 1000);
      const reactionEvent = {
        id: 'reaction-3',
        pubkey: TEST_PUBKEY_B,
        kind: kinds.Reaction,
        created_at: now,
        content: '+',
        tags: [
          ['e', 'target-note-3'],
          ['p', TEST_PUBKEY_A],
        ],
      };

      mockAccountRelay.getMany.mockImplementation(async <T>(filter: {
        kinds?: number[];
      }) => {
        if (filter.kinds?.includes(kinds.Reaction)) {
          return [reactionEvent] as unknown as T[];
        }
        return [] as T[];
      });

      mockDatabase.getEventById.mockImplementation((eventId: string) => {
        if (eventId === 'target-note-3') {
          return Promise.resolve({
            id: 'target-note-3',
            pubkey: 'dddd'.repeat(16),
            content: 'Parent note content',
            tags: [],
            kind: kinds.ShortTextNote,
            created_at: now - 100,
            sig: '',
          });
        }
        return Promise.resolve(null);
      });

      await service.initialize();
      await service.checkForNewNotifications();

      expect(mockNotificationService.addNotification).not.toHaveBeenCalled();
    });

    it('should keep "your note" when reacting to a note authored by the current account', async () => {
      mockAccountLocalState.getNotificationLastCheck.mockReturnValue(1700000000);

      const now = Math.floor(Date.now() / 1000);
      const reactionEvent = {
        id: 'reaction-2',
        pubkey: TEST_PUBKEY_B,
        kind: kinds.Reaction,
        created_at: now,
        content: '+',
        tags: [
          ['e', 'target-note-2'],
          ['p', TEST_PUBKEY_A],
        ],
      };

      mockAccountRelay.getMany.mockImplementation(async <T>(filter: {
        kinds?: number[];
      }) => {
        if (filter.kinds?.includes(kinds.Reaction)) {
          return [reactionEvent] as unknown as T[];
        }
        return [] as T[];
      });

      mockDatabase.getEventById.mockImplementation((eventId: string) => {
        if (eventId === 'target-note-2') {
          return Promise.resolve({
            id: 'target-note-2',
            pubkey: TEST_PUBKEY_A,
            content: '',
            tags: [],
            kind: kinds.ShortTextNote,
            created_at: now - 100,
            sig: '',
          });
        }
        return Promise.resolve(null);
      });

      await service.initialize();
      await service.checkForNewNotifications();

      expect(mockNotificationService.addNotification).toHaveBeenCalled();
      const lastCall = vi.mocked(mockNotificationService.addNotification).mock.lastCall;
      expect(lastCall).toBeDefined();
      const [notification] = lastCall!;
      const typedNotification = notification as {
        message?: string;
      };
      expect(typedNotification.message).toBe('Reacted to your note');
    });
  });
});
