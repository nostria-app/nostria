import { inject, PLATFORM_ID, signal, computed, Service } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';

/**
 * The type of app context the user is running in.
 * - 'web': Standard browser (desktop or mobile browser)
 * - 'pwa': Installed Progressive Web App (standalone display mode)
 * - 'native-android': Native Android app (Play Store / TWA)
 * - 'native-ios': Native iOS app (App Store)
 */
export type AppContext = 'web' | 'pwa' | 'native-android' | 'native-ios';

/**
 * Available payment methods based on platform context.
 * - 'bitcoin': Lightning Network invoice (default for web/pwa)
 * - 'play-store': Google Play Billing (Android native apps)
 * - 'app-store': Apple App Store / StoreKit (iOS native apps)
 * - 'external-url': External URL redirect (fallback for any platform)
 */
export type PaymentPlatform = 'bitcoin' | 'play-store' | 'app-store' | 'external-url';

/**
 * Service for detecting platform (OS) and providing platform-specific utilities.
 * Detects whether the app is running as a native app, PWA, or in a browser,
 * and provides payment platform routing based on the app context.
 */
@Service()
export class PlatformService {
  private readonly platformId = inject(PLATFORM_ID);
  private readonly isBrowser = isPlatformBrowser(this.platformId);

  // Platform detection signals
  readonly isMac = signal(false);
  readonly isWindows = signal(false);
  readonly isLinux = signal(false);
  readonly isIOS = signal(false);
  readonly isAndroid = signal(false);

  // App context detection signals
  readonly isStandalone = signal(false);
  readonly isNativeAndroid = signal(false);
  readonly isNativeIOS = signal(false);

  /**
   * Simulated app context for debugging platform-specific UI.
   * When set to a non-null value, overrides the detected app context.
   * Set to null to use real detection.
   */
  readonly simulatedAppContext = signal<AppContext | null>(null);

  /**
   * Debug gate for *simulated* native store billing flows on web/PWA.
   * Real native iOS/Android builds always use store billing (App Review / Play policy).
   * Disabled by default so browser checkout keeps Lightning as the active method
   * unless platform simulation is enabled in Settings > Debug.
   */
  readonly enableNativeStorePaymentsForDebug = signal(false);

  /** The current app context (web, pwa, native-android, native-ios) */
  readonly appContext = computed<AppContext>(() => {
    if (this.isNativeIOS()) return 'native-ios';
    const simulated = this.simulatedAppContext();
    if (simulated !== null) return simulated;
    if (this.isNativeAndroid()) return 'native-android';
    if (this.isStandalone()) return 'pwa';
    return 'web';
  });

  /** Whether the app is running as a native mobile app (Android or iOS) */
  readonly isNativeApp = computed(() => {
    const ctx = this.appContext();
    return ctx === 'native-android' || ctx === 'native-ios';
  });

  /** Whether the app is running on a mobile device (native or mobile browser) */
  readonly isMobile = computed(() => this.isIOS() || this.isAndroid());

  /**
   * The recommended payment platform based on app context.
   * - Real native Android: Play Store billing
   * - Real native iOS: App Store / StoreKit (required by App Review guideline 3.1.1)
   * - Simulated native (debug): store billing only when debug flag is enabled
   * - Web/PWA: Bitcoin Lightning
   */
  readonly paymentPlatform = computed<PaymentPlatform>(() => {
    const ctx = this.appContext();
    if (this.isNativeIOS()) return 'app-store';
    const isSimulated = this.simulatedAppContext() !== null;

    // Real native shells always route to the platform store.
    if (!isSimulated) {
      if (ctx === 'native-android') return 'play-store';
      if (ctx === 'native-ios') return 'app-store';
      return 'bitcoin';
    }

    // Simulated context only enables store billing when explicitly testing.
    if (this.enableNativeStorePaymentsForDebug()) {
      if (ctx === 'native-android') return 'play-store';
      if (ctx === 'native-ios') return 'app-store';
    }

    return 'bitcoin';
  });

  /** Whether Bitcoin Lightning payment is available (web/PWA context) */
  readonly canPayWithBitcoin = computed(() => this.paymentPlatform() === 'bitcoin');

  /** Whether Play Store billing is available (Android native context) */
  readonly canPayWithPlayStore = computed(() => this.paymentPlatform() === 'play-store');

  /** Whether App Store / StoreKit billing is available (iOS native context) */
  readonly canPayWithAppStore = computed(() => this.paymentPlatform() === 'app-store');

  /** Whether the user must be directed to an external URL to pay (fallback, always available) */
  readonly mustUseExternalPayment = computed(() => this.paymentPlatform() === 'external-url');

  constructor() {
    if (this.isBrowser) {
      this.detectPlatform();
      this.detectAppContext();
    }
  }

  /**
   * Detect the current platform based on user agent
   */
  private detectPlatform(): void {
    const userAgent = navigator.userAgent.toLowerCase();

    this.isMac.set(/macintosh|mac os x/.test(userAgent) && !/iphone|ipad|ipod/.test(userAgent));
    this.isWindows.set(/windows/.test(userAgent));
    this.isLinux.set(/linux/.test(userAgent) && !/android/.test(userAgent));
    this.isIOS.set(/iphone|ipad|ipod/.test(userAgent) ||
      (/macintosh/.test(userAgent) && navigator.maxTouchPoints > 1));
    this.isAndroid.set(/android/.test(userAgent));
  }

