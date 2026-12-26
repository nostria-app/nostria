import { inject, signal, PLATFORM_ID, OnDestroy, Service } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { LoggerService } from './logger.service';
import { NotificationService } from './notification.service';
import { AccountRelayService } from './relays/account-relay';
import { ContentNotification, NotificationType } from './database.service';
import { DatabaseService } from './database.service';
import { kinds, nip19, nip57, Event, Filter } from 'nostr-tools';
import { AccountStateService } from './account-state.service';
import { AccountLocalStateService } from './account-local-state.service';
import { LocalSettingsService } from './local-settings.service';
import { UserRelayService } from './relays/user-relay';
import { UtilitiesService } from './utilities.service';
import { DesktopNotificationService } from './desktop-notification.service';
import { getCappedHashtags } from '../utils/hashtags';

/**
 * Query limits for fetching notifications from relays
 * These are set high to catch all recent activity for active accounts.
 * For extremely active accounts with viral posts, consider implementing pagination.
 */
const NOTIFICATION_QUERY_LIMITS = {
  FOLLOWERS: 200, // New followers
  MENTIONS: 500, // Mentions in posts
  REPOSTS: 300, // Reposts/quotes
  REPLIES: 500, // Replies to your posts
  REACTIONS: 500, // Likes/reactions
  ZAPS: 500, // Zap receipts (often the highest volume, some relays reject limit >500)
};

const MAX_NOTIFICATION_QUERY_PAGES = 20;

/**
 * Service for managing content notifications (social interactions)
 * These are notifications about follows, mentions, reposts, replies, reactions, and zaps
 * that happen on the Nostr network.
 *
 * This service also manages periodic polling for new notifications with visibility awareness:
 * - Checks for new notifications every 5 minutes when the app is visible
 * - Immediately checks when the app returns to visibility after being hidden
 * - Pauses hidden browser polling; desktop apps keep checking while minimized
 */
@Service()
export class ContentNotificationService implements OnDestroy {
  private logger = inject(LoggerService);
  private notificationService = inject(NotificationService);
  private accountRelay = inject(AccountRelayService);
  private accountLocalState = inject(AccountLocalStateService);
  private accountState = inject(AccountStateService);
  private database = inject(DatabaseService);
  private platformId = inject(PLATFORM_ID);
  private localSettings = inject(LocalSettingsService);
  private userRelayService = inject(UserRelayService);
  private utilities = inject(UtilitiesService);
  private desktopNotifications = inject(DesktopNotificationService);

  // Polling configuration
  private readonly POLLING_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
  private readonly MIN_TIME_BETWEEN_CHECKS_MS = 30 * 1000; // 30 seconds minimum between checks
  private readonly OVERLAP_BUFFER_SECONDS = 60 * 60; // 1 hour overlap to catch events missed due to relay delays
  private readonly RECENT_RECONCILE_DAYS = 7;
  private readonly RECENT_RECONCILE_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
  private pollingIntervalId: ReturnType<typeof setInterval> | null = null;
  private queuedReconcileTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private lastCheckTime = 0;
  private lastRecentReconcileByPubkey = new Map<string, number>();
  private forcedRecentReconcileDaysByPubkey = new Map<string, number>();
  private visibilityChangeHandler: (() => void) | null = null;
  private isPollingEnabled = false;

  /**
   * Regex to match nostr: URI identifiers and bare NIP-19 identifiers in content
   * These can be quite long (100-200+ chars for nprofile with relay hints)
   */
  private readonly nostrUriRegex =
    /((?:nostr:)?(?:npub|nprofile|note|nevent|naddr)1(?:(?!(?:npub|nprofile|note|nevent|naddr)1)[a-zA-Z0-9])+)/g;

  // Track the last check timestamp to avoid duplicate notifications
  private _lastCheckTimestamp = signal<number>(0);

  // Public readonly accessor for lastCheckTimestamp
  readonly lastCheckTimestamp = this._lastCheckTimestamp.asReadonly();

  // Track if the service has been initialized
  private _initialized = signal<boolean>(false);
  readonly initialized = this._initialized.asReadonly();

  resetLastCheckTimestamp(): void {
    this._lastCheckTimestamp.set(0);
    const pubkey = this.accountState.pubkey();
    if (pubkey) {
      this.accountLocalState.setNotificationLastCheck(pubkey, 0);
      this.accountLocalState.setNotificationClearedAt(pubkey, 0);
      this.accountLocalState.clearFollowerNotificationsProcessed(pubkey);
    }
    this.logger.info('ContentNotificationService last check timestamp reset for account');
  }

  /**
   * Record the moment the user started handling notifications.
   * The unread counter only represents content newer than this watermark;
   * older historical notifications discovered later are kept visible but read.
   */
  markNotificationsReadWatermark(): void {
    const now = Math.floor(Date.now() / 1000); // Nostr uses seconds
    this._lastCheckTimestamp.set(now);
    const pubkey = this.accountState.pubkey();
    if (pubkey) {
      this.accountLocalState.setNotificationLastCheck(pubkey, now);
      this.accountLocalState.setNotificationClearedAt(pubkey, now);
    }
    this.logger.info('ContentNotificationService notification read watermark set to now');
  }

  /**
   * Mark all notifications as cleared by the user.
   * Sets the last-check cursor and a hard clear floor to "now" so that a
   * subsequent refresh only surfaces notifications that arrive after the clear.
   * To see older notifications again the user must reset notifications from
   * settings, which calls resetLastCheckTimestamp() and removes this floor.
   */
  markNotificationsCleared(): void {
    this.markNotificationsReadWatermark();
    this.logger.info(
      'ContentNotificationService notifications cleared; check timestamp set to now',
    );
  }

  /**
   * Handle account change by reloading the last check timestamp for the new account
   * and resetting the rate limiter so an immediate check can proceed.
   * This must be called when the active account changes to ensure polling
   * uses the correct state for the new account.
   */
  async onAccountChanged(): Promise<void> {
    const pubkey = this.accountState.pubkey();
    if (!pubkey) {
      this.logger.debug('[AccountChange] No pubkey, skipping account change handling');
      return;
    }

    this.logger.info(`[AccountChange] Handling account change for ${pubkey.substring(0, 8)}...`);

    // Reset the rate limiter so an immediate check is not blocked
    this.lastCheckTime = 0;

    // Reload the last check timestamp for the new account from storage
    const timestamp = await this.getLastCheckTimestamp();
    this._lastCheckTimestamp.set(timestamp);

    this.logger.info(
      `[AccountChange] Loaded lastCheckTimestamp for new account: ${timestamp} (${timestamp > 0 ? new Date(timestamp * 1000).toISOString() : 'never checked'})`,
    );
  }

  // Track if we're currently checking for new content
  private isChecking = signal<boolean>(false);
  /** Public readonly signal for checking state */
  readonly isCheckingNotifications = this.isChecking.asReadonly();

  constructor() {
    this.logger.info('ContentNotificationService initialized');
  }

  /**
   * Clean up resources when service is destroyed
   */
  ngOnDestroy(): void {
    this.stopPolling();
    if (this.queuedReconcileTimeoutId) {
      clearTimeout(this.queuedReconcileTimeoutId);
      this.queuedReconcileTimeoutId = null;
    }
  }

  /**
   * Initialize the service and load the last check timestamp
   * Also starts periodic polling for new notifications
   */
  async initialize(): Promise<void> {
    try {
      const timestamp = await this.getLastCheckTimestamp();
      this._lastCheckTimestamp.set(timestamp);
      this._initialized.set(true);
      this.logger.debug(`Initialized with last check timestamp: ${timestamp}`);

      // Start periodic polling after initialization
      this.startPolling();

      // If timestamp is 0 (first-time user or after cache clear),
      // immediately check for notifications to populate the list
      if (timestamp === 0) {
        this.logger.info(
          '[Initialize] Last check timestamp is 0, immediately fetching notifications',
        );
        // Use a short delay to ensure the app UI is ready
        setTimeout(() => {
          this.checkForNewNotifications(7).catch((error) => {
            this.logger.error('[Initialize] Failed to fetch initial notifications', error);
          });
        }, 1000);
      }
    } catch (error) {
      this.logger.error('Failed to initialize ContentNotificationService', error);
    }
  }

  /**
   * Check if an event should be filtered out due to having too many tagged accounts.
   * This is a spam prevention measure - mass-tagging events are often spam.
   * @param event The Nostr event to check
   * @returns true if the event should be filtered out (not create notification)
   */
  private shouldFilterMassTaggedEvent(event: Event): boolean {
    const maxTags = this.localSettings.maxTaggedAccountsFilter();

    // If no filter is set, allow all events
    if (maxTags === 'none') {
      return false;
    }

    // Count the number of 'p' tags (tagged accounts) in the event
    const pTagCount = event.tags.filter((tag) => tag[0] === 'p').length;

    if (pTagCount > maxTags) {
      this.logger.debug(
        `Filtering notification from mass-tagged event: ${event.id} (${pTagCount} tags, limit: ${maxTags})`,
      );
      return true;
    }

    return false;
  }

