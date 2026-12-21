import {
  Component,
  inject,
  signal,
  OnInit,
  OnDestroy,
  computed,
  effect,
  ElementRef,
  ViewChild,
  untracked,
  ChangeDetectionStrategy,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Clipboard } from '@angular/cdk/clipboard';
import { FilterButtonComponent } from '../../components/filter-button/filter-button.component';
import { MatCardModule } from '@angular/material/card';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatDividerModule } from '@angular/material/divider';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { ScrollingModule, CdkVirtualScrollViewport } from '@angular/cdk/scrolling';
import { RelayPublishStatusComponent } from '../../components/relay-publish-status/relay-publish-status.component';
import { MatMenuModule } from '@angular/material/menu';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { ActivityRow, countActivityRows, groupFollowNotifications } from '../../utils/follow-notifications';
import { NotificationService } from '../../services/notification.service';
import {
  NotificationType,
  Notification,
  RelayPublishingNotification,
} from '../../services/database.service';
import { RouterModule } from '@angular/router';
import { AccountRelayService } from '../../services/relays/account-relay';
import { Router, NavigationEnd } from '@angular/router';
import { ContentNotification } from '../../services/database.service';
import { NostrRecord } from '../../interfaces';
import { nip19 } from 'nostr-tools';
import { AgoPipe } from '../../pipes/ago.pipe';
import { LocalStorageService } from '../../services/local-storage.service';
import { ContentNotificationService } from '../../services/content-notification.service';
import { AccountStateService } from '../../services/account-state.service';
import { AccountLocalStateService } from '../../services/account-local-state.service';
import { UserProfileComponent } from '../../components/user-profile/user-profile.component';
import { DataService } from '../../services/data.service';
import { LayoutService } from '../../services/layout.service';
import { LoggerService } from '../../services/logger.service';
import { TwoColumnLayoutService } from '../../services/two-column-layout.service';
import {
  NotificationsFilterPanelComponent,
  WotFilterLevel,
} from './notifications-filter-panel/notifications-filter-panel.component';
import { ResolveNostrPipe } from '../../pipes/resolve-nostr.pipe';
import { UtilitiesService } from '../../services/utilities.service';
import { getAngularLocaleCode } from '../../utils/supported-locales';
import { TrustService } from '../../services/trust.service';
import { Subscription } from 'rxjs';
import { UserRelayService } from '../../services/relays/user-relay';

/**
 * Local storage key for notification filter preferences
 */
const NOTIFICATION_FILTERS_KEY = 'nostria-notification-filters';

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-notifications',
  imports: [
    FormsModule,
    MatCardModule,
    MatButtonModule,
    MatIconModule,
    MatDividerModule,
    MatFormFieldModule,
    MatInputModule,
    ScrollingModule,
    RelayPublishStatusComponent,
    MatMenuModule,
    MatTooltipModule,
    RouterModule,
    AgoPipe,
    UserProfileComponent,
    MatSnackBarModule,
    MatProgressSpinnerModule,
    MatProgressBarModule,
    FilterButtonComponent,
    NotificationsFilterPanelComponent,
    ResolveNostrPipe,
  ],
  templateUrl: './notifications.component.html',
  styleUrls: ['./notifications.component.scss'],
})
export class NotificationsComponent implements OnInit, OnDestroy {
  private notificationService = inject(NotificationService);
  private accountRelay = inject(AccountRelayService);
  private router = inject(Router);
  private localStorage = inject(LocalStorageService);
  private contentNotificationService = inject(ContentNotificationService);
  private accountState = inject(AccountStateService);
  private accountLocalState = inject(AccountLocalStateService);
  private clipboard = inject(Clipboard);
  private snackBar = inject(MatSnackBar);
  private dataService = inject(DataService);
  private utilities = inject(UtilitiesService);
  private layout = inject(LayoutService);
  private logger = inject(LoggerService);
  private twoColumnLayout = inject(TwoColumnLayoutService);
  private trustService = inject(TrustService);
  private userRelayService = inject(UserRelayService);
  readonly filterTooltipLabel = $localize`:@@notifications.filter.tooltip:Filter`;
  private readonly closeActionLabel = $localize`:@@common.close:Close`;

  @ViewChild('searchInputElement') searchInputElement?: ElementRef<HTMLInputElement>;
  @ViewChild(CdkVirtualScrollViewport)
  set notificationViewport(viewport: CdkVirtualScrollViewport | undefined) {
    this.viewportScrollSubscription?.unsubscribe();
    this._notificationViewport = viewport;

    if (!viewport) {
      return;
    }

    this.viewportScrollSubscription = viewport.elementScrolled().subscribe(() => {
      this.onViewportScrolled();
    });

    this.scheduleViewportRefresh();
  }
  private _notificationViewport?: CdkVirtualScrollViewport;
  private viewportScrollSubscription?: Subscription;
  private routerNavigationSubscription?: Subscription;
  private viewportRefreshRafId: number | null = null;
  private viewportRefreshTimeouts: number[] = [];
  private readonly PRELOAD_NOTIFICATION_LIMIT = 80;
  private readonly TRUST_PRELOAD_NOTIFICATION_LIMIT = 300;
  private readonly PRELOAD_SCROLL_STEP = 20;
  private preloadStartIndex = signal(0);
  private lastProfilePreloadKey = '';

  notifications = this.notificationService.notifications;

  // Search query for filtering notifications
  searchQuery = signal('');
  // Whether to show the search input
  showSearch = signal(false);
  readonly view = signal<'activity' | 'system' | 'spam'>('activity');
  readonly viewIcons = { activity: 'notifications', system: 'priority', spam: 'report' };
  readonly likelySpamIds = this.notificationService.likelySpamIds;
  // Whether to show only unread notifications
  showUnreadOnly = signal(false);
  // Web of Trust rank filter level
  wotFilterLevel = signal<WotFilterLevel>('off');
  notificationType = NotificationType;

  // Check if any filters are active (not all enabled)
  hasActiveFilters = computed(() => {
    const filters = this.notificationFilters();
    const contentTypes = [
      NotificationType.NEW_FOLLOWER,
      NotificationType.MENTION,
      NotificationType.REPOST,
      NotificationType.REPLY,
      NotificationType.REACTION,
      NotificationType.ZAP,
      NotificationType.WALLET,
    ];
    // Return true if any content filter is disabled or if other filter options are active
    return (
      contentTypes.some((type) => !filters[type]) ||
      this.showUnreadOnly() ||
      this.wotFilterLevel() !== 'off'
    );
  });

