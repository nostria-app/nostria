import { computed, effect, inject, signal, DOCUMENT, PLATFORM_ID, Service } from '@angular/core';
import { LocalStorageService } from './local-storage.service';
import { LoggerService } from './logger.service';
import { BreakpointObserver } from '@angular/cdk/layout';
import { isPlatformBrowser } from '@angular/common';
import { Subject, debounceTime } from 'rxjs';
import {
  detectPreferredLocale,
  getSupportedLocale,
  normalizeLocale,
} from '../utils/supported-locales';
import type { MediaOptimizationOptionValue } from '../interfaces/media-upload';

export type CalendarType = 'gregorian' | 'chronia' | 'ethiopian';
export type TimeFormat = '12h' | '24h';
export type HomeDestination = 'feeds' | 'home' | 'first-menu-item';
export type RelayDiscoveryMode = 'outbox' | 'hybrid';

export interface WotFilterSettings {
  wotFilter?: boolean;
  wotMinRank?: number;
}

export type MaxFeedTagsAllowed = 'any' | 5 | 20;

export function getEffectiveWotMinRank(settings?: WotFilterSettings | null): number {
  if (typeof settings?.wotMinRank === 'number') {
    return settings.wotMinRank;
  }

  return settings?.wotFilter ? 0 : -1;
}

export function getEffectiveMaxTagsAllowed(
  settings?: { maxTagsAllowed?: MaxFeedTagsAllowed | null } | null,
): number | undefined {
  return typeof settings?.maxTagsAllowed === 'number' ? settings.maxTagsAllowed : undefined;
}

export function isWotFilterEnabled(settings?: WotFilterSettings | null): boolean {
  return getEffectiveWotMinRank(settings) >= 0;
}

/**
 * Global content filter settings for feeds
 * These settings apply to ALL feeds, not per-feed
 */
export interface ContentFilterSettings {
  /** Array of Nostr event kinds to show */
  kinds: number[];
  /** Whether to show reply posts */
  showReplies: boolean;
  /** Whether to show reposts */
  showReposts: boolean;
  /** Maximum allowed tag count before a post is treated as spam. 'any' disables the filter. */
  maxTagsAllowed: MaxFeedTagsAllowed;
  /** Whether to hide Wordle posts tagged with t=wordle */
  hideWordle: boolean;
  /** Legacy boolean toggle for Web of Trust filtering. Prefer wotMinRank for new code. */
  wotFilter?: boolean;
  /** Minimum Web of Trust rank to include. 0 means any positive rank. */
  wotMinRank?: number;
}

/** Default content filter: show posts and reposts */
export const DEFAULT_CONTENT_FILTER: ContentFilterSettings = {
  kinds: [1, 1111, 6, 16, 30023, 1068, 6969, 1222, 1244, 54, 10154, 20, 21, 22, 34235, 34236],
  showReplies: false,
  showReposts: true,
  maxTagsAllowed: 'any',
  hideWordle: true,
};

/**
 * Represents a menu item configuration for the main navigation.
 * The id corresponds to the path of the navigation item.
 */
export interface MenuItemConfig {
  /** Unique identifier matching the nav item path */
  id: string;
  /** Whether this item is visible in the menu */
  visible: boolean;
}

export const DEFAULT_MENU_ITEM_IDS: string[] = [
  '/',
  '/f',
  'articles',
  'summary',
  'ai',
  'messages',
  'chats',
  'n',
  'people',
  'collections',
  'clips',
  'music',
  'podcasts',
  'streams',
];

/**
 * Inserts Podcasts into a saved custom menu if it is missing.
 * Empty configs still mean "use defaults", which already include Podcasts.
 */