  /**
   * Truncate content for notification preview without breaking nostr: URIs.
   *
   * Nostr URIs (nostr:nprofile1..., nostr:npub1..., etc.) can be 100-200+ characters long.
   * If we naively truncate at a fixed length, we can cut a URI in half, causing the
   * ResolveNostrPipe to fail to decode it and display raw "nostr:nprofile1..." text.
   *
   * This method ensures that if truncation would cut through a nostr URI, the URI is
   * either fully included or excluded from the result.
   *
   * @param content The full content string
   * @param maxLength Maximum length for the preview (default 500)
   * @returns Truncated content with intact nostr URIs
   */
  private truncateContentPreview(content: string, maxLength = 500): string {
    if (!content || content.length <= maxLength) {
      return content;
    }

    // Find all nostr URIs and their positions
    const matches: { start: number; end: number }[] = [];
    let match: RegExpExecArray | null;
    // Reset lastIndex since the regex has the global flag
    this.nostrUriRegex.lastIndex = 0;
    while ((match = this.nostrUriRegex.exec(content)) !== null) {
      matches.push({ start: match.index, end: match.index + match[0].length });
    }

    // Check if the truncation point falls within a nostr URI
    for (const m of matches) {
      if (maxLength > m.start && maxLength < m.end) {
        // Truncation point is inside this URI - include the full URI
        const result = content.substring(0, m.end);
        return result.length > content.length ? content : result;
      }
    }

    // No URI is being cut through, safe to truncate normally
    return content.substring(0, maxLength);
  }

  /**
   * Resolve a notification message that may consist primarily of nostr:nevent/nostr:note references.
   *
   * When a note's content is just a reference to another event (e.g., a quote post like
   * "nostr:nevent1..."), the raw message would show as "note:abcdef01..." in the UI which
   * is meaningless. This method tries to fetch the referenced event's actual content
   * from the local database or relays and returns it as the message preview.
   *
   * @param content The raw event content
   * @returns Resolved content preview, or the original content if no resolution is possible
   */
  private async resolveEventReferences(content: string): Promise<string> {
    if (!content) return content;

    // Check if the content is predominantly a nostr:nevent or nostr:note reference
    // (the entire content or the content after stripping whitespace)
    const trimmed = content.trim();
    const eventRefRegex = /^nostr:(nevent|note)1[a-zA-Z0-9]+$/;

    if (!eventRefRegex.test(trimmed)) {
      // Content is not purely an event reference, return as-is
      return content;
    }

    try {
      const identifier = trimmed.replace('nostr:', '');
      const decoded = nip19.decode(identifier);

      let eventId: string | undefined;
      if (decoded.type === 'note') {
        eventId = decoded.data as string;
      } else if (decoded.type === 'nevent') {
        eventId = (decoded.data as nip19.EventPointer).id;
      }

      if (!eventId) return content;

      // Try to fetch the referenced event content
      let referencedEvent = await this.database.getEventById(eventId);

      if (!referencedEvent) {
        referencedEvent = await this.accountRelay.get({
          ids: [eventId],
        });
      }

      if (referencedEvent?.content) {
        return this.truncateContentPreview(referencedEvent.content);
      }
    } catch (error) {
      this.logger.debug('Failed to resolve event reference in notification content', error);
    }

    return content;
  }

  /**
   * Resolve the author pubkey of a target event by ID.
   * Tries local database first, then relay fallback.
   */
  private async getEventAuthorPubkey(eventId?: string): Promise<string | undefined> {
    if (!eventId) {
      return undefined;
    }

    try {
      let targetEvent = await this.database.getEventById(eventId);

      if (!targetEvent) {
        targetEvent = await this.accountRelay.get({ ids: [eventId] });
      }

      return targetEvent?.pubkey;
    } catch (error) {
      this.logger.debug('Failed to fetch target event author', error);
      return undefined;
    }
  }

  /**
   * Start periodic polling for new notifications
   * This sets up:
   * 1. An interval that checks every 5 minutes
   * 2. A visibility change handler that checks immediately when returning to the app
   */
  startPolling(): void {
    if (!isPlatformBrowser(this.platformId)) {
      this.logger.debug('[Polling] Not in browser, skipping polling setup');
      return;
    }

    if (this.isPollingEnabled) {
      this.logger.debug('[Polling] Polling already enabled');
      return;
    }

    this.isPollingEnabled = true;
    this.logger.info('[Polling] Starting notification polling (5 minute interval)');

    // Set up visibility change handler
    this.visibilityChangeHandler = () => this.handleVisibilityChange();
    document.addEventListener('visibilitychange', this.visibilityChangeHandler);

    // Start the polling interval
    this.startPollingInterval();
  }

  /**
   * Stop periodic polling for notifications
   */
  stopPolling(): void {
    this.isPollingEnabled = false;

    // Clear the polling interval
    if (this.pollingIntervalId) {
      clearInterval(this.pollingIntervalId);
      this.pollingIntervalId = null;
      this.logger.debug('[Polling] Cleared polling interval');
    }

    // Remove visibility change handler
    if (this.visibilityChangeHandler && isPlatformBrowser(this.platformId)) {
      document.removeEventListener('visibilitychange', this.visibilityChangeHandler);
      this.visibilityChangeHandler = null;
      this.logger.debug('[Polling] Removed visibility change handler');
    }

    this.logger.info('[Polling] Notification polling stopped');
  }

  /**
   * Start or restart the polling interval
   */
  private startPollingInterval(): void {
    // Clear any existing interval
    if (this.pollingIntervalId) {
      clearInterval(this.pollingIntervalId);
    }

    // Only start if polling is enabled and document is visible
    if (!this.isPollingEnabled) {
      return;
    }

    if (isPlatformBrowser(this.platformId) && document.hidden && !this.desktopNotifications.isDesktop) {
      this.logger.debug('[Polling] Document is hidden, not starting interval');
      return;
    }

    this.pollingIntervalId = setInterval(async () => {
      await this.performPollingCheck();
    }, this.desktopNotifications.isDesktop ? 60 * 1000 : this.POLLING_INTERVAL_MS);

    this.logger.debug('[Polling] Started polling interval');
  }

  /**
   * Handle visibility change events
   * When the app becomes visible after being hidden, immediately check for new notifications
   */
  private handleVisibilityChange(): void {
    if (!isPlatformBrowser(this.platformId)) {
      return;
    }

    if (document.hidden && !this.desktopNotifications.isDesktop) {
      // App is now hidden - stop the polling interval to conserve resources
      this.logger.debug('[Polling] App hidden, pausing polling interval');
      if (this.pollingIntervalId) {
        clearInterval(this.pollingIntervalId);
        this.pollingIntervalId = null;
      }
    } else {
      // App is now visible - check immediately and restart polling
      this.logger.debug('[Polling] App visible, checking for notifications and resuming polling');

      // Immediately check for new notifications (with rate limiting)
      this.performPollingCheck();

      // Restart the polling interval
      this.startPollingInterval();
    }
  }

  /**
   * Perform a polling check for new notifications
   * This is rate-limited to prevent excessive checks
   */
  private async performPollingCheck(): Promise<void> {
    // Check if user is authenticated
    if (!this.accountState.pubkey()) {
      this.logger.debug('[Polling] No authenticated user, skipping check');
      return;
    }

    // Rate limit: don't check more frequently than MIN_TIME_BETWEEN_CHECKS_MS
    const now = Date.now();
    if (now - this.lastCheckTime < this.MIN_TIME_BETWEEN_CHECKS_MS) {
      this.logger.debug('[Polling] Rate limited, skipping check');
      return;
    }

    this.lastCheckTime = now;

    try {
      await this.checkForNewNotifications();
      this.logger.debug('[Polling] Periodic notification check completed');
    } catch (error) {
      this.logger.error('[Polling] Periodic notification check failed', error);
    }
  }

  async reconcileRecentNotifications(days = this.RECENT_RECONCILE_DAYS, force = false): Promise<void> {
    const pubkey = this.accountState.pubkey();
    if (!pubkey) {
      return;
    }

    const nowMs = Date.now();
    const lastRun = this.lastRecentReconcileByPubkey.get(pubkey) ?? 0;
    if (!force && nowMs - lastRun < this.RECENT_RECONCILE_INTERVAL_MS) {
      return;
    }

    this.forcedRecentReconcileDaysByPubkey.set(pubkey, days);

    if (this.isChecking()) {
      this.scheduleQueuedRecentReconciliation();
      return;
    }

    await this.checkForNewNotifications();
  }