  // State for loading older notifications
  isLoadingMore = signal(false);
  oldestTimestamp = signal<number | null>(null);
  hasMoreNotifications = signal(true);
  consecutiveEmptyLoads = signal(0);
  // State for refreshing notifications
  isRefreshing = signal(false);
  isLoadingNotifications = computed(() =>
    this.contentNotificationService.isCheckingNotifications(),
  );
  // Timestamp (Nostr seconds) when the user last cleared all notifications.
  // 0 means notifications have never been cleared (or were reset from here/settings).
  clearedAtTimestamp = signal<number>(0);
  // Human-friendly "ago" text describing how far back notifications are shown after a clear.
  clearedAtAgo = computed(() => {
    const ts = this.clearedAtTimestamp();
    if (!ts) {
      return '';
    }
    return this.formatTimeAgoFromSeconds(ts);
  });
  // Default lookback period in days
  private readonly DEFAULT_LOOKBACK_DAYS = 2;
  // How many more days to load when scrolling
  private readonly LOAD_MORE_DAYS = 7;
  // Require multiple empty windows before declaring true end of history
  private readonly MAX_CONSECUTIVE_EMPTY_WINDOWS = 8;
  // How many days to look back when refreshing
  private readonly REFRESH_LOOKBACK_DAYS = 7;

  // Notification type filter preferences
  notificationFilters = signal<Record<NotificationType, boolean>>({
    [NotificationType.NEW_FOLLOWER]: true,
    [NotificationType.FOLLOWER_SUMMARY]: true,
    [NotificationType.MENTION]: true,
    [NotificationType.REPOST]: true,
    [NotificationType.REPLY]: true,
    [NotificationType.REACTION]: true,
    [NotificationType.ZAP]: true,
    [NotificationType.WALLET]: true,
    // System notifications are not filtered
    [NotificationType.RELAY_PUBLISHING]: true,
    [NotificationType.GENERAL]: true,
    [NotificationType.ERROR]: true,
    [NotificationType.SUCCESS]: true,
    [NotificationType.WARNING]: true,
  });

  // Cache for prefetched profiles - updated when batch loading completes
  private prefetchedProfiles = signal<Map<string, NostrRecord>>(new Map());
  // Cache for prefetched trust ranks (null means no rank found)
  private authorTrustRanks = signal<Map<string, number | null>>(new Map());
  private trustRanksRequestId = 0;

  private readonly defaultNotificationFilters: Record<NotificationType, boolean> = {
    [NotificationType.NEW_FOLLOWER]: true,
    [NotificationType.FOLLOWER_SUMMARY]: true,
    [NotificationType.MENTION]: true,
    [NotificationType.REPOST]: true,
    [NotificationType.REPLY]: true,
    [NotificationType.REACTION]: true,
    [NotificationType.ZAP]: true,
    [NotificationType.WALLET]: true,
    [NotificationType.RELAY_PUBLISHING]: true,
    [NotificationType.GENERAL]: true,
    [NotificationType.ERROR]: true,
    [NotificationType.SUCCESS]: true,
    [NotificationType.WARNING]: true,
  };

  constructor() {
    this.twoColumnLayout.setSplitView();
    // Save notification filters to localStorage whenever they change
    effect(() => {
      const filters = this.notificationFilters();
      this.localStorage.setItem(
        NOTIFICATION_FILTERS_KEY,
        JSON.stringify({
          filters,
          showSystemNotifications: this.view() === 'system',
          showUnreadOnly: this.showUnreadOnly(),
          wotFilterLevel: this.wotFilterLevel(),
        }),
      );
    });

    // Batch preload profiles near the rendered virtual-scroll window.
    // This keeps large notification histories from kicking off huge profile fetches on open.
    effect(() => {
      const notifications = this.notificationsForPreload();

      // Use untracked to avoid circular dependency with prefetchedProfiles
      untracked(() => {
        this.batchPreloadProfiles(notifications);
      });
    });

    effect(() => {
      const level = this.wotFilterLevel();
      const notifications = this.notificationsForTrustPreload();

      if (level === 'off' || !this.trustService.isEnabled()) {
        return;
      }

      const pubkeys = [
        ...new Set(
          notifications
            .filter((n) => this.isContentNotification(n.type))
            .map((n) => (n as ContentNotification).authorPubkey)
            .filter((pubkey): pubkey is string => !!pubkey),
        ),
      ];

      if (pubkeys.length === 0) {
        return;
      }

      untracked(() => {
        this.batchPreloadTrustRanks(pubkeys);
      });
    });

    // When right-panel visibility changes (open/close detail views),
    // force virtual viewport to recalculate and repaint recycled rows.
    effect(() => {
      this.twoColumnLayout.hasRightContent();
      this.view();

      untracked(() => {
        this.scheduleViewportRefresh();
      });
    });

    // Recalculate viewport when filtered content size changes.
    effect(() => {
      void this.contentNotifications().length;

      untracked(() => {
        this.scheduleViewportRefresh();
      });
    });
  }

  private notificationsForPreload = computed(() => {
    const notifications = this.contentNotifications();
    const start = Math.min(this.preloadStartIndex(), Math.max(0, notifications.length - 1));
    return notifications.slice(start, start + this.PRELOAD_NOTIFICATION_LIMIT)
      .flatMap(row => row.follows?.avatars ?? (this.isContentNotificationWithData(row) ? [row] : []));
  });

  private notificationsForTrustPreload = computed(() => {
    if (this.view() === 'spam') return [];
    const spamIds = this.likelySpamIds();
    const filters = this.notificationFilters();
    const mutedAccountsSet = new Set(this.accountState.mutedAccounts());
    const query = this.searchQuery().toLowerCase().trim();
    const unreadOnly = this.showUnreadOnly();
    const end = Math.max(
      this.TRUST_PRELOAD_NOTIFICATION_LIMIT,
      this.preloadStartIndex() + this.PRELOAD_NOTIFICATION_LIMIT,
    );

    return this.notifications()
      .filter((notification) => {
        if (spamIds.has(notification.id)) return false;
        const filterType =
          notification.type === NotificationType.FOLLOWER_SUMMARY
            ? NotificationType.NEW_FOLLOWER
            : notification.type;

        if (!this.isContentNotification(notification.type) || !filters[filterType]) {
          return false;
        }

        if (unreadOnly && notification.read) {
          return false;
        }

        const contentNotification = notification as ContentNotification;
        if (
          contentNotification.type !== NotificationType.FOLLOWER_SUMMARY &&
          contentNotification.type !== NotificationType.WALLET &&
          contentNotification.authorPubkey &&
          mutedAccountsSet.has(contentNotification.authorPubkey)
        ) {
          return false;
        }

        return !query || this.matchesSearchQuery(contentNotification, query);
      })
      .sort((left, right) => right.timestamp - left.timestamp)
      .slice(0, end);
  });

  /**
   * Batch preload profiles for notification authors near the current viewport.
   */
  private async batchPreloadProfiles(notifications: ContentNotification[]): Promise<void> {
    if (notifications.length === 0) {
      return;
    }

    // Extract unique author pubkeys
    const pubkeys = [
      ...new Set(
        notifications
          .map((n) => (n as ContentNotification).authorPubkey)
          .filter((p): p is string => !!p),
      ),
    ];

    if (pubkeys.length === 0) {
      return;
    }

    const preloadKey = pubkeys.join('|');
    if (preloadKey === this.lastProfilePreloadKey) {
      return;
    }
    this.lastProfilePreloadKey = preloadKey;

    // Batch load profiles - this checks cache first, then storage, then relays
    const profiles = await this.dataService.batchLoadProfiles(pubkeys);

    // Update the prefetched profiles signal to trigger UI updates
    this.prefetchedProfiles.update((current) => new Map([...current, ...profiles]));
  }