export function ensurePodcastsMenuItem(menuItems: MenuItemConfig[]): MenuItemConfig[] {
  if (menuItems.length === 0 || menuItems.some(item => item.id === 'podcasts')) {
    return menuItems;
  }

  const next = [...menuItems];
  const podcastsItem: MenuItemConfig = { id: 'podcasts', visible: true };
  const musicIndex = next.findIndex(item => item.id === 'music');
  if (musicIndex >= 0) {
    next.splice(musicIndex + 1, 0, podcastsItem);
    return next;
  }

  const streamsIndex = next.findIndex(item => item.id === 'streams');
  if (streamsIndex >= 0) {
    next.splice(streamsIndex, 0, podcastsItem);
    return next;
  }

  next.push(podcastsItem);
  return next;
}

/**
 * Threshold for filtering notifications from events with too many tagged accounts.
 * This helps prevent spam notifications from mass-tagging attacks.
 * 'none' means no filtering (allow any number of tags).
 */
export type MaxTaggedAccountsFilter = 'none' | 10 | 50 | 100 | 200;

export interface DesktopNotificationSettings {
  enabled: boolean;
  messages: boolean;
  mentions: boolean;
  replies: boolean;
  reposts: boolean;
  reactions: boolean;
  zaps: boolean;
  showPreview: boolean;
  whenFocused: boolean;
}

export const DEFAULT_DESKTOP_NOTIFICATIONS: DesktopNotificationSettings = {
  enabled: false,
  messages: true,
  mentions: true,
  replies: true,
  reposts: false,
  reactions: false,
  zaps: true,
  showPreview: false,
  whenFocused: false,
};

export interface LocalSettings {
  desktopNotifications: DesktopNotificationSettings;
  menuOpen: boolean;
  menuExpanded: boolean;
  locale: string;
  maxRelaysPerUser: number;
  relayDiscoveryMode: RelayDiscoveryMode;
  autoRelayAuth: boolean;
  addClientTag: boolean;
  showClientTag: boolean;
  trustEnabled: boolean;
  trustRelay: string;
  startOnLastRoute: boolean;
  startFeedsOnLastEvent: boolean;
  featuredFeedCardsEnabled: boolean;
  showThreadLines: boolean;
  openThreadsExpanded: boolean;
  removeTrackingParameters: boolean;
  calendarType: CalendarType;
  timeFormat: TimeFormat;
  /** Where the home button (Nostria logo) should navigate to */
  homeDestination: HomeDestination;
  /** Custom menu item order and visibility. Array order determines display order. */
  menuItems: MenuItemConfig[];
  /** Global content filter settings for all feeds */
  contentFilter: ContentFilterSettings;
  /**
   * Maximum number of tagged accounts allowed in an event for notifications.
   * Events with more tags than this threshold will not generate notifications.
   * 'none' means no filtering.
   */
  maxTaggedAccountsFilter: MaxTaggedAccountsFilter;
  filterSuspiciousNotifications: boolean;
  /** Default reaction emoji sent on single-tap. Empty string means open picker instead. */
  defaultReactionEmoji: string;
  /** Show the article editor formatting toolbar above the body editor. */
  articleEditorShowToolbar: boolean;
  /** Default media optimization preset applied to images uploaded from the article editor. */
  articleEditorMediaOptimization: MediaOptimizationOptionValue;
  /** Lock app screen orientation to portrait mode when supported. */
  lockScreenRotation: boolean;
  /** Show the floating chat widget on desktop. */
  chatWidgetEnabled: boolean;
  /** Whether optional analytics collection is enabled app-wide on this device. */
  analyticsEnabled: boolean;
}