  private scheduleQueuedRecentReconciliation(): void {
    if (this.queuedReconcileTimeoutId) {
      return;
    }

    this.queuedReconcileTimeoutId = setTimeout(() => {
      this.queuedReconcileTimeoutId = null;

      if (this.isChecking()) {
        this.scheduleQueuedRecentReconciliation();
        return;
      }

      this.checkForNewNotifications().catch((error) => {
        this.logger.error('[RecentReconcile] Failed to run queued reconciliation', error);
      });
    }, 2000);
  }

  private getRecentReconcileDays(pubkey: string, nowMs: number): number | undefined {
    const forcedDays = this.forcedRecentReconcileDaysByPubkey.get(pubkey);
    if (forcedDays !== undefined) {
      this.forcedRecentReconcileDaysByPubkey.delete(pubkey);
      return forcedDays;
    }

    const lastRun = this.lastRecentReconcileByPubkey.get(pubkey) ?? 0;
    if (nowMs - lastRun >= this.RECENT_RECONCILE_INTERVAL_MS) {
      return this.RECENT_RECONCILE_DAYS;
    }

    return undefined;
  }

  private markRecentReconciled(pubkey: string, nowMs: number): void {
    this.lastRecentReconcileByPubkey.set(pubkey, nowMs);
  }

  /**
   * Check for new content notifications since last check
   * @param limitDays If provided, only fetch notifications from the last N days (for initial load)
   */
  async checkForNewNotifications(limitDays?: number): Promise<void> {
    if (this.isChecking()) {
      this.logger.debug('Already checking for notifications, skipping');
      return;
    }

    const pubkey = this.accountState.pubkey();
    if (!pubkey) {
      this.logger.debug('No active account, skipping notification check');
      return;
    }

    this.isChecking.set(true);

    try {
      this.logger.info('Checking for new content notifications');
      // CRITICAL: Always read from storage for the current account, not from in-memory signal
      // The signal is not account-specific and can be stale after account switches
      let since = await this.getLastCheckTimestamp();
      const nowMs = Date.now();
      const now = Math.floor(nowMs / 1000); // Nostr uses seconds
      const recentReconcileDays = this.getRecentReconcileDays(pubkey, nowMs);

      // Apply overlap buffer for returning checks to catch events missed due to relay delays.
      // Events can be missed if relays were slow to receive/index them, or if the relay
      // timeout (5s) expired before all events were returned. The deduplication logic in
      // createContentNotification() prevents this from creating duplicate notifications.
      if (since > 0) {
        since = since - this.OVERLAP_BUFFER_SECONDS;
      }

      // Default to 7 days back maximum to avoid loading too much history
      // This applies when: since is 0 (first time), since is very old, or cache was cleared
      const defaultMaxDays = 7;
      const defaultLimitTimestamp = Math.floor(
        (Date.now() - defaultMaxDays * 24 * 60 * 60 * 1000) / 1000,
      );

      // Always ensure we don't go further back than the default limit
      since = Math.max(since, defaultLimitTimestamp);

      // If limitDays is specified and is more restrictive, use it instead
      // This is useful for first-time users to avoid loading too much history
      if (limitDays !== undefined && limitDays > 0) {
        const limitTimestamp = Math.floor(
          (nowMs - limitDays * 24 * 60 * 60 * 1000) / 1000,
        );
        since = Math.max(since, limitTimestamp);
        this.logger.info(
          `Limiting notification fetch to last ${limitDays} days (since ${new Date(since * 1000).toISOString()})`,
        );
      }

      if (recentReconcileDays !== undefined && recentReconcileDays > 0) {
        const reconcileTimestamp = now - recentReconcileDays * 24 * 60 * 60;
        since = Math.min(since, reconcileTimestamp);
        this.logger.info(
          `[RecentReconcile] Reconciling notifications for the last ${recentReconcileDays} days`,
        );
      }

      // Never go below the clear floor: once the user clears all notifications,
      // nothing older than the clear time should reappear until they reset.
      const clearedAt = this.accountLocalState.getNotificationClearedAt(pubkey);
      if (clearedAt > 0) {
        since = Math.max(since, clearedAt);
      }

      this.logger.debug(
        `Fetching notifications since timestamp: ${since} (${new Date(since * 1000).toISOString()})`,
      );

      // Check for all notification types in parallel
      // Pass the pubkey to each check function
      await Promise.all([
        this.checkForNewFollowers(pubkey, since),
        this.checkForMentions(pubkey, since),
        this.checkForReposts(pubkey, since),
        this.checkForReplies(pubkey, since),
        this.checkForReactions(pubkey, since),
        this.checkForZaps(pubkey, since),
      ]);

      // Update the last check timestamp
      await this.updateLastCheckTimestamp(now);
      this._lastCheckTimestamp.set(now);
      if (recentReconcileDays !== undefined) {
        this.markRecentReconciled(pubkey, nowMs);
      }

      this.logger.info('Completed checking for new content notifications');
    } catch (error) {
      this.logger.error('Failed to check for new notifications', error);
    } finally {
      this.isChecking.set(false);
    }
  }

  /**
   * Check for new followers (kind 3 events mentioning the user).
   *
   * On first login (or after notification reset), paginates through ALL kind 3
   * events that reference the user's pubkey (500 per batch until exhausted).
   * All followers are aggregated into a single summary notification with a link
   * to the followers page, and all pubkeys are stored as processed.
   *
   * On subsequent checks, uses the stored followerCheckLastTimestamp (minus 1 hour
   * for time-drift tolerance) to fetch only new kind 3 events. New followers get
   * individual notifications; already-processed followers are silently ignored.
   */
  private async checkForNewFollowers(pubkey: string, since: number): Promise<void> {
    try {
      const followerCheckTimestamp = this.accountLocalState.getFollowerCheckLastTimestamp(pubkey);
      const isFirstCheck = followerCheckTimestamp === 0;
      const now = Math.floor(Date.now() / 1000);

      if (isFirstCheck) {
        // First-time scan: paginate through ALL kind 3 events, ignoring the `since` cap
        await this.scanAllFollowers(pubkey, now);
      } else {
        // Subsequent check: use stored timestamp minus 1 hour for time-drift tolerance
        const effectiveSince = Math.max(since, followerCheckTimestamp - 3600);

        this.logger.debug(`Checking for new followers since ${effectiveSince}`);

        const events = await this.fetchNotificationEvents(
          {
            kinds: [kinds.Contacts],
            '#p': [pubkey],
            since: effectiveSince,
          },
          NOTIFICATION_QUERY_LIMITS.FOLLOWERS,
          'followers',
        );

        this.logger.debug(`Found ${events.length} potential follow events`);

        for (const event of events) {
          await this.processFollowerEvent(pubkey, event);
        }
      }

      // Always update the follower check timestamp after processing
      this.accountLocalState.setFollowerCheckLastTimestamp(pubkey, now);
    } catch (error) {
      this.logger.error('Failed to check for new followers', error);
    }
  }

  /** Batch size for paginated follower scanning */
  private readonly FOLLOWER_SCAN_BATCH_SIZE = 500;

  private eventShowsFollower(event: Event, pubkey: string): boolean {
    return event.tags.some((tag) => tag[0] === 'p' && tag[1] === pubkey);
  }

  private sortEventsNewestFirst(events: Event[]): Event[] {
    return [...events].sort((left, right) => {
      if (right.created_at !== left.created_at) {
        return right.created_at - left.created_at;
      }

      return right.id.localeCompare(left.id);
    });
  }

  private async fetchNotificationEvents(
    filter: Filter,
    limit: number,
    context: string,
  ): Promise<Event[]> {
    const eventsById = new Map<string, Event>();
    const since = filter.since;
    let until = filter.until;

    for (let page = 0; page < MAX_NOTIFICATION_QUERY_PAGES; page++) {
      const pageFilter: Filter = {
        ...filter,
        limit,
        ...(until !== undefined ? { until } : {}),
      };

      const batch = await this.accountRelay.getMany(pageFilter);
      if (batch.length === 0) {
        break;
      }

      let oldestTimestamp = Number.POSITIVE_INFINITY;
      let newEventsInBatch = 0;

      for (const event of batch) {
        if (since !== undefined && event.created_at < since) {
          continue;
        }

        if (filter.until !== undefined && event.created_at > filter.until) {
          continue;
        }

        oldestTimestamp = Math.min(oldestTimestamp, event.created_at);

        if (!eventsById.has(event.id)) {
          eventsById.set(event.id, event);
          newEventsInBatch++;
        }
      }

      this.logger.debug(
        `[NotificationFetch] ${context} page ${page + 1}: ${batch.length} relay events, ${newEventsInBatch} new unique`,
      );

      if (
        !Number.isFinite(oldestTimestamp) ||
        newEventsInBatch === 0 ||
        newEventsInBatch < limit ||
        (since !== undefined && oldestTimestamp <= since)
      ) {
        break;
      }

      if (until !== undefined && oldestTimestamp >= until) {
        until -= 1;
      } else {
        until = oldestTimestamp;
      }
    }

    return this.sortEventsNewestFirst([...eventsById.values()]);
  }