  private async batchPreloadTrustRanks(pubkeys: string[]): Promise<void> {
    const requestId = ++this.trustRanksRequestId;

    try {
      const metricsMap = await this.trustService.fetchMetricsBatch(pubkeys);

      if (requestId !== this.trustRanksRequestId) {
        return;
      }

      this.authorTrustRanks.update((current) => {
        const next = new Map(current);
        for (const pubkey of pubkeys) {
          const rank = metricsMap.get(pubkey)?.rank;
          next.set(pubkey, typeof rank === 'number' ? rank : null);
        }
        return next;
      });
    } catch (error) {
      this.logger.error('[Notifications] Failed to batch preload trust ranks', error);
    }
  }

  /**
   * Get a cached/prefetched profile for a notification author
   * Used by the template to pass prefetched profiles to child components
   */
  getPrefetchedProfile(notification: Notification): NostrRecord | null {
    const contentNotif = notification as ContentNotification;
    if (!contentNotif.authorPubkey) {
      return null;
    }

    // First check our prefetched profiles map (from batch loading)
    const prefetched = this.prefetchedProfiles().get(contentNotif.authorPubkey);
    if (prefetched) {
      return prefetched;
    }

    // Fall back to DataService cache (might have been loaded elsewhere)
    return this.dataService.getCachedProfile(contentNotif.authorPubkey) ?? null;
  }

  /**
   * Get display name for notification author with a stable fallback.
   * Uses prefetched/cached profile data first, then truncated npub.
   */
  getNotificationAuthorDisplayName(notification: Notification): string {
    const pubkey = this.getAuthorPubkey(notification);
    if (!pubkey) {
      return '';
    }

    const profile =
      this.getPrefetchedProfile(notification) ?? this.dataService.getCachedProfile(pubkey) ?? null;
    const profileData = profile?.data as Record<string, unknown> | undefined;

    const displayName = this.getProfileFieldAsString(profileData?.['display_name']);
    if (displayName) {
      return displayName;
    }

    const name = this.getProfileFieldAsString(profileData?.['name']);
    if (name) {
      return name;
    }

    return this.utilities.getTruncatedNpub(pubkey);
  }

  private getProfileFieldAsString(value: unknown): string {
    if (typeof value === 'string') {
      return value;
    }
    if (Array.isArray(value) && typeof value[0] === 'string') {
      return value[0];
    }
    return '';
  }

  // Helper to check if notification is a system notification (technical)
  private isSystemNotification(type: NotificationType): boolean {
    return [
      NotificationType.RELAY_PUBLISHING,
      NotificationType.GENERAL,
      NotificationType.ERROR,
      NotificationType.SUCCESS,
      NotificationType.WARNING,
    ].includes(type);
  }

  // Helper to check if notification is a content notification (social)
  private isContentNotification(type: NotificationType): boolean {
    return [
      NotificationType.NEW_FOLLOWER,
      NotificationType.FOLLOWER_SUMMARY,
      NotificationType.MENTION,
      NotificationType.REPOST,
      NotificationType.REPLY,
      NotificationType.REACTION,
      NotificationType.ZAP,
      NotificationType.WALLET,
    ].includes(type);
  }

  // Separate system and content notifications, sorted by timestamp (newest first)
  systemNotifications = computed(() => {
    return this.notifications()
      .filter((n) => this.isSystemNotification(n.type))
      .sort((a, b) => b.timestamp - a.timestamp);
  });

  private readonly filteredNotifications = computed(() => {
    const reviewSpam = this.view() === 'spam';
    const spamIds = this.likelySpamIds();
    const filters = this.notificationFilters();
    const mutedAccounts = this.accountState.mutedAccounts();
    const followingList = this.accountState.followingList();
    // Convert to Set for O(1) lookups instead of O(n) array.includes()
    const mutedAccountsSet = new Set(mutedAccounts);
    const followingAccountsSet = new Set(followingList);
    const query = this.searchQuery().toLowerCase().trim();
    const unreadOnly = this.showUnreadOnly();
    const wotLevel = this.wotFilterLevel();
    const trustRanks = this.authorTrustRanks();

    return this.notifications()
      .filter((n) => {
        if (spamIds.has(n.id) !== reviewSpam) return false;
        if (reviewSpam) {
          // Allow review regardless of the inbox's type, unread and trust filters.
          const note = n as ContentNotification;
          return !mutedAccountsSet.has(note.authorPubkey) &&
            (!query || this.matchesSearchQuery(note, query));
        }

        // Filter by notification type
        // FOLLOWER_SUMMARY follows the NEW_FOLLOWER filter toggle
        const filterType =
          n.type === NotificationType.FOLLOWER_SUMMARY ? NotificationType.NEW_FOLLOWER : n.type;
        if (!this.isContentNotification(n.type) || !filters[filterType]) {
          return false;
        }

        // Filter by read status if unread only is enabled
        if (unreadOnly && n.read) {
          return false;
        }

        // CRITICAL: Filter out notifications from muted/blocked accounts
        // Skip muted-account filtering for follower summary (it aggregates many users)
        // Skip muted-account filtering for wallet notifications (user configured wallets are trusted)
        const contentNotif = n as ContentNotification;
        if (
          contentNotif.type !== NotificationType.FOLLOWER_SUMMARY &&
          contentNotif.type !== NotificationType.WALLET &&
          contentNotif.authorPubkey &&
          mutedAccountsSet.has(contentNotif.authorPubkey)
        ) {
          return false;
        }

        // Skip WoT filtering for follower summary (authorPubkey is just the first follower)
        // Skip WoT filtering for wallet notifications (user configured wallets are trusted)
        if (
          contentNotif.type !== NotificationType.FOLLOWER_SUMMARY &&
          contentNotif.type !== NotificationType.WALLET &&
          contentNotif.authorPubkey &&
          !this.passesWotRankFilter(
            trustRanks.get(contentNotif.authorPubkey),
            wotLevel,
            followingAccountsSet.has(contentNotif.authorPubkey),
          )
        ) {
          return false;
        }

        // Apply search filter if query exists
        if (query) {
          if (!this.matchesSearchQuery(contentNotif, query)) {
            return false;
          }
        }

        return true;
      })
      .sort((a, b) => b.timestamp - a.timestamp);
  });

  readonly contentNotifications = computed(() => groupFollowNotifications(this.filteredNotifications()));

  getFollowTitle(row: ActivityRow): string {
    const name = this.getNotificationAuthorDisplayName(row);
    const count = row.follows?.count ?? 1;
    if (count === 1) return $localize`:@@notifications.follow.single:${name}:name: followed you`;
    if (count === 2) return $localize`:@@notifications.follow.pair:${name}:name: and one other followed you`;
    return $localize`:@@notifications.follow.group:${name}:name: and ${count - 1}:count: others followed you`;
  }