const DEFAULT_LOCAL_SETTINGS: LocalSettings = {
  desktopNotifications: { ...DEFAULT_DESKTOP_NOTIFICATIONS },
  menuOpen: false,
  menuExpanded: true,
  locale: 'en',
  maxRelaysPerUser: 4,
  relayDiscoveryMode: 'outbox',
  autoRelayAuth: true,
  addClientTag: true,
  showClientTag: true,
  trustEnabled: true,
  trustRelay: 'wss://scores.brainstorm.world',
  startOnLastRoute: true,
  startFeedsOnLastEvent: true,
  featuredFeedCardsEnabled: true,
  showThreadLines: true,
  openThreadsExpanded: true,
  removeTrackingParameters: true,
  calendarType: 'gregorian',
  timeFormat: '24h',
  homeDestination: 'feeds',
  menuItems: [], // Empty means use default order
  contentFilter: { ...DEFAULT_CONTENT_FILTER },
  maxTaggedAccountsFilter: 100, // Filter mass-tagging by default
  filterSuspiciousNotifications: true,
  defaultReactionEmoji: '+', // Default reaction sent on single-tap
  articleEditorShowToolbar: true,
  articleEditorMediaOptimization: 'balanced',
  lockScreenRotation: false,
  chatWidgetEnabled: true,
  analyticsEnabled: false,
};

/**
 * Service for managing local-only settings that are persisted in localStorage
 * These settings are not synced across devices and are specific to this browser/device
 */
@Service()
export class LocalSettingsService {
  private readonly localStorage = inject(LocalStorageService);
  private readonly logger = inject(LoggerService);
  private readonly breakpointObserver = inject(BreakpointObserver);
  private readonly document = inject(DOCUMENT);
  private readonly platformId = inject(PLATFORM_ID);
  private readonly STORAGE_KEY = 'nostria-settings';

  // Track which fonts have been loaded
  private loadedFonts = new Set<string>();

  // Debounced save subject to batch rapid settings changes
  private saveSubject = new Subject<LocalSettings>();

  // Signal containing all local settings
  readonly settings = signal<LocalSettings>({ ...DEFAULT_LOCAL_SETTINGS });

  // Computed signals for individual settings
  readonly menuOpen = computed(() => this.settings().menuOpen);
  readonly menuExpanded = computed(() => this.settings().menuExpanded);
  readonly locale = computed(() => this.settings().locale);
  readonly maxRelaysPerUser = computed(() => this.settings().maxRelaysPerUser);
  readonly relayDiscoveryMode = computed(() => this.settings().relayDiscoveryMode ?? 'outbox');
  readonly autoRelayAuth = computed(() => this.settings().autoRelayAuth);
  readonly addClientTag = computed(() => this.settings().addClientTag);
  readonly showClientTag = computed(() => this.settings().showClientTag);
  readonly trustEnabled = computed(() => this.settings().trustEnabled);
  readonly trustRelay = computed(() => this.settings().trustRelay);
  readonly startOnLastRoute = computed(() => this.settings().startOnLastRoute);
  readonly startFeedsOnLastEvent = computed(() => this.settings().startFeedsOnLastEvent);
  readonly featuredFeedCardsEnabled = computed(
    () => this.settings().featuredFeedCardsEnabled ?? true,
  );
  readonly showThreadLines = computed(() => this.settings().showThreadLines);
  readonly openThreadsExpanded = computed(() => this.settings().openThreadsExpanded);
  readonly removeTrackingParameters = computed(() => this.settings().removeTrackingParameters);
  readonly calendarType = computed(() => this.settings().calendarType);
  readonly timeFormat = computed(() => this.settings().timeFormat);
  readonly homeDestination = computed(() => this.settings().homeDestination);
  readonly menuItems = computed(() => this.settings().menuItems);
  readonly contentFilter = computed(() => this.settings().contentFilter ?? DEFAULT_CONTENT_FILTER);
  readonly maxTaggedAccountsFilter = computed(() => this.settings().maxTaggedAccountsFilter ?? 100);
  readonly filterSuspiciousNotifications = computed(() => this.settings().filterSuspiciousNotifications);
  readonly defaultReactionEmoji = computed(() => this.settings().defaultReactionEmoji ?? '❤️');
  readonly articleEditorShowToolbar = computed(
    () => this.settings().articleEditorShowToolbar ?? true,
  );
  readonly articleEditorMediaOptimization = computed<MediaOptimizationOptionValue>(
    () => this.settings().articleEditorMediaOptimization ?? 'balanced',
  );
  readonly lockScreenRotation = computed(() => this.settings().lockScreenRotation ?? false);
  readonly analyticsEnabled = computed(() => this.settings().analyticsEnabled ?? false);