  private async hasHistoricalFollowEvent(pubkey: string, event: Event): Promise<boolean> {
    const storedEvents = await this.database.getEventsByPubkeyAndKind(event.pubkey, kinds.Contacts);
    const hasStoredHistoricalFollow = storedEvents.some((storedEvent) => {
      if (storedEvent.id === event.id) {
        return false;
      }

      if (storedEvent.created_at >= event.created_at) {
        return false;
      }

      return this.eventShowsFollower(storedEvent, pubkey);
    });

    if (hasStoredHistoricalFollow) {
      return true;
    }

    const relayEvents = await this.accountRelay.getMany({
      kinds: [kinds.Contacts],
      authors: [event.pubkey],
      until: event.created_at,
      limit: 10,
    });

    return relayEvents.some((previousEvent) => {
      if (previousEvent.id === event.id) {
        return false;
      }

      if (previousEvent.created_at >= event.created_at) {
        return false;
      }

      return this.eventShowsFollower(previousEvent, pubkey);
    });
  }

  /**
   * Paginate through ALL kind 3 events that reference the user's pubkey.
   * Fetches 500 events at a time, using the oldest event's created_at as the
   * next `until` boundary, until no more events are returned.
   * All discovered followers are aggregated into a single summary notification.
   */
  private async scanAllFollowers(pubkey: string, now: number): Promise<void> {
    let uniqueFollowerCount = 0;
    let until: number | undefined;
    let totalFetched = 0;

    this.logger.info('[FollowerScan] Starting full follower scan (first-time or reset)');

    // Remove any existing follower summary so the fresh scan can create a new one.
    // We must await the DB deletion because createContentNotification checks storage
    // for duplicates — a fire-and-forget delete would race and block creation.
    const existingSummaryId = `content-${NotificationType.FOLLOWER_SUMMARY}-${pubkey}`;
    this.notificationService.removeNotification(existingSummaryId);
    try {
      await this.database.deleteNotification(existingSummaryId);
    } catch {
      // Ignore — may not exist yet
    }

    while (true) {
      const filter: Filter = {
        kinds: [kinds.Contacts],
        '#p': [pubkey],
        limit: this.FOLLOWER_SCAN_BATCH_SIZE,
        ...(until !== undefined ? { until } : {}),
      };

      const events = await this.accountRelay.getMany(filter);
      totalFetched += events.length;

      this.logger.debug(
        `[FollowerScan] Batch returned ${events.length} events (total so far: ${totalFetched})`,
      );

      if (events.length === 0) {
        break;
      }

      // Find the oldest timestamp in this batch for the next pagination cursor
      let oldestTimestamp = Infinity;
      const batchFollowerPubkeys: string[] = [];
      const seenInBatch = new Set<string>();

      for (const event of events) {
        if (event.created_at < oldestTimestamp) {
          oldestTimestamp = event.created_at;
        }

        if (event.pubkey === pubkey) continue;
        if (seenInBatch.has(event.pubkey)) continue;
        if (this.accountLocalState.hasProcessedFollowerNotification(pubkey, event.pubkey)) continue;

        const followsCurrentUser = event.tags.some((tag) => tag[0] === 'p' && tag[1] === pubkey);
        if (!followsCurrentUser) continue;

        seenInBatch.add(event.pubkey);
        batchFollowerPubkeys.push(event.pubkey);
      }

      if (batchFollowerPubkeys.length > 0) {
        uniqueFollowerCount += batchFollowerPubkeys.length;
        this.accountLocalState.markFollowerNotificationsBatchProcessed(
          pubkey,
          batchFollowerPubkeys,
          now,
        );
      }

      // If we got fewer events than the batch size, we've exhausted all events
      if (events.length < this.FOLLOWER_SCAN_BATCH_SIZE) {
        break;
      }

      // Move the cursor back: use oldest timestamp to avoid re-fetching the same batch.
      // If the cursor didn't change (all events share the same timestamp), subtract 1 to
      // avoid an infinite loop re-fetching the same batch.
      if (until === oldestTimestamp) {
        until = oldestTimestamp - 1;
      } else {
        until = oldestTimestamp;
      }
    }

    this.logger.info(
      `[FollowerScan] Complete. Found ${uniqueFollowerCount} unique followers from ${totalFetched} events`,
    );

    if (uniqueFollowerCount > 0) {
      const message =
        uniqueFollowerCount === 1
          ? $localize`:@@notifications.summary.single-follower:1 person is following you`
          : $localize`:@@notifications.summary.multiple-followers:${uniqueFollowerCount}:count: people are following you`;

      await this.createContentNotification({
        type: NotificationType.FOLLOWER_SUMMARY,
        title: $localize`:@@notifications.type.followers:Followers`,
        message,
        authorPubkey: pubkey,
        recipientPubkey: pubkey,
        timestamp: now * 1000,
        metadata: {
          followerCount: uniqueFollowerCount,
        },
      });
    }
  }

  /**
   * Process a kind 3 contact list event as a potential follow notification.
   * Uses persisted account-local state to ensure each follower is only processed once.
   */
  private async processFollowerEvent(pubkey: string, event: Event): Promise<void> {
    if (event.pubkey === pubkey) {
      return;
    }

    const followsCurrentUser = this.eventShowsFollower(event, pubkey);
    if (!followsCurrentUser) {
      return;
    }

    if (this.accountLocalState.hasProcessedFollowerNotification(pubkey, event.pubkey)) {
      return;
    }

    if (await this.hasHistoricalFollowEvent(pubkey, event)) {
      this.accountLocalState.markFollowerNotificationProcessed(
        pubkey,
        event.pubkey,
        event.created_at,
      );
      return;
    }

    await this.createContentNotification({
      type: NotificationType.NEW_FOLLOWER,
      title: $localize`:@@notifications.type.new-follower:New follower`,
      message: $localize`:@@notifications.message.new-follower:Someone started following you`,
      authorPubkey: event.pubkey,
      recipientPubkey: pubkey,
      eventId: event.id,
      kind: 3,
      sourceEvent: event,
      timestamp: event.created_at * 1000,
    });

    // Persist follower as processed so future contact list updates from this user
    // do not depend on p-tag ordering and won't duplicate follow notifications.
    this.accountLocalState.markFollowerNotificationProcessed(
      pubkey,
      event.pubkey,
      event.created_at,
    );
  }

  /**
   * Check for mentions (kind 1 events with 'p' tag pointing to user)
   */
  private async checkForMentions(pubkey: string, since: number): Promise<void> {
    try {
      this.logger.debug(`Checking for mentions since ${since}`);

      const events = await this.fetchNotificationEvents(
        {
          kinds: [kinds.ShortTextNote],
          '#p': [pubkey],
          since,
        },
        NOTIFICATION_QUERY_LIMITS.MENTIONS,
        'mentions',
      );

      this.logger.debug(`Found ${events.length} potential mention events`);

      for (const event of events) {
        // Skip if the author is the current user (don't notify yourself)
        if (event.pubkey === pubkey) {
          continue;
        }

        // Skip events with too many tagged accounts (spam prevention)
        if (this.shouldFilterMassTaggedEvent(event)) {
          continue;
        }

        // Filter out replies (which have 'e' tags referencing the original note)
        // and only keep pure mentions
        const hasReplyTag = event.tags.some(
          (tag) => tag[0] === 'e' && (tag[3] === 'reply' || tag[3] === 'root'),
        );

        if (!hasReplyTag) {
          const resolvedMessage = await this.resolveEventReferences(event.content);
          await this.createContentNotification({
            type: NotificationType.MENTION,
            title: $localize`:@@notifications.type.mentioned-you:Mentioned you`,
            message: this.truncateContentPreview(resolvedMessage),
            authorPubkey: event.pubkey,
            recipientPubkey: pubkey,
            eventId: event.id,
            kind: 1,
            sourceEvent: event,
            timestamp: event.created_at * 1000,
            metadata: {
              content: event.content,
            },
          });
        }
      }
    } catch (error) {
      this.logger.error('Failed to check for mentions', error);
    }
  }