  private passesWotRankFilter(
    rank: number | null | undefined,
    level: WotFilterLevel,
    isFollowingAuthor = false,
  ): boolean {
    if (level === 'off') {
      return true;
    }

    if ((rank === null || rank === undefined || Number.isNaN(rank)) && isFollowingAuthor) {
      return true;
    }

    if (level === 'low') {
      // Low should filter out rank 0 and 1, and also hide missing ranks.
      return typeof rank === 'number' && !Number.isNaN(rank) && rank > 1;
    }

    if (typeof rank !== 'number' || Number.isNaN(rank)) {
      return false;
    }

    if (level === 'medium') {
      return rank >= 20;
    }

    return rank >= 80;
  }

  // Count unread content notifications
  newNotificationCount = computed(() => {
    if (this.view() === 'spam') return 0;
    const contentNotifs = this.filteredNotifications();
    const clearedAt = this.clearedAtTimestamp();
    const unread = contentNotifs.filter(n => !n.read && this.isNewerThanReadWatermark(n, clearedAt));
    return countActivityRows(unread);
  });

  async ngOnInit(): Promise<void> {
    // Load saved notification filters from localStorage
    this.loadNotificationFilters();

    // Load the timestamp the user last cleared notifications so the empty state
    // can communicate how far back notifications are being shown.
    const pubkey = this.accountState.pubkey();
    if (pubkey) {
      this.clearedAtTimestamp.set(this.accountLocalState.getNotificationClearedAt(pubkey));
    }

    this.contentNotificationService.reconcileRecentNotifications().catch((error) => {
      this.logger.error('[Notifications] Failed to reconcile recent notifications', error);
    });

    // Handle auxiliary outlet navigation changes while this list component stays mounted.
    this.routerNavigationSubscription = this.router.events.subscribe((event) => {
      if (event instanceof NavigationEnd) {
        this.scheduleViewportRefresh();
      }
    });
  }

  ngOnDestroy(): void {
    this.viewportScrollSubscription?.unsubscribe();
    this.routerNavigationSubscription?.unsubscribe();

    if (this.viewportRefreshRafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this.viewportRefreshRafId);
      this.viewportRefreshRafId = null;
    }