  /**
   * Detect whether the app is running as a native app, PWA, or browser.
   *
   * Detection heuristics:
   * - Native Android: TWA (Trusted Web Activity) sets document.referrer to the Android package,
   *   or a custom query param / Android WebView user agent marker is present.
   * - Native iOS: App Store shell injects `__NOSTRIA_NATIVE_IOS__`, sets the
   *   `app-platform` cookie, uses a PWAShell user agent, and exposes StoreKit handlers.
   * - PWA: display-mode standalone media query matches.
   */
  private detectAppContext(): void {
    // Check if running in standalone (PWA or TWA) mode
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches
      || (navigator as unknown as { standalone?: boolean }).standalone === true;
    this.isStandalone.set(isStandalone);

    // Check URL params for native app markers (set by native app shells)
    const urlParams = new URLSearchParams(window.location.search);
    const nativeParam = urlParams.get('app_context');

    if (this.detectIOSNativeShell() || nativeParam === 'ios') {
      this.isNativeIOS.set(true);
    } else if (nativeParam === 'android' || this.detectTWA() || this.detectAndroidWebViewShell()) {
      this.isNativeAndroid.set(true);
    }
  }

  /**
   * Detect the iOS App Store WKWebView shell (packages/ios).
   * Multiple signals are used because query params are not always present on navigation.
   */
  private detectIOSNativeShell(): boolean {
    const win = window as unknown as {
      __NOSTRIA_NATIVE_IOS__?: boolean;
      __NOSTRIA_APP_CONTEXT__?: string;
      webkit?: { messageHandlers?: { nostriaStoreKit?: unknown } };
    };

    if (win.__NOSTRIA_NATIVE_IOS__ === true || win.__NOSTRIA_APP_CONTEXT__ === 'ios') {
      return true;
    }

    // Cookie set by packages/ios Settings.swift / WebView.swift
    if (typeof document !== 'undefined' && document.cookie.includes('app-platform=iOS App Store')) {
      return true;
    }

    // Custom UA suffix from packages/ios WebView.swift
    if (/PWAShell/i.test(navigator.userAgent)) {
      return true;
    }

    // StoreKit bridge registered by the native shell
    if (win.webkit?.messageHandlers?.nostriaStoreKit) {
      return true;
    }

    // Tauri iOS shell (src-tauri) - the StoreKit plugin is available there.
    if (this.isIOS() && this.detectTauriShell()) {
      return true;
    }

    return false;
  }

  /**
   * Detect the Tauri WebView shell (any platform).
   */
  private detectTauriShell(): boolean {
    const win = window as unknown as {
      __TAURI__?: unknown;
      __TAURI_INTERNALS__?: unknown;
    };

    if (win.__TAURI_INTERNALS__ !== undefined || win.__TAURI__ !== undefined) {
      return true;
    }

    return window.location.protocol === 'tauri:'
      || window.location.protocol === 'asset:'
      || window.location.hostname === 'tauri.localhost';
  }

  /**
   * Detect if running inside a Trusted Web Activity (TWA) on Android.
   * TWAs set document.referrer to 'android-app://<package-name>'.
   */
  private detectTWA(): boolean {
    return document.referrer.startsWith('android-app://');
  }

  /**
   * Detect native Android shells such as Tauri WebView.
   */
  private detectAndroidWebViewShell(): boolean {
    if (!this.isAndroid()) {
      return false;
    }

    const userAgent = navigator.userAgent;
    const isAndroidWebView = /\bwv\b/i.test(userAgent);

    return isAndroidWebView || this.detectTauriShell();
  }

  /**
   * Check if a keyboard event uses the correct modifier key for the platform
   * - On Mac: Alt/Option key (changed from Cmd to avoid conflict with macOS command center)
   * - On Windows/Linux: Alt key
   * 
   * @param event - The keyboard event
   * @returns true if the correct platform modifier key is pressed
   */
  hasModifierKey(event: KeyboardEvent): boolean {
    // All platforms now use Alt/Option key
    return event.altKey && !event.metaKey && !event.ctrlKey;
  }

  /**
   * Get the display name for the modifier key used on this platform
   * @returns The modifier key display name (e.g., "Alt", "Option", "⌥")
   */
  getModifierKeyDisplay(useSymbol = false): string {
    if (this.isMac()) {
      return useSymbol ? '⌥' : 'Option';
    } else {
      return 'Alt';
    }
  }

  /**
   * Format a keyboard shortcut for display based on platform
   * @param key - The key (e.g., "C", "S", "N")
   * @param useSymbol - Whether to use symbol (⌥) or text (Option/Alt) for modifier
   * @returns Formatted shortcut string (e.g., "⌥+C" or "Alt+C")
   */
  formatShortcut(key: string, useSymbol = false): string {
    const modifier = this.getModifierKeyDisplay(useSymbol);
    return `${modifier}+${key}`;
  }
}