  /**
   * Check for reposts (kind 6 events)
   */
  private async checkForReposts(pubkey: string, since: number): Promise<void> {
    try {
      this.logger.debug(`Checking for reposts since ${since}`);

      const events = await this.fetchNotificationEvents(
        {
          kinds: [kinds.Repost, 16],
          '#p': [pubkey],
          since,
        },
        NOTIFICATION_QUERY_LIMITS.REPOSTS,
        'reposts',
      );

      this.logger.debug(`Found ${events.length} repost events`);

      for (const event of events) {
        // Skip if the reposter is the current user (don't notify yourself)
        if (event.pubkey === pubkey) {
          continue;
        }

        // Skip events with too many tagged accounts (spam prevention)
        if (this.shouldFilterMassTaggedEvent(event)) {
          continue;
        }

        const eTag = event.tags.find((tag) => tag[0] === 'e');
        const repostedEventAuthorPubkey = await this.getEventAuthorPubkey(eTag?.[1]);
        const repostedOwnNote = repostedEventAuthorPubkey === pubkey;
        const repostMessage = repostedOwnNote
          ? $localize`:@@notifications.type.reposted-your-note:Reposted your note`
          : $localize`:@@notifications.type.reposted-mentioned-note:Reposted a note mentioning you`;

        await this.createContentNotification({
          type: NotificationType.REPOST,
          title: repostMessage,
          message: repostMessage,
          authorPubkey: event.pubkey,
          recipientPubkey: pubkey,
          eventId: event.id,
          kind: event.kind,
          sourceEvent: event,
          timestamp: event.created_at * 1000,
          metadata: {
            repostEventId: event.id,
            repostedEventId: eTag?.[1],
            relatedToOwnNote: repostedOwnNote,
            relatedToMentionedNote: !repostedOwnNote,
          },
        });
      }
    } catch (error) {
      this.logger.error('Failed to check for reposts', error);
    }
  }

  /**
   * Check for replies (kind 1 events with 'e' tag marked as 'reply')
   */
  private async checkForReplies(pubkey: string, since: number): Promise<void> {
    try {
      this.logger.debug(`Checking for replies since ${since}`);

      const events = await this.fetchNotificationEvents(
        {
          kinds: [kinds.ShortTextNote],
          '#p': [pubkey],
          since,
        },
        NOTIFICATION_QUERY_LIMITS.REPLIES,
        'replies',
      );

      this.logger.debug(`Found ${events.length} potential reply events`);

      for (const event of events) {
        // Skip if the replier is the current user (don't notify yourself)
        if (event.pubkey === pubkey) {
          continue;
        }

        // Skip events with too many tagged accounts (spam prevention)
        if (this.shouldFilterMassTaggedEvent(event)) {
          continue;
        }

        // Only include events that have a reply marker
        const hasReplyTag = event.tags.some(
          (tag) => tag[0] === 'e' && (tag[3] === 'reply' || tag[3] === 'root'),
        );

        if (hasReplyTag) {
          const replyToTag = event.tags.find(
            (tag) => tag[0] === 'e' && (tag[3] === 'reply' || tag[3] === 'root'),
          );
          const repliedToEventAuthorPubkey = await this.getEventAuthorPubkey(replyToTag?.[1]);
          const repliedToOwnNote = repliedToEventAuthorPubkey === pubkey;
          const resolvedMessage = await this.resolveEventReferences(event.content);
          const replyMessage =
            this.truncateContentPreview(resolvedMessage) ||
            (repliedToOwnNote
              ? $localize`:@@notifications.type.replied-your-note:Replied to your note`
              : $localize`:@@notifications.type.replied-mentioned-note:Replied to a note mentioning you`);

          await this.createContentNotification({
            type: NotificationType.REPLY,
            title: repliedToOwnNote
              ? $localize`:@@notifications.type.replied-your-note:Replied to your note`
              : $localize`:@@notifications.type.replied-mentioned-note:Replied to a note mentioning you`,
            message: replyMessage,
            authorPubkey: event.pubkey,
            recipientPubkey: pubkey,
            eventId: event.id,
            kind: 1,
            sourceEvent: event,
            timestamp: event.created_at * 1000,
            metadata: {
              content: event.content,
              replyEventId: event.id,
              repliedToEventId: replyToTag?.[1],
              relatedToOwnNote: repliedToOwnNote,
              relatedToMentionedNote: !repliedToOwnNote,
            },
          });
        }
      }
    } catch (error) {
      this.logger.error('Failed to check for replies', error);
    }
  }

  /**
   * Check for reactions (kind 7 events)
   */
  private async checkForReactions(pubkey: string, since: number): Promise<void> {
    try {
      this.logger.debug(`Checking for reactions since ${since}`);

      const events = await this.fetchNotificationEvents(
        {
          kinds: [kinds.Reaction],
          '#p': [pubkey],
          since,
        },
        NOTIFICATION_QUERY_LIMITS.REACTIONS,
        'reactions',
      );

      this.logger.debug(`Found ${events.length} reaction events`);

      for (const event of events) {
        // Skip if the reactor is the current user (don't notify yourself)
        if (event.pubkey === pubkey) {
          continue;
        }

        // Skip events with too many tagged accounts (spam prevention)
        if (this.shouldFilterMassTaggedEvent(event)) {
          continue;
        }

        // Convert '+' to heart emoji for better display, otherwise use the actual reaction
        const rawContent = event.content || '+';
        const reactionContent = !rawContent || rawContent === '+' ? '❤️' : rawContent;

        // Extract custom emoji URL from tags (NIP-30)
        // Custom emojis have content in :shortcode: format and an emoji tag with the URL
        let customEmojiUrl: string | undefined;
        if (rawContent.startsWith(':') && rawContent.endsWith(':')) {
          const shortcode = rawContent.slice(1, -1); // Remove colons
          const emojiTag = event.tags.find((tag) => tag[0] === 'emoji' && tag[1] === shortcode);
          if (emojiTag?.[2]) {
            customEmojiUrl = emojiTag[2];
          }
        }

        // Extract the event being reacted to from the 'e' tag
        const eTag = event.tags.find((tag) => tag[0] === 'e');
        const reactedEventId = eTag?.[1];

        // Try to fetch the original event content to show in the notification
        let reactedEventContent = '';
        let reactedEventAuthorPubkey: string | undefined;
        let reactedEventMentionsRecipient = false;
        if (reactedEventId) {
          try {
            // First try to get from local database
            let reactedEvent = await this.database.getEventById(reactedEventId);

            // If not found locally, try from relay
            if (!reactedEvent) {
              reactedEvent = await this.accountRelay.get({
                ids: [reactedEventId],
              });
            }

            reactedEventAuthorPubkey = reactedEvent?.pubkey;
            reactedEventMentionsRecipient =
              reactedEvent?.tags.some((tag) => tag[0] === 'p' && tag[1] === pubkey) ?? false;

            if (reactedEvent?.content) {
              reactedEventContent = await this.resolveEventReferences(reactedEvent.content);
              reactedEventContent = this.truncateContentPreview(reactedEventContent);
            }
          } catch (error) {
            this.logger.debug('Failed to fetch reacted event content', error);
          }
        }

        const reactedToOwnNote = reactedEventAuthorPubkey === pubkey;
        const reactedToMentionedNote = !reactedToOwnNote && reactedEventMentionsRecipient;

        // Avoid false positives when the reaction event contains '#p' for the user,
        // but the actual reacted note is neither authored by nor mentioning the user.
        if (!reactedToOwnNote && !reactedToMentionedNote) {
          continue;
        }

        await this.createContentNotification({
          type: NotificationType.REACTION,
          title: reactedToOwnNote
            ? $localize`:@@notifications.type.reaction.your-note:Reacted ${reactionContent}:reaction: to your note`
            : $localize`:@@notifications.type.reaction.mentioned-note:Reacted ${reactionContent}:reaction: to a note mentioning you`,
          message:
            reactedEventContent ||
            (reactedToOwnNote
              ? $localize`:@@notifications.message.reaction.your-note:Reacted to your note`
              : $localize`:@@notifications.message.reaction.mentioned-note:Reacted to a note mentioning you`),
          authorPubkey: event.pubkey,
          recipientPubkey: pubkey,
          eventId: reactedEventId, // Use the event being reacted to, not the reaction event
          sourceEvent: event,
          timestamp: event.created_at * 1000,
          metadata: {
            reactionContent,
            reactionEventId: event.id, // Store the reaction event ID for reference
            customEmojiUrl, // Store custom emoji URL for NIP-30 emojis
            relatedToOwnNote: reactedToOwnNote,
            relatedToMentionedNote: reactedToMentionedNote,
          },
        });
      }
    } catch (error) {
      this.logger.error('Failed to check for reactions', error);
    }
  }