  /** Default menu item IDs in order (used when no custom config is set) */
  private readonly defaultMenuIds = [...DEFAULT_MENU_ITEM_IDS];

  /**
   * Gets the path of the first visible menu item.
   * Returns '/f' as fallback if no menu items are configured.
   */
  readonly firstMenuItemPath = computed(() => {
    const menuConfig = this.menuItems();

    if (menuConfig.length === 0) {
      // Use first default menu item
      return this.defaultMenuIds[0] || '/f';
    }

    // Find first visible item
    const firstVisible = menuConfig.find((item) => item.visible);
    return firstVisible?.id || '/f';
  });

  constructor() {
    // Set up debounced save - waits 300ms after last change before saving
    this.saveSubject.pipe(debounceTime(300)).subscribe((settings) => {
      this.saveSettings(settings);
    });

    this.loadSettings();

    // Auto-save settings whenever they change (debounced)
    effect(() => {
      const currentSettings = this.settings();
      this.saveSubject.next(currentSettings);
    });

    // Apply locale class to document element for font styling
    effect(() => {
      const currentLocale = this.locale();
      this.applyLocaleClass(currentLocale);
    });
  }

  /**
   * Apply locale-specific class to document element for font styling
   * This enables different fonts for Arabic and Persian languages
   */
  private applyLocaleClass(locale: string): void {
    if (!isPlatformBrowser(this.platformId)) {
      return; // Don't modify DOM during SSR
    }

    const htmlElement = this.document.documentElement;

    // Remove any existing locale classes
    htmlElement.classList.forEach((className) => {
      if (className.startsWith('locale-')) {
        htmlElement.classList.remove(className);
      }
    });

    const localeConfig = getSupportedLocale(locale);
    htmlElement.lang = localeConfig?.angularCode ?? locale;
    htmlElement.dir = localeConfig?.rtl ? 'rtl' : 'ltr';

    // Add the current locale class for locales that need custom font handling or RTL layout
    if (localeConfig?.rtl || localeConfig?.fontFamily) {
      // Dynamically load the font if not already loaded
      this.loadFontForLocale(locale);
      htmlElement.classList.add(`locale-${locale}`);
      this.logger.debug(`Applied locale class: locale-${locale}`);
    }
  }

  /**
   * Dynamically load a Google Font for a specific locale
   * Only loads the font once, subsequent calls are no-ops
   */
  private loadFontForLocale(locale: string): void {
    if (!isPlatformBrowser(this.platformId)) {
      return;
    }

    // Check if font is already loaded
    if (this.loadedFonts.has(locale)) {
      this.logger.debug(`Font for locale ${locale} already loaded`);
      return;
    }

    const fontUrl = getSupportedLocale(locale)?.fontUrl;
    if (!fontUrl) {
      this.logger.warn(`No font URL configured for locale: ${locale}`);
      return;
    }

    // Check if link element already exists in the document
    const existingLink = this.document.querySelector(`link[href="${fontUrl}"]`);
    if (existingLink) {
      this.loadedFonts.add(locale);
      this.logger.debug(`Font link for locale ${locale} already exists in document`);
      return;
    }

    // Create and append the font link element
    const linkElement = this.document.createElement('link');
    linkElement.rel = 'stylesheet';
    linkElement.href = fontUrl;

    this.document.head.appendChild(linkElement);
    this.loadedFonts.add(locale);
    this.logger.info(`Dynamically loaded font for locale: ${locale}`);
  }