    if (typeof window !== 'undefined') {
      this.viewportRefreshTimeouts.forEach((timeoutId) => window.clearTimeout(timeoutId));
      this.viewportRefreshTimeouts = [];
    }
  }

  private scheduleViewportRefresh(): void {
    if (typeof window === 'undefined') {
      return;
    }

    if (this.viewportRefreshRafId !== null) {
      window.cancelAnimationFrame(this.viewportRefreshRafId);
    }

    this.viewportRefreshTimeouts.forEach((timeoutId) => window.clearTimeout(timeoutId));
    this.viewportRefreshTimeouts = [];

    this.viewportRefreshRafId = window.requestAnimationFrame(() => {
      this.viewportRefreshRafId = null;
      this._notificationViewport?.checkViewportSize();
    });

    this.viewportRefreshTimeouts.push(
      window.setTimeout(() => {
        this._notificationViewport?.checkViewportSize();
      }, 120),
    );

    this.viewportRefreshTimeouts.push(
      window.setTimeout(() => {
        this._notificationViewport?.checkViewportSize();
      }, 460),
    );
  }

  /**
   * Load notification filter preferences from localStorage
   */
  private loadNotificationFilters(): void {
    try {
      const savedFilters = this.localStorage.getItem(NOTIFICATION_FILTERS_KEY);
      if (savedFilters) {
        const parsed = JSON.parse(savedFilters) as unknown;

        if (this.isPersistedFilterState(parsed)) {
          this.notificationFilters.set({
            ...this.defaultNotificationFilters,
            ...parsed.filters,
          });
          this.view.set(parsed.showSystemNotifications ? 'system' : 'activity');
          this.showUnreadOnly.set(parsed.showUnreadOnly ?? false);
          this.wotFilterLevel.set(
            this.isWotFilterLevel(parsed.wotFilterLevel) ? parsed.wotFilterLevel : 'off',
          );
          return;
        }

        // Backward compatibility: older schema stored only filter map
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.notificationFilters.set({
            ...this.defaultNotificationFilters,
            ...(parsed as Record<NotificationType, boolean>),
          });
        }
      }
    } catch (error) {
      this.logger.error('Failed to load notification filters from localStorage', error);
    }
  }

  private isPersistedFilterState(value: unknown): value is {
    filters: Record<NotificationType, boolean>;
    showSystemNotifications?: boolean;
    showUnreadOnly?: boolean;
    wotFilterLevel?: WotFilterLevel;
  } {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }

    return 'filters' in value && typeof (value as { filters?: unknown }).filters === 'object';
  }

  private isWotFilterLevel(value: unknown): value is WotFilterLevel {
    return value === 'off' || value === 'low' || value === 'medium' || value === 'high';
  }

  /**
   * Check if a notification matches the search query
   * Searches in: author name, display name, message content, notification title
   */
  private matchesSearchQuery(notification: ContentNotification, query: string): boolean {
    // Check message content
    if (notification.message?.toLowerCase().includes(query)) {
      return true;
    }

    // Check notification title
    if (notification.title?.toLowerCase().includes(query)) {
      return true;
    }

    // Check zap content from metadata
    if (notification.metadata?.content?.toLowerCase().includes(query)) {
      return true;
    }

    // Check author profile name (synchronously from cache)
    if (notification.authorPubkey) {
      const cachedProfile = this.dataService.getCachedProfile(notification.authorPubkey);
      if (cachedProfile?.data) {
        const profileData = cachedProfile.data as {
          name?: string;
          display_name?: string;
          nip05?: string;
        };
        if (profileData.name?.toLowerCase().includes(query)) {
          return true;
        }
        if (profileData.display_name?.toLowerCase().includes(query)) {
          return true;
        }
        const nip05Value = profileData.nip05;
        const nip05 = Array.isArray(nip05Value) ? nip05Value[0] : nip05Value;
        if (nip05?.toLowerCase().includes(query)) {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Toggle the search input visibility
   */
  toggleSearch(): void {
    const isCurrentlyShown = this.showSearch();
    this.showSearch.set(!isCurrentlyShown);
    // Clear search query when hiding
    if (isCurrentlyShown) {
      this.searchQuery.set('');
    }
  }

  /**
   * Clear the search query
   */
  clearSearch(): void {
    this.searchQuery.set('');
  }

  async onRetryPublish(notificationId: string): Promise<void> {
    await this.notificationService.retryFailedRelays(notificationId, (event, relayUrl) =>
      this.accountRelay.publishToRelay(event, relayUrl),
    );
  }

  async onRepublish(notificationId: string): Promise<void> {
    const notification = this.notifications().find((n) => n.id === notificationId);

    if (!notification || notification.type !== NotificationType.RELAY_PUBLISHING) {
      this.logger.error('Cannot republish: notification not found or wrong type');
      return;
    }

    const relayNotification = notification as RelayPublishingNotification;
    const allRelayUrls = relayNotification.relayPromises?.map((rp) => rp.relayUrl) || [];

    if (allRelayUrls.length === 0) {
      this.logger.error('Cannot republish: no relay URLs found');
      return;
    }

    // Reset all relay statuses to pending
    for (const relayUrl of allRelayUrls) {
      await this.notificationService.updateRelayPromiseStatus(notificationId, relayUrl, 'pending');
    }

    // Republish to all relays
    for (const relayUrl of allRelayUrls) {
      try {
        const publishResult = await this.accountRelay.publishToRelay(
          relayNotification.event,
          relayUrl,
        );
        if (Array.isArray(publishResult)) {
          await publishResult[0];
        } else {
          await publishResult;
        }
        await this.notificationService.updateRelayPromiseStatus(
          notificationId,
          relayUrl,
          'success',
        );
      } catch (error) {
        await this.notificationService.updateRelayPromiseStatus(
          notificationId,
          relayUrl,
          'failed',
          error,
        );
      }
    }
  }

  /**
   * Refresh recent notifications by re-fetching from relays
   * This helps catch any notifications that may have been missed due to relay issues
   */
  async refreshNotifications(): Promise<void> {
    if (this.isRefreshing()) {
      return;
    }

    this.isRefreshing.set(true);

    // Pause periodic polling so it doesn't race with the manual refresh
    this.contentNotificationService.stopPolling();

    try {
      await this.contentNotificationService.refreshRecentNotifications(this.REFRESH_LOOKBACK_DAYS);
      this.snackBar.open(
        $localize`:@@notifications.refresh.success:Notifications refreshed`,
        this.closeActionLabel,
        {
          duration: 2000,
          horizontalPosition: 'center',
          verticalPosition: 'bottom',
        },
      );
    } catch (error) {
      this.logger.error('Failed to refresh notifications:', error);
      this.snackBar.open(
        $localize`:@@notifications.refresh.error:Failed to refresh notifications`,
        this.closeActionLabel,
        {
          duration: 3000,
          horizontalPosition: 'center',
          verticalPosition: 'bottom',
        },
      );
    } finally {
      this.isRefreshing.set(false);
      // Resume periodic polling now that the manual refresh is done
      this.contentNotificationService.startPolling();
    }
  }

  clearNotifications(): void {
    this.notificationService.clearNotifications();

    // Set the check cursor and clear floor to now so a subsequent refresh only
    // surfaces notifications that arrive after this clear. To see older
    // notifications again the user must reset notifications from here or settings.
    this.contentNotificationService.markNotificationsCleared();

    const pubkey = this.accountState.pubkey();
    if (pubkey) {
      this.clearedAtTimestamp.set(this.accountLocalState.getNotificationClearedAt(pubkey));
    }
  }

  /**
   * Reset the notification cursor and clear floor so notification history
   * (older events) is loaded again, then refresh from relays.
   */
  async resetNotifications(): Promise<void> {
    this.contentNotificationService.resetLastCheckTimestamp();
    this.clearedAtTimestamp.set(0);
    await this.refreshNotifications();
  }

  removeNotification(row: string | ActivityRow): void {
    if (typeof row !== 'string' && row.follows) {
      void this.notificationService.updateFollowGroup(row.follows.events, 'remove');
      return;
    }
    this.notificationService.removeNotification(typeof row === 'string' ? row : row.id);
  }

  markAsNotSpam(id: string): void {
    this.notificationService.markAsNotSpam(id);
  }

  markAsRead(row: string | ActivityRow): void {
    const notification = typeof row === 'string' ? this.notifications().find(n => n.id === row) : row;
    if (
      notification &&
      !notification.read &&
      this.view() !== 'spam' &&
      this.isContentNotification(notification.type) &&
      this.clearedAtTimestamp() <= 0
    ) {
      this.contentNotificationService.markNotificationsReadWatermark();

      const pubkey = this.accountState.pubkey();
      if (pubkey) {
        this.clearedAtTimestamp.set(this.accountLocalState.getNotificationClearedAt(pubkey));
      }
    }

    if (typeof row !== 'string' && row.follows) {
      if (!row.read) void this.notificationService.updateFollowGroup(row.follows.events, 'read');
      return;
    }
    this.notificationService.markAsRead(typeof row === 'string' ? row : row.id);
  }

  markAllAsRead(): void {
    for (const notification of this.notifications()) {
      if (!notification.read) {
        this.markAsRead(notification);
      }
    }

    // Treat this as a read watermark so older notifications discovered later
    // remain historical instead of becoming unread again.
    this.contentNotificationService.markNotificationsCleared();

    const pubkey = this.accountState.pubkey();
    if (pubkey) {
      this.clearedAtTimestamp.set(this.accountLocalState.getNotificationClearedAt(pubkey));
    }
  }

  isRelayPublishingNotification(
    notification: Notification,
  ): notification is RelayPublishingNotification {
    return notification.type === NotificationType.RELAY_PUBLISHING;
  }

  private isNewerThanReadWatermark(notification: Notification, clearedAt: number): boolean {
    return clearedAt <= 0 || Math.floor(notification.timestamp / 1000) > clearedAt;
  }

  formatTimestamp(timestamp: number): string {
    const now = Date.now();
    const diff = now - timestamp;

    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);

    if (minutes < 1) {
      return $localize`:@@notifications.time.just-now.capitalized:Just now`;
    } else if (minutes < 60) {
      return `${minutes}m`;
    } else if (hours < 24) {
      return `${hours}h`;
    } else if (days < 7) {
      return `${days}d`;
    } else {
      const date = new Date(timestamp);
      return date.toLocaleDateString(getAngularLocaleCode($localize.locale), {
        month: 'numeric',
        day: 'numeric',
        year: '2-digit',
        hour: 'numeric',
        minute: '2-digit',
      });
    }
  }

  /**
   * Format a Nostr timestamp (seconds) as a friendly relative "ago" string.
   */
  formatTimeAgoFromSeconds(timestampSeconds: number): string {
    const now = Math.floor(Date.now() / 1000);
    const diff = Math.max(0, now - timestampSeconds);

    const minutes = Math.floor(diff / 60);
    const hours = Math.floor(diff / 3600);
    const days = Math.floor(diff / 86400);

    if (diff < 60) {
      return $localize`:@@notifications.time.just-now:just now`;
    } else if (minutes < 60) {
      return minutes === 1
        ? $localize`:@@notifications.time.minute-ago:1 minute ago`
        : $localize`:@@notifications.time.minutes-ago:${minutes}:count: minutes ago`;
    } else if (hours < 24) {
      return hours === 1
        ? $localize`:@@notifications.time.hour-ago:1 hour ago`
        : $localize`:@@notifications.time.hours-ago:${hours}:count: hours ago`;
    } else {
      return days === 1
        ? $localize`:@@notifications.time.day-ago:1 day ago`
        : $localize`:@@notifications.time.days-ago:${days}:count: days ago`;
    }
  }

  /**
   * Navigate to the author's profile page
   */
  viewAuthorProfile(notification: ActivityRow): void {
    const contentNotif = notification as ContentNotification;
    if (contentNotif.authorPubkey) {
      // Mark notification as read
      this.markAsRead(notification);
      this.layout.openProfile(contentNotif.authorPubkey);
    }
  }

  /**
   * Navigate to the event details page
   */
  async viewEvent(notification: ActivityRow): Promise<void> {
    const contentNotif = notification as ContentNotification;

    // Mark notification as read
    this.markAsRead(notification);

    // For new follower notifications, navigate to the follower's profile
    if (contentNotif.type === NotificationType.NEW_FOLLOWER && contentNotif.authorPubkey
      && (notification.follows?.count ?? 1) === 1) {
      this.layout.openProfile(contentNotif.authorPubkey);
      return;
    }

    // For follower summary notifications, navigate to current user's followers page
    if (contentNotif.type === NotificationType.FOLLOWER_SUMMARY || notification.follows) {
      const currentPubkey = this.accountState.pubkey();
      if (currentPubkey) {
        this.layout.openFollowersPage(currentPubkey);
      }
      return;
    }

    // For zap notifications, open the zap detail page
    if (contentNotif.type === NotificationType.ZAP && contentNotif.metadata?.zapReceiptId) {
      this.layout.openZapDetail(contentNotif.metadata.zapReceiptId);
      return;
    }

    // For wallet notifications without an event, navigate to the sender's profile
    if (
      contentNotif.type === NotificationType.WALLET &&
      !contentNotif.eventId &&
      contentNotif.authorPubkey
    ) {
      this.layout.openProfile(contentNotif.authorPubkey);
      return;
    }

    // Handle navigation based on notification type
    if (contentNotif.eventId) {
      // Determine the correct author for the nevent encoding
      // - For reactions: eventId is the event being reacted to (your note), author is YOU
      // - For replies/mentions/reposts: eventId is the triggering event, author is the person who triggered it
      let eventAuthor: string | undefined;

      if (contentNotif.type === NotificationType.REACTION) {
        // For reactions, the eventId refers to YOUR note that was reacted to
        // So the author should be the current user
        eventAuthor = this.accountState.pubkey() ?? undefined;
      } else {
        // For replies, mentions, reposts - the eventId is the event created by the other person
        eventAuthor = contentNotif.authorPubkey;
      }

      const relayHints = await this.getRelayHintsForNotification(contentNotif, eventAuthor);

      const neventId = nip19.neventEncode({
        id: contentNotif.eventId,
        author: eventAuthor,
        kind: contentNotif.kind,
        relays: relayHints,
      });

      // Open event in right panel
      if (contentNotif.kind === 30023) {
        this.layout.openArticle(neventId);
      } else {
        this.layout.openGenericEvent(neventId);
      }
      return;
    }

    // For profile zaps without zapReceiptId (legacy), navigate to recipient's profile
    if (contentNotif.type === NotificationType.ZAP && contentNotif.metadata?.recipientPubkey) {
      this.layout.openProfile(contentNotif.metadata.recipientPubkey);
    }
  }

  private async getRelayHintsForNotification(
    notification: ContentNotification,
    eventAuthor: string | undefined,
  ): Promise<string[] | undefined> {
    const metadataRelayHints = notification.metadata?.relayHints;

    if (Array.isArray(metadataRelayHints) && metadataRelayHints.length > 0) {
      const relayHints = this.utilities.getShareRelayHints(metadataRelayHints);
      return relayHints.length > 0 ? relayHints : undefined;
    }

    if (!eventAuthor) {
      return undefined;
    }

    try {
      await this.userRelayService.ensureRelaysForPubkey(eventAuthor);
      const relays = this.utilities.getShareRelayHints(
        this.userRelayService.getRelaysForPubkey(eventAuthor),
      );
      return relays.length > 0 ? relays : undefined;
    } catch (error) {
      this.logger.debug(
        '[Notifications] Failed to resolve relay hints for event navigation',
        error,
      );
      return undefined;
    }
  }

  getRelayHintLabel(notification: Notification): string | undefined {
    if (!this.isContentNotificationWithData(notification)) {
      return undefined;
    }

    const relayHint = (notification as ContentNotification).metadata?.relayHints?.[0];
    if (!relayHint) {
      return undefined;
    }

    try {
      return new URL(relayHint).hostname;
    } catch {
      return relayHint;
    }
  }

  /**
   * Check if notification is a content notification with author/event info
   */
  isContentNotificationWithData(notification: Notification): notification is ContentNotification {
    return this.isContentNotification(notification.type);
  }

  /**
   * Get the author pubkey from a content notification
   */
  getAuthorPubkey(notification: Notification): string | undefined {
    if (this.isContentNotificationWithData(notification)) {
      return (notification as ContentNotification).authorPubkey;
    }
    return undefined;
  }

  /**
   * Get the author npub from a content notification for linking
   */
  getAuthorNpub(notification: Notification): string | undefined {
    const pubkey = this.getAuthorPubkey(notification);
    if (pubkey) {
      return nip19.npubEncode(pubkey);
    }
    return undefined;
  }

  /**
   * Get the event ID from a content notification
   * For profile zaps and new followers without an event, returns a placeholder to indicate it's clickable
   */
  getEventId(notification: Notification): string | undefined {
    if (this.isContentNotificationWithData(notification)) {
      const contentNotif = notification as ContentNotification;

      // If there's an eventId, return it
      if (contentNotif.eventId) {
        return contentNotif.eventId;
      }

      // For profile zaps without an eventId, return a placeholder to indicate it's clickable
      if (contentNotif.type === NotificationType.ZAP && contentNotif.metadata?.recipientPubkey) {
        return 'profile-zap'; // Placeholder to indicate clickable
      }

      // For new follower notifications, always clickable (navigate to follower's profile)
      if (contentNotif.type === NotificationType.NEW_FOLLOWER && contentNotif.authorPubkey) {
        return 'new-follower'; // Placeholder to indicate clickable
      }

      // For wallet notifications without an eventId, still clickable (navigate to sender's profile)
      if (contentNotif.type === NotificationType.WALLET && contentNotif.authorPubkey) {
        return 'wallet-sender'; // Placeholder to indicate clickable
      }

      // For follower summary, always clickable (navigate to followers page)
      if (contentNotif.type === NotificationType.FOLLOWER_SUMMARY) {
        return 'follower-summary'; // Placeholder to indicate clickable
      }
    }
    return undefined;
  }

  /**
   * TrackBy function for virtual scrolling performance
   * Returns unique notification ID for Angular change detection
   */
  trackByNotificationId(_index: number, notification: Notification): string {
    return notification.id;
  }

  /**
   * Toggle a notification type filter
   */
  toggleNotificationFilter(type: NotificationType): void {
    const currentFilters = this.notificationFilters();
    this.notificationFilters.set({
      ...currentFilters,
      [type]: !currentFilters[type],
    });
  }

  /**
   * Get user-friendly label for notification type
   */
  getNotificationTypeLabel(type: NotificationType): string {
    const labels: Record<NotificationType, string> = {
      [NotificationType.NEW_FOLLOWER]: $localize`:@@notifications.filter.followers:Followers`,
      [NotificationType.FOLLOWER_SUMMARY]: $localize`:@@notifications.filter.followers:Followers`,
      [NotificationType.MENTION]: $localize`:@@notifications.filter.mentions:Mentions`,
      [NotificationType.REPOST]: $localize`:@@notifications.filter.reposts:Reposts`,
      [NotificationType.REPLY]: $localize`:@@notifications.filter.replies:Replies`,
      [NotificationType.REACTION]: $localize`:@@notifications.filter.reactions:Reactions`,
      [NotificationType.ZAP]: $localize`:@@notifications.filter.zaps:Zaps`,
      [NotificationType.WALLET]: $localize`:@@notifications.filter.wallet:Wallet`,
      [NotificationType.RELAY_PUBLISHING]: $localize`:@@notifications.type.relay-publishing:Relay Publishing`,
      [NotificationType.GENERAL]: $localize`:@@notifications.type.general:General`,
      [NotificationType.ERROR]: $localize`:@@notifications.type.errors:Errors`,
      [NotificationType.SUCCESS]: $localize`:@@notifications.type.success:Success`,
      [NotificationType.WARNING]: $localize`:@@notifications.type.warnings:Warnings`,
    };
    return labels[type] || type;
  }

  /**
   * Get icon for notification type
   */
  getNotificationTypeIcon(type: NotificationType): string {
    const icons: Record<NotificationType, string> = {
      [NotificationType.NEW_FOLLOWER]: 'person_add',
      [NotificationType.FOLLOWER_SUMMARY]: 'group',
      [NotificationType.MENTION]: 'alternate_email',
      [NotificationType.REPOST]: 'repeat',
      [NotificationType.REPLY]: 'reply',
      [NotificationType.REACTION]: 'favorite',
      [NotificationType.ZAP]: 'bolt',
      [NotificationType.WALLET]: 'account_balance_wallet',
      [NotificationType.RELAY_PUBLISHING]: 'sync',
      [NotificationType.GENERAL]: 'info',
      [NotificationType.ERROR]: 'error',
      [NotificationType.SUCCESS]: 'check_circle',
      [NotificationType.WARNING]: 'warning',
    };
    return icons[type] || 'notifications';
  }

  /**
   * Get content notification types that can be filtered
   */
  getFilterableNotificationTypes(): NotificationType[] {
    return [
      NotificationType.NEW_FOLLOWER,
      NotificationType.MENTION,
      NotificationType.REPOST,
      NotificationType.REPLY,
      NotificationType.REACTION,
      NotificationType.ZAP,
      NotificationType.WALLET,
    ];
  }

  /**
   * Format notification title for display after username
   * - Lowercase first character since it follows the username in a sentence
   * - Replace '+' reaction with heart emoji
   * - For custom emojis, remove only the shortcode while preserving context text
   */
  getFormattedNotificationTitle(notification: Notification): string {
    let title = this.getLocalizedNotificationTitle(notification);
    if (!title) return '';

    // For custom reaction emojis, remove only the emoji token from title text.
    // The emoji image itself is rendered separately in the template.
    if (this.isContentNotificationWithData(notification)) {
      const contentNotif = notification as ContentNotification;
      if (
        contentNotif.type === NotificationType.REACTION &&
        contentNotif.metadata?.customEmojiUrl
      ) {
        const reactionContent = contentNotif.metadata.reactionContent;

        if (reactionContent) {
          title = title.replace(new RegExp(`\\s*${this.escapeRegExp(reactionContent)}\\s*`), ' ');
        } else {
          title = title.replace(/\s*:[^:\s]+:\s*/, ' ');
        }

        title = title.replace(/\s{2,}/g, ' ').trim();
      }
    }

    // Lowercase the first character since it comes after the username
    if (title.length > 0) {
      title = title.charAt(0).toLowerCase() + title.slice(1);
    }
    return title;
  }

  /**
   * Split formatted title into prefix/suffix for inline custom emoji rendering.
   * For reaction titles this keeps emoji positioned naturally in the sentence,
   * e.g. "reacted [emoji] to your note".
   */
  getCustomEmojiTitleSegments(
    notification: Notification,
  ): { prefix: string; suffix: string } | null {
    if (!this.getCustomEmojiUrl(notification)) {
      return null;
    }

    const title = this.getFormattedNotificationTitle(notification);
    const toToken = ' to ';
    const splitIndex = title.indexOf(toToken);

    if (splitIndex === -1) {
      return { prefix: title, suffix: '' };
    }

    return {
      prefix: title.slice(0, splitIndex),
      suffix: title.slice(splitIndex),
    };
  }

  private escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /**
   * Get custom emoji URL from a reaction notification (NIP-30)
   * Returns the image URL if the notification has a custom emoji, undefined otherwise
   */
  getCustomEmojiUrl(notification: Notification): string | undefined {
    if (this.isContentNotificationWithData(notification)) {
      const contentNotif = notification as ContentNotification;
      if (contentNotif.type === NotificationType.REACTION) {
        return contentNotif.metadata?.customEmojiUrl;
      }
    }
    return undefined;
  }

  /**
   * Get the alt text for a custom emoji (the shortcode)
   * Returns the shortcode from the reaction content, e.g., ":custom_emoji:" becomes "custom_emoji"
   */
  getCustomEmojiAlt(notification: Notification): string {
    if (this.isContentNotificationWithData(notification)) {
      const contentNotif = notification as ContentNotification;
      const reactionContent = contentNotif.metadata?.reactionContent;
      if (reactionContent && reactionContent.startsWith(':') && reactionContent.endsWith(':')) {
        return reactionContent.slice(1, -1); // Remove colons
      }
    }
    return $localize`:@@notifications.custom-emoji:custom emoji`;
  }

  getDisplayNotificationMessage(notification: Notification): string | undefined {
    const message = notification.message;
    if (!message || !this.isContentNotificationWithData(notification)) {
      return message;
    }

    const contentNotif = notification as ContentNotification;
    switch (contentNotif.type) {
      case NotificationType.NEW_FOLLOWER:
        return message === 'Someone started following you'
          ? $localize`:@@notifications.message.new-follower:Someone started following you`
          : message;
      case NotificationType.FOLLOWER_SUMMARY: {
        const followerCount = contentNotif.metadata?.followerCount;
        if (typeof followerCount === 'number' && followerCount > 0) {
          return followerCount === 1
            ? $localize`:@@notifications.summary.single-follower:1 person is following you`
            : $localize`:@@notifications.summary.multiple-followers:${followerCount}:count: people are following you`;
        }
        return message;
      }
      case NotificationType.REPOST:
        return message === 'Reposted your note'
          ? $localize`:@@notifications.type.reposted-your-note:Reposted your note`
          : message === 'Reposted a note mentioning you'
            ? $localize`:@@notifications.type.reposted-mentioned-note:Reposted a note mentioning you`
            : message;
      case NotificationType.REPLY:
        return message === 'Replied to your note'
          ? $localize`:@@notifications.type.replied-your-note:Replied to your note`
          : message === 'Replied to a note mentioning you'
            ? $localize`:@@notifications.type.replied-mentioned-note:Replied to a note mentioning you`
            : message;
      case NotificationType.REACTION:
        return message === 'Reacted to your note'
          ? $localize`:@@notifications.message.reaction.your-note:Reacted to your note`
          : message === 'Reacted to a note mentioning you'
            ? $localize`:@@notifications.message.reaction.mentioned-note:Reacted to a note mentioning you`
            : message;
      default:
        return message;
    }
  }

  /**
   * Get the zap content/message from a notification's metadata (only for zaps)
   * Returns undefined for non-zap notifications to avoid showing duplicate content
   */
  getZapContent(notification: Notification): string | undefined {
    if (this.isContentNotificationWithData(notification)) {
      const contentNotif = notification as ContentNotification;
      // Only show metadata content for ZAP notifications
      // For other notification types, the message field already contains the content
      if (contentNotif.type === NotificationType.ZAP) {
        const content = contentNotif.metadata?.content;
        if (content) {
          // Truncate long zap messages to 200 characters
          return content.length > 200 ? content.substring(0, 200) + '...' : content;
        }
      }
    }
    return undefined;
  }

  /**
   * Copy notification event data to clipboard for debugging
   */
  copyNotificationData(notification: ActivityRow): void {
    const data = JSON.stringify(notification.follows?.events ?? notification, null, 2);
    this.clipboard.copy(data);
    this.snackBar.open(
      $localize`:@@notifications.copy-event-data.success:Notification data copied to clipboard`,
      this.closeActionLabel,
      {
        duration: 2000,
        horizontalPosition: 'center',
        verticalPosition: 'bottom',
      },
    );
  }

  /**
   * Handle virtual scroll viewport reaching end - load more notifications
   */
  onScrolledIndexChange(index: number): void {
    const preloadStartIndex =
      Math.floor(Math.max(0, index) / this.PRELOAD_SCROLL_STEP) * this.PRELOAD_SCROLL_STEP;
    if (preloadStartIndex !== this.preloadStartIndex()) {
      this.preloadStartIndex.set(preloadStartIndex);
    }

    this.onViewportScrolled();

    const notifications = this.contentNotifications();
    // Load more when user scrolls near the end (within last 5 items)
    if (notifications.length > 0 && index >= notifications.length - 5) {
      this.loadMoreNotifications();
    }
  }

  /**
   * Handle viewport scroll events for reliable infinite loading.
   * Uses pixel distance from bottom as a fallback when index change doesn't fire.
   */
  onViewportScrolled(): void {
    if (!this._notificationViewport) {
      return;
    }

    const distanceToBottom = this._notificationViewport.measureScrollOffset('bottom');
    const nearBottomThresholdPx = 500;

    if (distanceToBottom <= nearBottomThresholdPx) {
      this.loadMoreNotifications();
    }
  }

  /**
   * Load older notifications by extending the lookback period
   */
  async loadMoreNotifications(): Promise<void> {
    if (this.view() === 'spam' || this.isLoadingMore() || !this.hasMoreNotifications()) {
      return;
    }

    this.isLoadingMore.set(true);

    try {
      // Get the paging window end (cursor). If unset, start from current oldest notification.
      const notifications = this.filteredNotifications();
      const currentOldest =
        notifications.length > 0 ? Math.min(...notifications.map((n) => n.timestamp)) : Date.now();

      const windowEnd =
        this.oldestTimestamp() !== null
          ? Math.floor(this.oldestTimestamp()! / 1000)
          : Math.floor(currentOldest / 1000);
      const windowStart = windowEnd - this.LOAD_MORE_DAYS * 24 * 60 * 60;

      // Track how many notifications we had before
      const countBefore = notifications.length;

      // Fetch notifications for the next older week window
      await this.contentNotificationService.checkForOlderNotifications(windowStart, windowEnd);

      // Check if we got any new notifications
      const countAfter = this.filteredNotifications().length;
      if (countAfter === countBefore) {
        // No new notifications in this window; continue paging until several consecutive empty windows
        const emptyWindows = this.consecutiveEmptyLoads() + 1;
        this.consecutiveEmptyLoads.set(emptyWindows);

        if (emptyWindows >= this.MAX_CONSECUTIVE_EMPTY_WINDOWS) {
          this.hasMoreNotifications.set(false);
        }
      } else {
        this.consecutiveEmptyLoads.set(0);
      }

      // Move cursor to older time regardless of whether this window contained notifications
      this.oldestTimestamp.set(windowStart * 1000);
    } catch (error) {
      this.logger.error('Failed to load more notifications:', error);
    } finally {
      this.isLoadingMore.set(false);
    }
  }

  /**
   * Handle filter changes from the filter panel
   */
  onFiltersChanged(changes: Partial<Record<NotificationType, boolean>>): void {
    this.notificationFilters.update((current) => ({ ...current, ...changes }));
  }

  /**
   * Handle unread only toggle from the filter panel
   */
  onUnreadOnlyChanged(show: boolean): void {
    this.showUnreadOnly.set(show);
  }

  /**
   * Handle Web of Trust filter level from the filter panel
   */
  onWotFilterLevelChanged(level: WotFilterLevel): void {
    this.wotFilterLevel.set(level);
  }

  private getLocalizedNotificationTitle(notification: Notification): string {
    if (!notification.title) {
      return '';
    }

    if (!this.isContentNotificationWithData(notification)) {
      return notification.title;
    }

    const contentNotif = notification as ContentNotification;
    switch (contentNotif.type) {
      case NotificationType.NEW_FOLLOWER:
        return $localize`:@@notifications.type.new-follower:New follower`;
      case NotificationType.FOLLOWER_SUMMARY:
        return $localize`:@@notifications.type.followers:Followers`;
      case NotificationType.MENTION:
        return $localize`:@@notifications.type.mentioned-you:Mentioned you`;
      case NotificationType.REPOST:
        return this.isMentionedTargetNotification(contentNotif)
          ? $localize`:@@notifications.type.reposted-mentioned-note:Reposted a note mentioning you`
          : $localize`:@@notifications.type.reposted-your-note:Reposted your note`;
      case NotificationType.REPLY:
        return this.isMentionedTargetNotification(contentNotif)
          ? $localize`:@@notifications.type.replied-mentioned-note:Replied to a note mentioning you`
          : $localize`:@@notifications.type.replied-your-note:Replied to your note`;
      case NotificationType.REACTION: {
        const reactionContent = this.getReactionContent(contentNotif);
        return this.isMentionedTargetNotification(contentNotif)
          ? $localize`:@@notifications.type.reaction.mentioned-note:Reacted ${reactionContent}:reaction: to a note mentioning you`
          : $localize`:@@notifications.type.reaction.your-note:Reacted ${reactionContent}:reaction: to your note`;
      }
      case NotificationType.ZAP:
        return $localize`:@@notifications.type.zapped-you:Zapped you`;
      default:
        return notification.title;
    }
  }

  private isMentionedTargetNotification(notification: ContentNotification): boolean {
    if (notification.metadata?.relatedToMentionedNote !== undefined) {
      return notification.metadata.relatedToMentionedNote;
    }

    return notification.title?.toLowerCase().includes('mentioning you') ?? false;
  }

  private getReactionContent(notification: ContentNotification): string {
    const metadataReaction = notification.metadata?.reactionContent;
    if (metadataReaction) {
      return metadataReaction === '+' ? '❤️' : metadataReaction;
    }

    const titleMatch = notification.title?.match(/^Reacted\s+(.+?)\s+to\s+/i);
    if (titleMatch?.[1]) {
      return titleMatch[1] === '+' ? '❤️' : titleMatch[1];
    }

    return '❤️';
  }
}