  /**
   * Check for zaps (kind 9735 events)
   */
  private async checkForZaps(pubkey: string, since: number): Promise<void> {
    try {
      this.logger.debug(`Checking for zaps since ${since}`);

      const events = await this.fetchNotificationEvents(
        {
          kinds: [9735], // Zap receipt
          '#p': [pubkey],
          since,
        },
        NOTIFICATION_QUERY_LIMITS.ZAPS,
        'zaps',
      );

      this.logger.debug(`Found ${events.length} zap events`);

      for (const event of events) {
        // Skip events with too many tagged accounts (spam prevention)
        if (this.shouldFilterMassTaggedEvent(event)) {
          continue;
        }

        // Extract the zap sender's pubkey from the description tag (zap request)
        const descriptionTag = event.tags.find((tag) => tag[0] === 'description');
        let zapperPubkey = event.pubkey; // Fallback to LNURL service pubkey
        let zapRequestEventId: string | undefined;
        let zapContent: string | undefined;

        if (descriptionTag && descriptionTag[1]) {
          try {
            const zapRequest = JSON.parse(descriptionTag[1]);
            if (zapRequest && zapRequest.pubkey) {
              zapperPubkey = zapRequest.pubkey; // This is the actual zapper

              // Extract the content/message from the zap request
              if (zapRequest.content && typeof zapRequest.content === 'string') {
                zapContent = zapRequest.content.trim();
              }

              // Extract the event that was zapped (if any)
              const eTag = zapRequest.tags?.find((t: string[]) => t[0] === 'e');
              if (eTag && eTag[1]) {
                zapRequestEventId = eTag[1];
              }
            }
          } catch (err) {
            this.logger.warn('Failed to parse zap request description', err);
          }
        }

        // Extract zap amount from bolt11 tag if available
        const bolt11Tag = event.tags.find((tag) => tag[0] === 'bolt11');
        let zapAmount = 0;

        if (bolt11Tag && bolt11Tag[1]) {
          try {
            // Use nostr-tools to properly decode bolt11 invoice amount
            const amountSats = nip57.getSatoshisAmountFromBolt11(bolt11Tag[1]);
            if (amountSats) {
              zapAmount = amountSats; // Amount is already in satoshis
            }
          } catch (error) {
            this.logger.warn('Failed to parse bolt11 amount from zap receipt', error);
            // Fallback: try to get amount from the zap request
            try {
              const zapRequest =
                descriptionTag && descriptionTag[1] ? JSON.parse(descriptionTag[1]) : null;
              if (zapRequest) {
                const amountTag = zapRequest.tags?.find((t: string[]) => t[0] === 'amount');
                if (amountTag && amountTag[1]) {
                  zapAmount = Math.round(parseInt(amountTag[1], 10) / 1000); // Convert msats to sats
                }
              }
            } catch (fallbackError) {
              this.logger.warn('Fallback amount parsing also failed', fallbackError);
            }
          }
        }

        // Skip if the zapper is the current user (don't notify yourself)
        if (zapperPubkey === pubkey) {
          continue;
        }

        await this.createContentNotification({
          type: NotificationType.ZAP,
          title: $localize`:@@notifications.type.zapped-you:Zapped you`,
          message: zapAmount > 0 ? `${zapAmount} sats` : undefined,
          authorPubkey: zapperPubkey, // Use the actual zapper's pubkey
          recipientPubkey: pubkey, // The account that received this zap
          eventId: zapRequestEventId, // Use the zapped event ID (undefined for profile zaps)
          sourceEvent: event,
          timestamp: event.created_at * 1000,
          metadata: {
            zapAmount,
            zappedEventId: zapRequestEventId, // Store which event was zapped
            zapReceiptId: event.id, // Store the zap receipt ID for reference
            recipientPubkey: pubkey, // Store recipient for profile zap navigation
            content: zapContent, // Store the zap message/comment
          },
        });
      }
    } catch (error) {
      this.logger.error('Failed to check for zaps', error);
    }
  }

  /**
   * Create a content notification
   */
  private async createContentNotification(data: {
    type: NotificationType;
    title: string;
    message?: string;
    authorPubkey: string;
    recipientPubkey: string; // The account that received this notification
    eventId?: string;
    kind?: number;
    sourceEvent?: Event;
    timestamp: number;
    metadata?: {
      content?: string;
      reactionContent?: string;
      reactionEventId?: string; // For reactions, the reaction event ID (kind 7)
      replyEventId?: string; // For replies, the reply event ID (kind 1)
      repliedToEventId?: string; // For replies, the event being replied to
      repostEventId?: string; // For reposts, the repost event ID (kind 6/16)
      repostedEventId?: string; // For reposts, the event being reposted
      customEmojiUrl?: string; // For reactions, the custom emoji image URL (NIP-30)
      relatedToOwnNote?: boolean; // Whether the notification targets the user's own note
      relatedToMentionedNote?: boolean; // Whether the notification targets a note mentioning the user
      relayHints?: string[];
      zapAmount?: number;
      zappedEventId?: string; // The event that was zapped (if any)
      zapReceiptId?: string; // The zap receipt event ID (kind 9735)
      recipientPubkey?: string; // For profile zaps, the recipient's pubkey
      followerCount?: number; // For follower summary, total follower count
      followerPubkeys?: string[]; // For follower summary, the list of follower pubkeys
    };
  }): Promise<void> {
    // CRITICAL: Filter out notifications from muted/blocked accounts
    // Don't create or store notifications from muted users at all
    // Skip this check for FOLLOWER_SUMMARY since authorPubkey is just the first follower
    const mutedAccounts = this.accountState.mutedAccounts();
    if (
      data.type !== NotificationType.FOLLOWER_SUMMARY &&
      mutedAccounts.includes(data.authorPubkey)
    ) {
      this.logger.debug(`Skipping notification from muted account: ${data.authorPubkey}`);
      return;
    }

    // Generate unique notification ID
    // For zaps, always use the zap receipt ID (unique per zap) to avoid duplicates
    // For reactions, use the reaction event ID (unique per reaction) to avoid deduplication issues
    // when multiple users react to the same post
    // For other notification types, use eventId if available
    let notificationId: string;

    if (data.type === NotificationType.FOLLOWER_SUMMARY) {
      // For follower summary, use a stable ID per recipient so it can be replaced on re-check
      notificationId = `content-${data.type}-${data.recipientPubkey}`;
    } else if (data.type === NotificationType.ZAP && data.metadata?.zapReceiptId) {
      // For zaps, use the zap receipt ID (unique for each zap)
      notificationId = `content-${data.type}-${data.metadata.zapReceiptId}`;
    } else if (data.type === NotificationType.REACTION && data.metadata?.reactionEventId) {
      // For reactions, use the reaction event ID (unique for each reaction)
      // This prevents deduplication when multiple users react to the same post
      notificationId = `content-${data.type}-${data.metadata.reactionEventId}`;
    } else if (data.eventId) {
      // For other notifications, use the event ID
      notificationId = `content-${data.type}-${data.eventId}`;
    } else {
      // Fallback to timestamp-based ID
      notificationId = `content-${data.type}-${data.authorPubkey}-${data.timestamp}`;
    }

    // Check if notification already exists to prevent duplicates
    // This prevents re-parsed events from marking already-read notifications as unread

    // First check in-memory notifications (fastest)
    const existingInMemory = this.notificationService
      .notifications()
      .find((n) => n.id === notificationId);
    if (existingInMemory) {
      this.logger.debug(
        `Skipping duplicate notification: ${notificationId} (already exists in memory)`,
      );
      return;
    }

    // Also check storage as a fallback (in case notification was cleared from memory but still in storage)
    const existingInStorage = await this.database.getNotification(notificationId);
    if (existingInStorage) {
      this.logger.debug(
        `Skipping duplicate notification: ${notificationId} (already exists in storage)`,
      );
      return;
    }

    const relayHints = await this.getRelayHintsForAuthor(data.authorPubkey);
    // Retain only the relevant NIP-24 hashtag signal alongside the bounded preview.
    const hasAirdropTag = data.kind === kinds.ShortTextNote &&
      getCappedHashtags(data.sourceEvent).some(tag => tag.toLowerCase() === 'airdrop');

    const notification: ContentNotification = {
      id: notificationId,
      type: data.type,
      title: data.title,
      message: data.message,
      timestamp: data.timestamp,
      read: this.shouldCreateNotificationAsRead(data.recipientPubkey, data.timestamp),
      recipientPubkey: data.recipientPubkey, // Store which account received this notification
      authorPubkey: data.authorPubkey,
      eventId: data.eventId,
      kind: data.kind,
      metadata: {
        ...data.metadata,
        ...(hasAirdropTag && { hasAirdropTag }),
        relayHints: data.metadata?.relayHints ?? relayHints,
      },
    };

    // Persist the source event so notification clicks can resolve immediately from local storage.
    if (data.sourceEvent) {
      try {
        await this.database.saveEvent(data.sourceEvent);
      } catch (error) {
        this.logger.debug('Failed to persist source event for notification', error);
      }
    }

    // Add to notification service (which handles storage)
    this.notificationService.addNotification(notification);
    await this.notificationService.persistNotificationToStorage(notification);

    if (!this.notificationService.likelySpamIds().has(notification.id)) {
      void this.desktopNotifications.notifyContent(notification);
    }

    this.logger.debug(`Created content notification: ${notification.id}`);
  }

  private shouldCreateNotificationAsRead(recipientPubkey: string, timestamp: number): boolean {
    const clearedAt = this.accountLocalState.getNotificationClearedAt(recipientPubkey);

    if (clearedAt <= 0) {
      return false;
    }

    return Math.floor(timestamp / 1000) <= clearedAt;
  }