  /**
   * Load settings from localStorage
   */
  private loadSettings(): void {
    try {
      const stored = this.localStorage.getObject<LocalSettings>(this.STORAGE_KEY);

      if (stored) {
        // Merge with defaults to ensure all properties exist
        // For existing users, new properties will get their default values
        const mergedSettings: LocalSettings = {
          ...DEFAULT_LOCAL_SETTINGS,
          ...stored,
          // Trust toggle was removed from UI; keep trust features always enabled.
          // This migrates legacy persisted values where trustEnabled was set to false.
          trustEnabled: true,
          // Explicitly ensure startOnLastRoute defaults to true for existing users
          // who don't have this property yet
          startOnLastRoute: stored.startOnLastRoute !== undefined ? stored.startOnLastRoute : true,
          // Explicitly ensure startFeedsOnLastEvent defaults to true for existing users
          // who don't have this property yet
          startFeedsOnLastEvent:
            stored.startFeedsOnLastEvent !== undefined ? stored.startFeedsOnLastEvent : true,
          // Explicitly ensure featured feed cards default to true for existing users
          // who don't have this property yet
          featuredFeedCardsEnabled:
            stored.featuredFeedCardsEnabled !== undefined ? stored.featuredFeedCardsEnabled : true,
          // Default autoRelayAuth to true for users who don't have this property yet
          // so AUTH-gated relays (NIP-17 inboxes, NIP-29 groups) work out of the box.
          autoRelayAuth: stored.autoRelayAuth !== undefined ? stored.autoRelayAuth : true,
          desktopNotifications: {
            ...DEFAULT_DESKTOP_NOTIFICATIONS,
            ...stored.desktopNotifications,
          },
          // Ensure contentFilter exists for existing users
          contentFilter: {
            ...DEFAULT_CONTENT_FILTER,
            ...(stored.contentFilter ?? {}),
          },
          // Ensure locale is supported
          locale: normalizeLocale(stored.locale),
          menuItems: ensurePodcastsMenuItem(
            Array.isArray(stored.menuItems) ? stored.menuItems : [],
          ),
        };

        this.settings.set(mergedSettings);
        this.logger.debug('Local settings loaded successfully', mergedSettings);
      } else {
        // New installation - set menuOpen based on device type
        // Desktop (not mobile): menu should be open
        // Mobile/smaller screens: menu should be closed
        const isHandset = this.breakpointObserver.isMatched('(max-width: 699px)');
        const defaultSettings = {
          ...DEFAULT_LOCAL_SETTINGS,
          menuOpen: !isHandset, // Open on desktop, closed on mobile
          locale:
            typeof navigator !== 'undefined'
              ? detectPreferredLocale(navigator.languages)
              : DEFAULT_LOCAL_SETTINGS.locale,
        };

        this.logger.debug('No local settings found, using defaults with device-specific menuOpen', {
          isHandset,
          menuOpen: defaultSettings.menuOpen,
        });
        this.settings.set(defaultSettings);
      }
    } catch (error) {
      this.logger.error('Failed to load local settings', error);
      this.settings.set({ ...DEFAULT_LOCAL_SETTINGS });
    }
  }

  /**
   * Save settings to localStorage
   */
  private saveSettings(settings: LocalSettings): void {
    try {
      const success = this.localStorage.setObject(this.STORAGE_KEY, settings);
      if (success) {
        this.logger.debug('Local settings saved successfully', settings);
      } else {
        this.logger.warn('Failed to save local settings to localStorage');
      }
    } catch (error) {
      this.logger.error('Failed to save local settings', error);
    }
  }

  /**
   * Update specific settings
   */
  updateSettings(updates: Partial<LocalSettings>): void {
    this.settings.update((current) => ({
      ...current,
      ...updates,
    }));
  }

  /**
   * Set menu open state
   */
  setMenuOpen(open: boolean): void {
    this.updateSettings({ menuOpen: open });
  }

  /**
   * Set menu expanded state
   */
  setMenuExpanded(expanded: boolean): void {
    this.updateSettings({ menuExpanded: expanded });
  }

  /**
   * Set locale
   */
  setLocale(locale: string): void {
    this.updateSettings({ locale: normalizeLocale(locale) });
  }