  private async getRelayHintsForAuthor(pubkey: string): Promise<string[] | undefined> {
    try {
      await this.userRelayService.ensureRelaysForPubkey(pubkey);
      const relays = this.utilities.getShareRelayHints(
        this.userRelayService.getRelaysForPubkey(pubkey),
      );
      return relays.length > 0 ? relays : undefined;
    } catch (error) {
      this.logger.debug('Failed to resolve relay hints for notification author', error);
      return undefined;
    }
  }

  /**
   * Get the last check timestamp from storage for the current account
   * Returns 0 if never checked before (first-time user)
   */
  private async getLastCheckTimestamp(): Promise<number> {
    try {
      const pubkey = this.accountState.pubkey();
      if (!pubkey) {
        this.logger.debug('No pubkey available, returning 0 for last check timestamp');
        return 0;
      }

      const timestamp = this.accountLocalState.getNotificationLastCheck(pubkey);
      this.logger.info(
        `[getLastCheckTimestamp] Loaded last check timestamp for account ${pubkey.slice(0, 8)}: ${timestamp} (${new Date(timestamp * 1000).toISOString()})`,
      );
      return timestamp;
    } catch (error) {
      this.logger.error('Failed to get last check timestamp', error);
      // Return 0 as fallback for first-time detection
      return 0;
    }
  }

  /**
   * Update the last check timestamp in storage for the current account
   */
  private async updateLastCheckTimestamp(timestamp: number): Promise<void> {
    try {
      const pubkey = this.accountState.pubkey();
      if (!pubkey) {
        this.logger.warn('No pubkey available, cannot update last check timestamp');
        return;
      }

      this.accountLocalState.setNotificationLastCheck(pubkey, timestamp);
      this.logger.info(
        `[updateLastCheckTimestamp] Updated last check timestamp for account ${pubkey.slice(0, 8)} to ${timestamp} (${new Date(timestamp * 1000).toISOString()})`,
      );
    } catch (error) {
      this.logger.error('Failed to update last check timestamp', error);
    }
  }

  /**
   * Get the current checking status
   */
  get checking(): boolean {
    return this.isChecking();
  }

  /**
   * Refresh recent notifications by re-fetching from relays
   * This intentionally ignores lastCheckTimestamp so manual refresh can backfill
   * notifications missed by an earlier relay timeout or partial response.
   * It does not update lastCheckTimestamp; regular polling owns that cursor.
   * @param days Number of days to look back (default: 7 days)
   */
  async refreshRecentNotifications(days = 7): Promise<void> {
    if (this.isChecking()) {
      this.logger.debug('Already checking for notifications, skipping refresh');
      return;
    }

    const pubkey = this.accountState.pubkey();
    if (!pubkey) {
      this.logger.warn('No active account, skipping notification refresh');
      return;
    }

    this.isChecking.set(true);

    try {
      this.logger.info(`Refreshing notifications for the last ${days} days`);
      const now = Math.floor(Date.now() / 1000); // Nostr uses seconds
      let since = now - days * 24 * 60 * 60;

      // Respect the clear floor: after the user clears all notifications, a
      // refresh must not backfill anything older than the clear time. To load
      // older notifications again the user resets notifications from settings.
      const clearedAt = this.accountLocalState.getNotificationClearedAt(pubkey);
      if (clearedAt > 0) {
        since = Math.max(since, clearedAt);
      }

      this.logger.debug(
        `Fetching notifications from ${new Date(since * 1000).toISOString()} to now`,
      );

      // Check for all notification types in parallel
      await Promise.all([
        this.checkForNewFollowers(pubkey, since),
        this.checkForMentions(pubkey, since),
        this.checkForReposts(pubkey, since),
        this.checkForReplies(pubkey, since),
        this.checkForReactions(pubkey, since),
        this.checkForZaps(pubkey, since),
      ]);

      this.logger.info('Completed refreshing recent notifications');
    } catch (error) {
      this.logger.error('Failed to refresh recent notifications', error);
      throw error; // Re-throw so the UI can show an error message
    } finally {
      this.isChecking.set(false);
    }
  }

  /**
   * Check for older notifications within a specific time range
   * Used for "load more" functionality when scrolling
   * @param since Unix timestamp (seconds) - start of range
   * @param until Unix timestamp (seconds) - end of range
   */
  async checkForOlderNotifications(since: number, until: number): Promise<void> {
    if (this.isChecking()) {
      this.logger.debug('Already checking for notifications, skipping');
      return;
    }

    const pubkey = this.accountState.pubkey();
    if (!pubkey) {
      this.logger.warn('No active account, skipping older notification check');
      return;
    }

    this.isChecking.set(true);

    try {
      this.logger.info(
        `Loading older notifications from ${new Date(since * 1000).toISOString()} to ${new Date(until * 1000).toISOString()}`,
      );

      // Check for all notification types in parallel with the specific time range
      await Promise.all([
        this.checkForNewFollowersInRange(pubkey, since, until),
        this.checkForMentionsInRange(pubkey, since, until),
        this.checkForRepostsInRange(pubkey, since, until),
        this.checkForRepliesInRange(pubkey, since, until),
        this.checkForReactionsInRange(pubkey, since, until),
        this.checkForZapsInRange(pubkey, since, until),
      ]);

      this.logger.info('Completed loading older notifications');
    } catch (error) {
      this.logger.error('Failed to check for older notifications', error);
    } finally {
      this.isChecking.set(false);
    }
  }

  /**
   * Check for new followers within a specific time range
   */
  private async checkForNewFollowersInRange(
    pubkey: string,
    since: number,
    until: number,
  ): Promise<void> {
    try {
      const events = await this.fetchNotificationEvents(
        {
          kinds: [kinds.Contacts],
          '#p': [pubkey],
          since,
          until,
        },
        NOTIFICATION_QUERY_LIMITS.FOLLOWERS,
        'followers-in-range',
      );

      for (const event of events) {
        await this.processFollowerEvent(pubkey, event);
      }
    } catch (error) {
      this.logger.error('Failed to check for new followers in range', error);
    }
  }

  /**
   * Check for mentions within a specific time range
   */
  private async checkForMentionsInRange(
    pubkey: string,
    since: number,
    until: number,
  ): Promise<void> {
    try {
      const events = await this.fetchNotificationEvents(
        {
          kinds: [kinds.ShortTextNote],
          '#p': [pubkey],
          since,
          until,
        },
        NOTIFICATION_QUERY_LIMITS.MENTIONS,
        'mentions-in-range',
      );

      for (const event of events) {
        if (event.pubkey === pubkey) continue;
        if (this.shouldFilterMassTaggedEvent(event)) continue;

        const isReply = event.tags.some(
          (tag) => tag[0] === 'e' && (tag[3] === 'reply' || tag[3] === 'root'),
        );
        if (isReply) continue;

        const resolvedMessage = await this.resolveEventReferences(event.content);
        await this.createContentNotification({
          type: NotificationType.MENTION,
          title: $localize`:@@notifications.type.mentioned-you:Mentioned you`,
          message: this.truncateContentPreview(resolvedMessage),
          authorPubkey: event.pubkey,
          recipientPubkey: pubkey,
          eventId: event.id,
          kind: 1,
          sourceEvent: event,
          timestamp: event.created_at * 1000,
          metadata: { content: event.content },
        });
      }
    } catch (error) {
      this.logger.error('Failed to check for mentions in range', error);
    }
  }

  /**
   * Check for reposts within a specific time range
   */
  private async checkForRepostsInRange(
    pubkey: string,
    since: number,
    until: number,
  ): Promise<void> {
    try {
      const events = await this.fetchNotificationEvents(
        {
          kinds: [kinds.Repost, 16],
          '#p': [pubkey],
          since,
          until,
        },
        NOTIFICATION_QUERY_LIMITS.REPOSTS,
        'reposts-in-range',
      );

      for (const event of events) {
        if (event.pubkey === pubkey) continue;
        if (this.shouldFilterMassTaggedEvent(event)) continue;

        const eTag = event.tags.find((tag) => tag[0] === 'e');
        const repostedEventAuthorPubkey = await this.getEventAuthorPubkey(eTag?.[1]);
        const repostedOwnNote = repostedEventAuthorPubkey === pubkey;
        const repostMessage = repostedOwnNote
          ? $localize`:@@notifications.type.reposted-your-note:Reposted your note`
          : $localize`:@@notifications.type.reposted-mentioned-note:Reposted a note mentioning you`;

        await this.createContentNotification({
          type: NotificationType.REPOST,
          title: repostMessage,
          message: repostMessage,
          authorPubkey: event.pubkey,
          recipientPubkey: pubkey,
          eventId: event.id,
          kind: event.kind,
          sourceEvent: event,
          timestamp: event.created_at * 1000,
          metadata: {
            repostEventId: event.id,
            repostedEventId: eTag?.[1],
            relatedToOwnNote: repostedOwnNote,
            relatedToMentionedNote: !repostedOwnNote,
          },
        });
      }
    } catch (error) {
      this.logger.error('Failed to check for reposts in range', error);
    }
  }

  /**
   * Check for replies within a specific time range
   */
  private async checkForRepliesInRange(
    pubkey: string,
    since: number,
    until: number,
  ): Promise<void> {
    try {
      const events = await this.fetchNotificationEvents(
        {
          kinds: [kinds.ShortTextNote],
          '#p': [pubkey],
          since,
          until,
        },
        NOTIFICATION_QUERY_LIMITS.REPLIES,
        'replies-in-range',
      );

      for (const event of events) {
        if (event.pubkey === pubkey) continue;
        if (this.shouldFilterMassTaggedEvent(event)) continue;

        const isReply = event.tags.some(
          (tag) => tag[0] === 'e' && (tag[3] === 'reply' || tag[3] === 'root'),
        );
        if (!isReply) continue;

        const replyToTag = event.tags.find(
          (tag) => tag[0] === 'e' && (tag[3] === 'reply' || tag[3] === 'root'),
        );
        const repliedToEventAuthorPubkey = await this.getEventAuthorPubkey(replyToTag?.[1]);
        const repliedToOwnNote = repliedToEventAuthorPubkey === pubkey;

        const resolvedMessage = await this.resolveEventReferences(event.content);
        const replyMessage =
          this.truncateContentPreview(resolvedMessage) ||
          (repliedToOwnNote
            ? $localize`:@@notifications.type.replied-your-note:Replied to your note`
            : $localize`:@@notifications.type.replied-mentioned-note:Replied to a note mentioning you`);

        await this.createContentNotification({
          type: NotificationType.REPLY,
          title: repliedToOwnNote
            ? $localize`:@@notifications.type.replied-your-note:Replied to your note`
            : $localize`:@@notifications.type.replied-mentioned-note:Replied to a note mentioning you`,
          message: replyMessage,
          authorPubkey: event.pubkey,
          recipientPubkey: pubkey,
          eventId: event.id,
          kind: 1,
          sourceEvent: event,
          timestamp: event.created_at * 1000,
          metadata: {
            content: event.content,
            replyEventId: event.id,
            repliedToEventId: replyToTag?.[1],
            relatedToOwnNote: repliedToOwnNote,
            relatedToMentionedNote: !repliedToOwnNote,
          },
        });
      }
    } catch (error) {
      this.logger.error('Failed to check for replies in range', error);
    }
  }

  /**
   * Check for reactions within a specific time range
   */
  private async checkForReactionsInRange(
    pubkey: string,
    since: number,
    until: number,
  ): Promise<void> {
    try {
      const events = await this.fetchNotificationEvents(
        {
          kinds: [kinds.Reaction],
          '#p': [pubkey],
          since,
          until,
        },
        NOTIFICATION_QUERY_LIMITS.REACTIONS,
        'reactions-in-range',
      );

      for (const event of events) {
        if (event.pubkey === pubkey) continue;
        if (this.shouldFilterMassTaggedEvent(event)) continue;

        const eTag = event.tags.find((tag) => tag[0] === 'e');
        const reactedEventId = eTag?.[1];
        const rawContent = event.content || '+';
        const reactionContent = !rawContent || rawContent === '+' ? '❤️' : rawContent;

        // Extract custom emoji URL from tags (NIP-30)
        // Custom emojis have content in :shortcode: format and an emoji tag with the URL
        let customEmojiUrl: string | undefined;
        if (rawContent.startsWith(':') && rawContent.endsWith(':')) {
          const shortcode = rawContent.slice(1, -1); // Remove colons
          const emojiTag = event.tags.find((tag) => tag[0] === 'emoji' && tag[1] === shortcode);
          if (emojiTag?.[2]) {
            customEmojiUrl = emojiTag[2];
          }
        }

        // Try to fetch the original event content to show in the notification
        let reactedEventContent = '';
        let reactedEventAuthorPubkey: string | undefined;
        let reactedEventMentionsRecipient = false;
        if (reactedEventId) {
          try {
            // First try to get from local database
            let reactedEvent = await this.database.getEventById(reactedEventId);

            // If not found locally, try from relay
            if (!reactedEvent) {
              reactedEvent = await this.accountRelay.get({
                ids: [reactedEventId],
              });
            }

            reactedEventAuthorPubkey = reactedEvent?.pubkey;
            reactedEventMentionsRecipient =
              reactedEvent?.tags.some((tag) => tag[0] === 'p' && tag[1] === pubkey) ?? false;

            if (reactedEvent?.content) {
              reactedEventContent = await this.resolveEventReferences(reactedEvent.content);
              reactedEventContent = this.truncateContentPreview(reactedEventContent);
            }
          } catch (error) {
            this.logger.debug('Failed to fetch reacted event content', error);
          }
        }

        const reactedToOwnNote = reactedEventAuthorPubkey === pubkey;
        const reactedToMentionedNote = !reactedToOwnNote && reactedEventMentionsRecipient;

        // Avoid false positives when the reaction event contains '#p' for the user,
        // but the actual reacted note is neither authored by nor mentioning the user.
        if (!reactedToOwnNote && !reactedToMentionedNote) {
          continue;
        }

        await this.createContentNotification({
          type: NotificationType.REACTION,
          title: reactedToOwnNote
            ? $localize`:@@notifications.type.reaction.your-note:Reacted ${reactionContent}:reaction: to your note`
            : $localize`:@@notifications.type.reaction.mentioned-note:Reacted ${reactionContent}:reaction: to a note mentioning you`,
          message:
            reactedEventContent ||
            (reactedToOwnNote
              ? $localize`:@@notifications.message.reaction.your-note:Reacted to your note`
              : $localize`:@@notifications.message.reaction.mentioned-note:Reacted to a note mentioning you`),
          authorPubkey: event.pubkey,
          recipientPubkey: pubkey,
          eventId: reactedEventId || event.id,
          kind: 7,
          sourceEvent: event,
          timestamp: event.created_at * 1000,
          metadata: {
            reactionContent,
            reactionEventId: event.id,
            customEmojiUrl, // Store custom emoji URL for NIP-30 emojis
            relatedToOwnNote: reactedToOwnNote,
            relatedToMentionedNote: reactedToMentionedNote,
          },
        });
      }
    } catch (error) {
      this.logger.error('Failed to check for reactions in range', error);
    }
  }

  /**
   * Check for zaps within a specific time range
   */
  private async checkForZapsInRange(pubkey: string, since: number, until: number): Promise<void> {
    try {
      const events = await this.fetchNotificationEvents(
        {
          kinds: [9735],
          '#p': [pubkey],
          since,
          until,
        },
        NOTIFICATION_QUERY_LIMITS.ZAPS,
        'zaps-in-range',
      );

      for (const event of events) {
        // Skip events with too many tagged accounts (spam prevention)
        if (this.shouldFilterMassTaggedEvent(event)) continue;

        // Parse the zap request from the description tag
        const descriptionTag = event.tags.find((tag) => tag[0] === 'description');
        let zapperPubkey = event.pubkey;
        let zapContent = '';
        let zapRequestEventId: string | undefined;

        if (descriptionTag && descriptionTag[1]) {
          try {
            const zapRequest = JSON.parse(descriptionTag[1]);
            if (zapRequest && zapRequest.pubkey) {
              zapperPubkey = zapRequest.pubkey;
              if (zapRequest.content && typeof zapRequest.content === 'string') {
                zapContent = zapRequest.content.trim();
              }
              const eTag = zapRequest.tags?.find((t: string[]) => t[0] === 'e');
              if (eTag && eTag[1]) {
                zapRequestEventId = eTag[1];
              }
            }
          } catch (err) {
            this.logger.warn('Failed to parse zap request description', err);
          }
        }

        // Skip if the zapper is the current user
        if (zapperPubkey === pubkey) continue;

        // Extract zap amount from bolt11 tag
        const bolt11Tag = event.tags.find((tag) => tag[0] === 'bolt11');
        let zapAmount = 0;

        if (bolt11Tag && bolt11Tag[1]) {
          try {
            const amountSats = nip57.getSatoshisAmountFromBolt11(bolt11Tag[1]);
            if (amountSats) {
              zapAmount = amountSats;
            }
          } catch (error) {
            this.logger.warn('Failed to parse bolt11 amount from zap receipt', error);
          }
        }

        await this.createContentNotification({
          type: NotificationType.ZAP,
          title: $localize`:@@notifications.type.zapped-you:Zapped you`,
          message: zapAmount > 0 ? `${zapAmount} sats` : undefined,
          authorPubkey: zapperPubkey,
          recipientPubkey: pubkey,
          eventId: zapRequestEventId,
          kind: 9735,
          sourceEvent: event,
          timestamp: event.created_at * 1000,
          metadata: {
            zapAmount,
            zappedEventId: zapRequestEventId,
            zapReceiptId: event.id,
            recipientPubkey: pubkey,
            content: zapContent,
          },
        });
      }
    } catch (error) {
      this.logger.error('Failed to check for zaps in range', error);
    }
  }
}