  /**
   * Set locale and save immediately (bypasses debounce).
   * Use this when you need to reload the page right after changing locale.
   */
  setLocaleImmediate(locale: string): void {
    const normalizedLocale = normalizeLocale(locale);

    this.settings.update((current) => ({
      ...current,
      locale: normalizedLocale,
    }));
    // Save immediately, bypassing the debounce
    this.saveSettings(this.settings());
  }

  /**
   * Set max relays per user
   */
  setMaxRelaysPerUser(maxRelaysPerUser: number): void {
    this.updateSettings({ maxRelaysPerUser });
  }

  /**
   * Set relay discovery mode
   */
  setRelayDiscoveryMode(relayDiscoveryMode: RelayDiscoveryMode): void {
    this.updateSettings({ relayDiscoveryMode });
  }

  /**
   * Set automatic relay authentication preference
   */
  setAutoRelayAuth(autoRelayAuth: boolean): void {
    this.updateSettings({ autoRelayAuth });
  }

  /**
   * Set add client tag preference
   */
  setAddClientTag(addClientTag: boolean): void {
    this.updateSettings({ addClientTag });
  }

  /**
   * Set show client tag preference
   */
  setShowClientTag(showClientTag: boolean): void {
    this.updateSettings({ showClientTag });
  }

  /**
   * Set trust enabled preference
   */
  setTrustEnabled(trustEnabled: boolean): void {
    // Trust toggle was removed from UI; keep trust features always enabled.
    if (!trustEnabled) {
      this.logger.debug('Ignoring request to disable trust; feature is always enabled');
    }
    this.updateSettings({ trustEnabled: true });
  }

  /**
   * Set trust relay URL
   */
  setTrustRelay(trustRelay: string): void {
    this.updateSettings({ trustRelay });
  }

  /**
   * Set start on last route preference
   */
  setStartOnLastRoute(startOnLastRoute: boolean): void {
    this.updateSettings({ startOnLastRoute });
  }

  /**
   * Set start feeds on last event preference
   */
  setStartFeedsOnLastEvent(startFeedsOnLastEvent: boolean): void {
    this.updateSettings({ startFeedsOnLastEvent });
  }

  /**
   * Set whether featured in-feed cards are shown.
   */
  setFeaturedFeedCardsEnabled(featuredFeedCardsEnabled: boolean): void {
    this.updateSettings({ featuredFeedCardsEnabled });
  }

  /**
   * Set show thread lines preference
   */
  setShowThreadLines(showThreadLines: boolean): void {
    this.updateSettings({ showThreadLines });
  }

  /**
   * Set open threads expanded preference
   */
  setOpenThreadsExpanded(openThreadsExpanded: boolean): void {
    this.updateSettings({ openThreadsExpanded });
  }

  /**
   * Set remove tracking parameters preference
   */
  setRemoveTrackingParameters(removeTrackingParameters: boolean): void {
    this.updateSettings({ removeTrackingParameters });
  }

  /**
   * Set calendar type preference
   */
  setCalendarType(calendarType: CalendarType): void {
    this.updateSettings({ calendarType });
  }

  /**
   * Set time format preference
   */
  setTimeFormat(timeFormat: TimeFormat): void {
    this.updateSettings({ timeFormat });
  }

  /**
   * Set home destination preference
   */
  setHomeDestination(homeDestination: HomeDestination): void {
    this.updateSettings({ homeDestination });
  }

  /**
   * Set menu items configuration (order and visibility)
   */
  setMenuItems(menuItems: MenuItemConfig[]): void {
    this.updateSettings({ menuItems: ensurePodcastsMenuItem(menuItems) });
  }

  /**
   * Reset menu items to default
   */
  resetMenuItems(): void {
    this.updateSettings({ menuItems: [] });
  }

  /**
   * Set content filter settings (global for all feeds)
   */
  setContentFilter(contentFilter: ContentFilterSettings): void {
    this.updateSettings({ contentFilter });
  }

  /**
   * Update content filter kinds
   */
  setContentFilterKinds(kinds: number[]): void {
    const current = this.contentFilter();
    this.setContentFilter({ ...current, kinds });
  }

  /**
   * Set content filter show replies setting
   */
  setContentFilterShowReplies(showReplies: boolean): void {
    const current = this.contentFilter();
    this.setContentFilter({ ...current, showReplies });
  }

  /**
   * Set content filter show reposts setting
   */
  setContentFilterShowReposts(showReposts: boolean): void {
    const current = this.contentFilter();
    this.setContentFilter({ ...current, showReposts });
  }

  /**
   * Set content filter maximum allowed tag count for feed spam filtering.
   */
  setContentFilterMaxTagsAllowed(maxTagsAllowed: MaxFeedTagsAllowed): void {
    const current = this.contentFilter();
    this.setContentFilter({ ...current, maxTagsAllowed });
  }

  /**
   * Set content filter Wordle visibility setting.
   */
  setContentFilterHideWordle(hideWordle: boolean): void {
    const current = this.contentFilter();
    this.setContentFilter({ ...current, hideWordle });
  }

  /**
   * Set content filter Web of Trust filter setting
   */
  setContentFilterWotFilter(wotFilter: boolean): void {
    const current = this.contentFilter();
    this.setContentFilter({
      ...current,
      wotFilter,
      wotMinRank: wotFilter ? Math.max(getEffectiveWotMinRank(current), 0) : undefined,
    });
  }

  /**
   * Set content filter minimum Web of Trust rank.
   * Use undefined to disable WoT filtering.
   */
  setContentFilterWotMinRank(wotMinRank: number | undefined): void {
    const current = this.contentFilter();
    this.setContentFilter({
      ...current,
      wotFilter: wotMinRank !== undefined,
      wotMinRank,
    });
  }

  /**
   * Reset content filter to defaults
   */
  resetContentFilter(): void {
    this.setContentFilter({ ...DEFAULT_CONTENT_FILTER });
  }

  /**
   * Set max tagged accounts filter for notifications
   * This filters out notifications from events with too many tagged accounts (spam prevention)
   */
  setMaxTaggedAccountsFilter(maxTaggedAccountsFilter: MaxTaggedAccountsFilter): void {
    this.updateSettings({ maxTaggedAccountsFilter });
  }

  /**
   * Set default reaction emoji for single-tap reactions.
   * Empty string means open the emoji picker instead.
   */
  setDefaultReactionEmoji(defaultReactionEmoji: string): void {
    this.updateSettings({ defaultReactionEmoji });
  }

  /**
   * Set article editor toolbar visibility preference.
   */
  setArticleEditorShowToolbar(articleEditorShowToolbar: boolean): void {
    this.updateSettings({ articleEditorShowToolbar });
  }

  /**
   * Set the default media optimization preset used by the article editor.
   */
  setArticleEditorMediaOptimization(
    articleEditorMediaOptimization: MediaOptimizationOptionValue,
  ): void {
    this.updateSettings({ articleEditorMediaOptimization });
  }

  /**
   * Set screen rotation lock preference.
   */
  setLockScreenRotation(lockScreenRotation: boolean): void {
    this.updateSettings({ lockScreenRotation });
  }

  /**
   * Set optional analytics preference.
   */
  setAnalyticsEnabled(analyticsEnabled: boolean): void {
    this.updateSettings({ analyticsEnabled });
  }

  /**
   * Toggle menu open state
   */
  toggleMenuOpen(): void {
    this.setMenuOpen(!this.menuOpen());
  }

  /**
   * Toggle menu expanded state
   */
  toggleMenuExpanded(): void {
    this.setMenuExpanded(!this.menuExpanded());
  }

  /**
   * Toggle remove tracking parameters
   */
  toggleRemoveTrackingParameters(): void {
    this.setRemoveTrackingParameters(!this.removeTrackingParameters());
  }

  /**
   * Reset all settings to defaults
   */
  resetToDefaults(): void {
    this.settings.set({ ...DEFAULT_LOCAL_SETTINGS });
  }
}
