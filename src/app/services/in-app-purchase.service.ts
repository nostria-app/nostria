import { effect, inject, signal, PLATFORM_ID, Service } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { MatSnackBar } from '@angular/material/snack-bar';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { AccountStateService } from './account-state.service';
import { NostrService } from './nostr.service';
import { addPluginListener, invoke, isTauri } from '@tauri-apps/api/core';
import { PlatformService } from './platform.service';
import { LoggerService } from './logger.service';
import { StoreDebugService } from './store-debug.service';
import { environment } from '../../environments/environment';

/**
 * Product identifiers that map to store product IDs.
 * These must match the products configured in the Play Store / App Store.
 */
export interface StoreProduct {
  /** The product ID as configured in the native store */
  productId: string;
  /** Nostria tier name */
  tier: 'basic' | 'premium' | 'premium_plus';
  /** Billing cycle */
  billingCycle: 'monthly' | 'quarterly' | 'yearly';
}

/**
 * Result of a store purchase attempt
 */
export interface PurchaseResult {
  success: boolean;
  /** Store-specific purchase token for server verification */
  purchaseToken?: string;
  /** Store-specific order ID */
  orderId?: string;
  /** Error message if purchase failed */
  error?: string;
}

/** External payment URL for iOS users */
const EXTERNAL_PAYMENT_URL = 'https://nostria.app/premium';

/**
 * Store product ID mapping.
 * These IDs must match those configured in Google Play Console and App Store Connect.
 */
export const STORE_PRODUCTS: readonly StoreProduct[] = [
  { productId: 'nostria_basic_monthly', tier: 'basic', billingCycle: 'monthly' },
  { productId: 'nostria_basic_quarterly', tier: 'basic', billingCycle: 'quarterly' },
  { productId: 'nostria_basic_yearly', tier: 'basic', billingCycle: 'yearly' },
  { productId: 'nostria_premium_monthly', tier: 'premium', billingCycle: 'monthly' },
  { productId: 'nostria_premium_quarterly', tier: 'premium', billingCycle: 'quarterly' },
  { productId: 'nostria_premium_yearly', tier: 'premium', billingCycle: 'yearly' },
  { productId: 'nostria_premium_plus_monthly', tier: 'premium_plus', billingCycle: 'monthly' },
  { productId: 'nostria_premium_plus_quarterly', tier: 'premium_plus', billingCycle: 'quarterly' },
  { productId: 'nostria_premium_plus_yearly', tier: 'premium_plus', billingCycle: 'yearly' },
];

/**
 * Gift product IDs for Play Store.
 * Used when gifting a subscription to another user.
 */
const GIFT_PRODUCTS: StoreProduct[] = [
  { productId: 'nostria_gift_basic_1mo', tier: 'basic', billingCycle: 'monthly' },
  { productId: 'nostria_gift_basic_3mo', tier: 'basic', billingCycle: 'quarterly' },
  { productId: 'nostria_gift_premium_1mo', tier: 'premium', billingCycle: 'monthly' },
  { productId: 'nostria_gift_premium_3mo', tier: 'premium', billingCycle: 'quarterly' },
  { productId: 'nostria_gift_premium_plus_1mo', tier: 'premium_plus', billingCycle: 'monthly' },
  { productId: 'nostria_gift_premium_plus_3mo', tier: 'premium_plus', billingCycle: 'quarterly' },
];

/** Debug-only one-time purchase product for store flow verification. */
const DONATION_PRODUCT_ID = 'nostria_donation_1usd';

/** App Store product ID for purchasing a verified @nostria.app username (1 year). */
const APP_STORE_USERNAME_PRODUCT_ID = 'username';

/** First release store subscription SKU (App Store + Play Store). */
const PRIMARY_STORE_SUBSCRIPTION_PRODUCT_ID = 'nostria_premium_monthly';

/**
 * Google Play base plan ID for each subscription product.
 * Play subscriptions can expose several offers, so the base plan must be named explicitly.
 */
const PLAY_STORE_BASE_PLAN_IDS: Record<string, string> = {
  nostria_premium_monthly: '1',
};

/**
 * Digital Goods API types for Play Store billing via TWA.
 * @see https://developer.chrome.com/docs/android/trusted-web-activity/receive-payments-play-billing
 */
interface DigitalGoodsService {
  getDetails(itemIds: string[]): Promise<ItemDetails[]>;
  listPurchases(): Promise<PurchaseDetails[]>;
}

interface ItemDetails {
  itemId: string;
  title: string;
  description: string;
  price: { currency: string; value: string };
  type: string;
}

interface PurchaseDetails {
  itemId: string;
  purchaseToken: string;
}

interface PaymentMethodData {
  supportedMethods: string;
  data: {
    sku: string;
    oldSku?: string;
  };
}

interface PaymentDetailsInit {
  total: { label: string; amount: { currency: string; value: string } };
}

/**
 * WebKit message handler interface for iOS StoreKit bridge.
 * The native iOS app shell exposes this via WKWebView's userContentController.
 */
interface WebKitMessageHandler {
  postMessage(message: unknown): void;
}

interface WebKitHandlers {
  nostriaStoreKit?: WebKitMessageHandler;
}

/**
 * Result payload returned by the native store bridges (iOS StoreKit and
 * Android Play billing).
 */
interface AppStorePurchaseResponse {
  success: boolean;
  bridgeFailed?: boolean;
  transactionId?: string;
  originalTransactionId?: string;
  productId?: string;
  /** StoreKit 2 JWS for server-side verification with Apple */
  jwsRepresentation?: string;
  /** Google Play purchase token for server-side verification */
  purchaseToken?: string;
  /** Google Play order id */
  orderId?: string;
  error?: string;
  action?: string;
  /** Requested product IDs the store could not resolve */
  unavailable?: string[];
  /** Bundle identifier the native shell is actually running as */
  bundleId?: string;
  /** StoreKit storefront country code (ISO 3166-1 alpha-3). */
  storefront?: string;
  purchases?: Array<{
    jwsRepresentation?: string;
    appAccountToken?: string;
    transactionId?: string;
    originalTransactionId?: string;
    productId?: string;
    purchaseToken?: string;
    orderId?: string;
  }>;
  products?: AppStoreProductDetails[];
}

/** Product metadata returned by the native StoreKit `getProducts` action. */
export interface AppStoreProductDetails {
  productId: string;
  displayName?: string;
  description?: string;
  displayPrice?: string;
  price?: string;
}

/** Non-secret snapshot of the backend's store verification configuration. */
export interface BackendStoreConfig {
  appStore: {
    configured: boolean;
    bundleId: string;
    appAppleId?: string;
    environment: string;
    hasIssuerId: boolean;
    hasKeyId: boolean;
    hasPrivateKey: boolean;
    privateKeyLooksValid: boolean;
    allowUnverifiedDecode: boolean;
    missing: string[];
  };
  playStore: { configured: boolean };
  products: { productId: string; tier: string; billingCycle: string; kind: string }[];
  serverTime: number;
}

export interface VerifyStorePurchaseOptions {
  productId?: string;
  username?: string | null;
  /** Preferred for App Store Server API verification */
  jwsRepresentation?: string;
}

/**
 * Service for handling in-app purchases across platforms.
 *
 * On Android (TWA), uses the Digital Goods API + Payment Request API
 * to interact with Google Play Billing.
 *
 * On iOS (native app), uses a WebKit message handler bridge to
 * communicate with the native StoreKit 2 integration.
 *
 * On web/PWA, this service is not used (Bitcoin Lightning is used instead).
 */
@Service()
export class InAppPurchaseService {
  private readonly accounts = inject(AccountStateService);
  private readonly nostr = inject(NostrService);
  private readonly platformService = inject(PlatformService);
  private readonly logger = inject(LoggerService);
  private readonly snackBar = inject(MatSnackBar);
  private readonly platformId = inject(PLATFORM_ID);
  private readonly isBrowser = isPlatformBrowser(this.platformId);
  readonly debug = inject(StoreDebugService);

  /** Whether Play Store billing is available and ready */
  readonly playStoreAvailable = signal(false);

  /** Whether App Store / StoreKit billing is available and ready */
  readonly appStoreAvailable = signal(false);

  /** Whether a purchase is currently in progress */
  readonly purchasing = signal(false);

  private digitalGoodsService: DigitalGoodsService | null = null;
  private playStoreInitAttempted = false;
  private appStoreInitAttempted = false;

  /** Pending App Store purchase resolve callback */
  private appStorePurchaseResolve: ((result: PurchaseResult) => void) | null = null;

  /** Pending resolvers for non-purchase native actions (restore / getProducts) */
  private appStoreActionResolvers = new Map<string, (response: AppStorePurchaseResponse) => void>();

  private readonly verifying = new Map<string, Promise<boolean>>();

  constructor() {
    if (!this.isBrowser) {
      return;
    }

    effect(() => {
      if (this.platformService.canPayWithPlayStore() && !this.playStoreInitAttempted) {
        this.playStoreInitAttempted = true;
        void this.initPlayStoreBilling();
      }

      if (this.platformService.canPayWithAppStore() && !this.appStoreInitAttempted) {
        this.appStoreInitAttempted = true;
        this.initAppStoreBilling();
      }
    });

    effect(() => {
      if (this.appStoreAvailable() && this.isTauriShell() && this.accounts.initialized()) {
        const pubkey = this.accounts.pubkey();
        if (pubkey) void this.recoverUnfinished(pubkey);
      }
    });
  }

  /**
   * Initialize Google Play Store billing.
   * Uses the `billing` Tauri plugin in the native Android app, and the
   * Digital Goods API when running inside a TWA (Trusted Web Activity).
   */
  private async initPlayStoreBilling(): Promise<void> {
    try {
      if (this.isTauriShell()) {
        const response = await this.invokeNativeStore('initialize', 'plugin:billing|initialize');
        this.playStoreAvailable.set(response.success === true);

        if (response.success) {
          this.logger.info('Play Store billing initialized via Tauri billing plugin');
          this.debug.success('bridge', 'Tauri Play billing plugin ready', {
            appContext: this.platformService.appContext(),
            paymentPlatform: this.platformService.paymentPlatform(),
          });
        } else {
          this.debug.error('bridge', response.error || 'Play billing plugin unavailable');
        }
        return;
      }

      if ('getDigitalGoodsService' in window) {
        this.digitalGoodsService = await (
          window as unknown as {
            getDigitalGoodsService: (paymentMethod: string) => Promise<DigitalGoodsService>;
          }
        ).getDigitalGoodsService('https://play.google.com/billing');
        this.playStoreAvailable.set(true);
        this.logger.info('Play Store billing initialized');
      } else {
        this.logger.warn('Digital Goods API not available');
      }
    } catch (error) {
      this.logger.error('Failed to initialize Play Store billing:', error);
    }
  }

  /**
   * Initialize Apple App Store billing via WebKit message handler bridge.
   * The native iOS app shell exposes `window.webkit.messageHandlers.nostriaStoreKit`
   * and posts results back via `window.nostriaStoreKitCallback`.
   */
  private initAppStoreBilling(): void {
    try {
      // Tauri iOS shell: StoreKit is exposed through the `storekit` Tauri plugin.
      if (this.isTauriShell()) {
        this.logger.info('App Store billing available via Tauri StoreKit plugin');
        this.debug.success('bridge', 'Tauri StoreKit plugin detected', {
          appContext: this.platformService.appContext(),
          paymentPlatform: this.platformService.paymentPlatform(),
        });

        void invoke<Record<string, unknown>>('plugin:storekit|initialize')
          .then(result => {
            this.appStoreAvailable.set(true);
            this.debug.info('bridge', 'StoreKit plugin initialized', result);
            return addPluginListener('storekit', 'transaction_update', () => {
              const pubkey = this.accounts.pubkey();
              if (pubkey) void this.recoverUnfinished(pubkey);
            }).catch(error => this.debug.error('bridge', 'StoreKit listener failed', error));
          })
          .catch(error => {
            this.appStoreAvailable.set(false);
            this.debug.error('bridge', 'StoreKit plugin initialization failed', error);
          });
        return;
      }

      const webkit = (window as unknown as { webkit?: { messageHandlers?: WebKitHandlers } }).webkit;
      if (webkit?.messageHandlers?.nostriaStoreKit) {
        this.appStoreAvailable.set(true);
        this.logger.info('App Store billing bridge detected');
        this.debug.success('bridge', 'StoreKit bridge detected', {
          appContext: this.platformService.appContext(),
          paymentPlatform: this.platformService.paymentPlatform(),
        });

        // Register the global callback for receiving purchase results from native
        (window as unknown as { nostriaStoreKitCallback: (response: AppStorePurchaseResponse) => void })
          .nostriaStoreKitCallback = (response: AppStorePurchaseResponse) => {
            this.handleAppStoreCallback(response);
          };
        this.debug.info('bridge', 'nostriaStoreKitCallback registered');
      } else {
        this.appStoreAvailable.set(false);
        this.logger.warn('WebKit StoreKit message handler not available');
        this.debug.error(
          'bridge',
          'WebKit StoreKit message handler not available',
          this.getBridgeDiagnostics()
        );
      }
    } catch (error) {
      this.logger.error('Failed to initialize App Store billing:', error);
      this.debug.error('bridge', 'Failed to initialize App Store billing', error);
    }
  }

  /**
   * Everything needed to tell "not running in the native shell" apart from
   * "running in an older native build that has no StoreKit bridge".
   */
  getBridgeDiagnostics(): Record<string, unknown> {
    const win = window as unknown as {
      webkit?: { messageHandlers?: Record<string, unknown> };
      __NOSTRIA_NATIVE_IOS__?: boolean;
      __NOSTRIA_APP_CONTEXT__?: string;
    };
    const handlers = win.webkit?.messageHandlers;

    // Message handler names are not always enumerable, so probe the known ones too.
    const probe = (name: string) => Boolean(handlers && name in handlers);

    return {
      isTauri: this.isTauriShell(),
      hasWebkit: Boolean(win.webkit),
      hasMessageHandlers: Boolean(handlers),
      enumeratedHandlers: handlers ? Object.keys(handlers) : [],
      handlerNostriaStoreKit: probe('nostriaStoreKit'),
      handlerPushToken: probe('push-token'),
      handlerPrint: probe('print'),
      nativeIosFlag: win.__NOSTRIA_NATIVE_IOS__ ?? false,
      nativeAppContextFlag: win.__NOSTRIA_APP_CONTEXT__ ?? null,
      appContext: this.platformService.appContext(),
      paymentPlatform: this.platformService.paymentPlatform(),
      simulatedContext: this.platformService.simulatedAppContext(),
      standalone: this.platformService.isStandalone(),
      userAgent: navigator.userAgent,
    };
  }

  /**
   * Re-run bridge detection. The native handlers exist from document start, but
   * this lets the debug panel confirm the current state on demand.
   */
  recheckAppStoreBridge(): boolean {
    this.initAppStoreBilling();
    return this.appStoreAvailable();
  }

  /**
   * Handle the callback from the native iOS app shell after a StoreKit purchase.
   */
  private handleAppStoreCallback(response: AppStorePurchaseResponse): void {
    const action = response.action?.toLowerCase();

    this.debug.info('bridge', `Native callback received (action=${action || 'purchase'})`, {
      success: response.success,
      productId: response.productId,
      transactionId: response.transactionId,
      originalTransactionId: response.originalTransactionId,
      hasJws: Boolean(response.jwsRepresentation),
      error: response.error,
    });

    if (action && action !== 'purchase') {
      const resolver = this.appStoreActionResolvers.get(action);
      if (resolver) {
        this.appStoreActionResolvers.delete(action);
        resolver(response);
      } else {
        this.debug.warn('bridge', `No pending handler for native action "${action}"`);
      }
      return;
    }

    if (!this.appStorePurchaseResolve) {
      this.logger.warn('Received App Store callback with no pending purchase');
      this.debug.warn('purchase', 'Received App Store callback with no pending purchase');
      return;
    }

    const resolve = this.appStorePurchaseResolve;
    this.appStorePurchaseResolve = null;
    this.purchasing.set(false);

    // Prefer JWS for backend verification; fall back to transaction id.
    const purchaseToken = response.jwsRepresentation || response.transactionId;

    if (response.success && purchaseToken) {
      this.debug.success('purchase', 'StoreKit purchase succeeded', {
        productId: response.productId,
        transactionId: response.transactionId,
        tokenType: response.jwsRepresentation ? 'jws' : 'transactionId',
        token: StoreDebugService.summarizeToken(purchaseToken),
      });
      resolve({
        success: true,
        purchaseToken,
        orderId: response.originalTransactionId || response.transactionId,
      });
    } else {
      this.debug.error('purchase', response.error || 'App Store purchase failed', {
        success: response.success,
        hasToken: Boolean(purchaseToken),
      });
      resolve({
        success: false,
        error: response.error || 'App Store purchase failed',
      });
    }
  }

  /**
   * Whether the app runs inside a Tauri shell, where the native stores are
   * reached through the `storekit` / `billing` Tauri plugins.
   */
  private isTauriShell(): boolean {
    return this.isBrowser && isTauri();
  }

  /**
   * Call a command on a native store Tauri plugin and normalize failures into
   * the same response shape used by the WebKit bridge.
   */
  private async invokeNativeStore(
    action: string,
    command: string,
    payload: Record<string, unknown> = {}
  ): Promise<AppStorePurchaseResponse> {
    this.debug.info(action, `Invoking ${command}`);

    try {
      return await invoke<AppStorePurchaseResponse>(command, payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.debug.error(action, `${command} failed`, message);
      return { success: false, bridgeFailed: true, error: message };
    }
  }

  /**
   * Send a non-purchase action ('restore' / 'getproducts') to the native shell.
   */
  private postAppStoreAction(
    action: 'restore' | 'getproducts' | 'finish',
    responseAction: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 30000
  ): Promise<AppStorePurchaseResponse> {
    const webkit = (window as unknown as { webkit?: { messageHandlers?: WebKitHandlers } }).webkit;
    const handler = webkit?.messageHandlers?.nostriaStoreKit;

    if (!handler) {
      this.debug.error(action, 'StoreKit bridge not available', this.getBridgeDiagnostics());
      return Promise.resolve({ success: false, error: 'App Store billing not available' });
    }

    return new Promise<AppStorePurchaseResponse>(resolve => {
      const key = responseAction.toLowerCase();

      const timeout = setTimeout(() => {
        if (this.appStoreActionResolvers.get(key)) {
          this.appStoreActionResolvers.delete(key);
          this.debug.error(action, 'Native action timed out');
          resolve({ success: false, error: `${action} timed out` });
        }
      }, timeoutMs);

      this.appStoreActionResolvers.set(key, response => {
        clearTimeout(timeout);
        resolve(response);
      });

      this.debug.info(action, 'Posting action to native shell');
      handler.postMessage({ action, ...payload });
    });
  }

  /**
   * Ask StoreKit for product metadata. Confirms the products exist in App Store Connect
   * and that the app is talking to the right storefront.
   */
  async getAppStoreProducts(productIds: string[]): Promise<{
    products: AppStoreProductDetails[];
    errorCode?: string;
  }> {
    const response = this.isTauriShell()
      ? await this.invokeNativeStore('getproducts', 'plugin:storekit|get_products', {
        request: { productIds },
      })
      : await this.postAppStoreAction('getproducts', 'getProducts', { productIds });

    if (!response?.success || !Array.isArray(response.products)) {
      this.debug.error('getproducts', response?.error || 'Failed to load products');
      const bridgeFailed = response?.bridgeFailed || response?.success !== false;
      return { products: [], errorCode: bridgeFailed ? 'IAP-BRIDGE' : 'IAP-STOREKIT' };
    }

    const products = response.products;
    if (products.length === 0) {
      this.debug.warn(
        'getproducts',
        'StoreKit returned no products. Check the product IDs, agreements and sandbox account.',
        {
          requested: productIds,
          unavailable: response.unavailable ?? productIds,
          bundleId: response.bundleId,
          storefront: response.storefront,
        }
      );
      const country = response.storefront;
      const suffix = country && /^[A-Z]{3}$/.test(country) ? `-${country}` : '';
      return { products, errorCode: `IAP-EMPTY${suffix}` };
    }

    this.debug.success('getproducts', `StoreKit returned ${products.length} product(s)`, products);
    return { products };
  }

  /**
   * Restore previous App Store purchases and report the current entitlements.
   */
  async restoreAppStorePurchases(): Promise<AppStorePurchaseResponse> {
    const response = this.isTauriShell()
      ? await this.invokeNativeStore('restore', 'plugin:storekit|restore')
      : await this.postAppStoreAction('restore', 'restore', {}, 60000);

    if (response.success) {
      this.debug.success('restore', `Restored ${response.purchases?.length ?? 0} entitlement(s)`);
    } else {
      this.debug.error('restore', response.error || 'Restore failed');
    }

    return response;
  }

  /**
   * Read the backend's store verification configuration (no secrets returned).
   */
  async getBackendStoreConfig(): Promise<BackendStoreConfig | null> {
    const url = new URL('api/store/config', environment.backendUrl).toString();
    this.debug.info('backend', 'Fetching store config', url);

    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) {
        this.debug.error('backend', `Store config request failed (${response.status})`);
        return null;
      }

      const config = (await response.json()) as BackendStoreConfig;
      if (config.appStore?.configured) {
        this.debug.success('backend', 'Backend App Store verification is configured', config.appStore);
      } else {
        this.debug.error('backend', 'Backend App Store verification is NOT configured', config.appStore);
      }
      return config;
    } catch (error) {
      this.debug.error('backend', 'Store config request threw', error);
      return null;
    }
  }

  /**
   * Get the store product ID for a given tier and billing cycle.
   */
  getProductId(
    tier: 'premium' | 'premium_plus',
    billingCycle: 'monthly' | 'quarterly' | 'yearly'
  ): string | undefined {
    return STORE_PRODUCTS.find(
      (p) => p.tier === tier && p.billingCycle === billingCycle
    )?.productId;
  }

  /**
   * Get the gift product ID for a given tier and duration.
   */
  getGiftProductId(
    tier: 'basic' | 'premium' | 'premium_plus',
    durationMonths: 1 | 3
  ): string | undefined {
    const billingCycle = durationMonths === 1 ? 'monthly' : 'quarterly';
    return GIFT_PRODUCTS.find(
      (p) => p.tier === tier && p.billingCycle === billingCycle
    )?.productId;
  }

  /** Get the debug donation product ID ($1) used for store purchase verification. */
  getDonationProductId(): string {
    return DONATION_PRODUCT_ID;
  }

  /** Get the App Store SKU for a 1-year verified @nostria.app username purchase. */
  getAppStoreUsernameProductId(): string {
    return APP_STORE_USERNAME_PRODUCT_ID;
  }

  /** Get the currently supported subscription SKU for native stores. */
  getPrimaryStoreSubscriptionProductId(): string {
    return PRIMARY_STORE_SUBSCRIPTION_PRODUCT_ID;
  }

  /**
   * Get product details from the Play Store.
   * Returns pricing and other product information.
   */
  async getProductDetails(productIds: string[]): Promise<ItemDetails[]> {
    if (this.isTauriShell()) {
      const response = await this.invokeNativeStore('getproducts', 'plugin:billing|get_products', {
        request: { productIds },
      });

      if (!response.success) {
        this.debug.error('getproducts', response.error || 'Failed to load Play products');
        return [];
      }

      return (response.products ?? []).map(product => ({
        itemId: product.productId,
        title: product.displayName,
        description: product.description,
        price: { currency: '', value: product.displayPrice },
      })) as ItemDetails[];
    }

    if (!this.digitalGoodsService) {
      return [];
    }

    try {
      return await this.digitalGoodsService.getDetails(productIds);
    } catch (error) {
      this.logger.error('Failed to get product details:', error);
      return [];
    }
  }

  /**
   * Purchase a subscription via Google Play Store.
   * Uses the Payment Request API with the Play Store payment method.
   *
   * @param productId The store product ID to purchase
   * @returns Purchase result with token for server-side verification
   */
  async purchaseWithPlayStore(productId: string): Promise<PurchaseResult> {
    if (this.isTauriShell()) {
      return this.purchaseWithTauriBilling(productId);
    }

    if (!this.digitalGoodsService) {
      return { success: false, error: 'Play Store billing not available' };
    }

    this.purchasing.set(true);

    try {
      // Get product details for pricing
      const details = await this.digitalGoodsService.getDetails([productId]);
      if (!details || details.length === 0) {
        return { success: false, error: 'Product not found in store' };
      }

      const product = details[0];

      // Create a Payment Request with the Play Store payment method
      const paymentMethodData: PaymentMethodData[] = [
        {
          supportedMethods: 'https://play.google.com/billing',
          data: { sku: productId },
        },
      ];

      const paymentDetails: PaymentDetailsInit = {
        total: {
          label: product.title,
          amount: {
            currency: product.price.currency,
            value: product.price.value,
          },
        },
      };

      const request = new PaymentRequest(paymentMethodData as unknown as PaymentMethodData[], paymentDetails);
      const response = await request.show();

      // Extract purchase token from the response
      const responseData = response.details as unknown as { purchaseToken: string; orderId?: string };
      const purchaseToken = responseData?.purchaseToken;

      // Complete the payment request
      await response.complete('success');

      if (purchaseToken) {
        this.logger.info('Play Store purchase completed:', productId);
        return {
          success: true,
          purchaseToken,
          orderId: responseData?.orderId,
        };
      } else {
        return { success: false, error: 'No purchase token received' };
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return { success: false, error: 'Purchase cancelled by user' };
      }
      this.logger.error('Play Store purchase failed:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Purchase failed',
      };
    } finally {
      this.purchasing.set(false);
    }
  }

  /**
   * Purchase a subscription through the Tauri `billing` plugin (native Android app).
   * The Digital Goods API is not available outside a TWA, so the native
   * Play Billing Library is used instead.
   */
  private async purchaseWithTauriBilling(productId: string): Promise<PurchaseResult> {
    const basePlanId = PLAY_STORE_BASE_PLAN_IDS[productId];

    this.debug.info('purchase', `Starting Play Store purchase for ${productId}`, {
      appContext: this.platformService.appContext(),
      bridge: 'tauri-billing',
      basePlanId,
    });

    this.purchasing.set(true);

    try {
      const response = await this.invokeNativeStore('purchase', 'plugin:billing|purchase', {
        request: { productId, basePlanId },
      });

      if (response.success && response.purchaseToken) {
        this.logger.info('Play Store purchase completed:', productId);
        this.debug.success('purchase', 'Play billing purchase succeeded', {
          productId: response.productId,
          orderId: response.orderId,
          token: StoreDebugService.summarizeToken(response.purchaseToken),
        });

        return {
          success: true,
          purchaseToken: response.purchaseToken,
          orderId: response.orderId,
        };
      }

      this.debug.error('purchase', response.error || 'Play Store purchase failed');
      return {
        success: false,
        error: response.error || 'Play Store purchase failed',
      };
    } finally {
      this.purchasing.set(false);
    }
  }

  /**
   * Purchase a subscription via Apple App Store / StoreKit.
   * Sends a message to the native iOS shell via WebKit message handlers,
   * which triggers a StoreKit purchase flow. The result is received
   * asynchronously via `window.nostriaStoreKitCallback`.
   *
   * @param productId The App Store product ID to purchase
   * @returns Purchase result with transaction ID for server-side verification
   */
  async purchaseWithAppStore(productId: string): Promise<PurchaseResult> {
    const pubkey = this.accounts.pubkey();
    if (!this.platformService.canPayWithAppStore() || !pubkey ||
        !this.accounts.canSign() || this.purchasing() ||
        !STORE_PRODUCTS.some(product => product.productId === productId)) {
      return { success: false };
    }
    const appAccountToken = this.appleAccountToken(pubkey);
    if (this.isTauriShell()) {
      return this.purchaseWithTauriStoreKit(productId, appAccountToken);
    }

    const webkit = (window as unknown as { webkit?: { messageHandlers?: WebKitHandlers } }).webkit;
    const handler = webkit?.messageHandlers?.nostriaStoreKit;

    this.debug.info('purchase', `Starting App Store purchase for ${productId}`, {
      appContext: this.platformService.appContext(),
      bridgeAvailable: Boolean(handler),
    });

    if (!handler) {
      this.debug.error('purchase', 'App Store billing not available (no StoreKit bridge)');
      return { success: false, error: 'App Store billing not available' };
    }

    this.purchasing.set(true);

    try {
      return await new Promise<PurchaseResult>((resolve) => {
        // Set up the resolve callback before posting the message
        const complete = (result: PurchaseResult) => {
          clearTimeout(timeout);
          resolve(result);
        };
        this.appStorePurchaseResolve = complete;

        // Set a timeout in case the native shell never responds
        const timeout = setTimeout(() => {
          if (this.appStorePurchaseResolve === complete) {
            this.appStorePurchaseResolve = null;
            this.purchasing.set(false);
            this.debug.error('purchase', 'App Store purchase timed out after 120s');
            resolve({ success: false, error: 'App Store purchase timed out' });
          }
        }, 120000); // 2 minute timeout

        // Send purchase request to native iOS shell
        handler.postMessage({
          action: 'purchase',
          productId,
          appAccountToken,
        });

        this.logger.info('App Store purchase initiated:', productId);
        this.debug.info('purchase', 'Purchase request posted to native shell', { productId });
      });
    } catch (error) {
      this.purchasing.set(false);
      this.logger.error('App Store purchase failed:', error);
      this.debug.error('purchase', 'App Store purchase threw', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'App Store purchase failed',
      };
    }
  }

  /**
   * Purchase a subscription through the Tauri `storekit` plugin (Tauri iOS shell).
   * Unlike the WebKit bridge, the plugin resolves the invoke promise directly.
   */
  private async purchaseWithTauriStoreKit(productId: string, appAccountToken: string): Promise<PurchaseResult> {
    this.debug.info('purchase', `Starting App Store purchase for ${productId}`, {
      appContext: this.platformService.appContext(),
      bridge: 'tauri-storekit',
    });

    this.purchasing.set(true);

    try {
      const response = await this.invokeNativeStore('purchase', 'plugin:storekit|purchase', {
        request: { productId, appAccountToken },
      });

      // Prefer JWS for backend verification; fall back to transaction id.
      const purchaseToken = response.jwsRepresentation || response.transactionId;

      if (response.success && purchaseToken) {
        this.debug.success('purchase', 'StoreKit purchase succeeded', {
          productId: response.productId,
          transactionId: response.transactionId,
          tokenType: response.jwsRepresentation ? 'jws' : 'transactionId',
          token: StoreDebugService.summarizeToken(purchaseToken),
        });

        return {
          success: true,
          purchaseToken,
          orderId: response.originalTransactionId || response.transactionId,
        };
      }

      this.debug.error('purchase', response.error || 'App Store purchase failed', {
        success: response.success,
        hasToken: Boolean(purchaseToken),
      });

      return {
        success: false,
        error: response.error || 'App Store purchase failed',
      };
    } finally {
      this.purchasing.set(false);
    }
  }

  /**
   * Acknowledge a Play Store purchase after server verification.
   * This must be called to prevent Google from refunding the purchase.
   */
  async acknowledgePurchase(purchaseToken: string): Promise<boolean> {
    if (this.isTauriShell()) {
      const response = await this.invokeNativeStore('acknowledge', 'plugin:billing|acknowledge', {
        request: { purchaseToken },
      });

      if (!response.success) {
        this.debug.error('acknowledge', response.error || 'Failed to acknowledge purchase');
      }

      return response.success === true;
    }

    if (!this.digitalGoodsService) {
      return false;
    }

    try {
      // The Digital Goods API handles acknowledgement through listPurchases
      const purchases = await this.digitalGoodsService.listPurchases();
      return purchases.some((p) => p.purchaseToken === purchaseToken);
    } catch (error) {
      this.logger.error('Failed to acknowledge purchase:', error);
      return false;
    }
  }

  /**
   * Open the external payment URL (fallback for any platform).
   * Useful when native store billing is unavailable or as a user choice.
   *
   * @param pubkey The user's public key to pre-fill on the payment page
   * @param tier The premium tier to purchase
   * @param billingCycle The billing cycle
   */
  openExternalPaymentUrl(
    pubkey: string,
    tier?: string,
    billingCycle?: string
  ): void {
    if (this.platformService.canPayWithAppStore()) return;
    const url = new URL(EXTERNAL_PAYMENT_URL);
    url.searchParams.set('pubkey', pubkey);
    if (tier) {
      url.searchParams.set('tier', tier);
    }
    if (billingCycle) {
      url.searchParams.set('cycle', billingCycle);
    }

    window.open(url.toString(), '_blank');

    this.snackBar.open(
      'Opening payment page in your browser. Complete your purchase there and return to the app.',
      'OK',
      { duration: 8000 }
    );
  }

  /**
   * Open the external payment URL for gifting (iOS).
   *
   * @param pubkey The sender's public key
   * @param recipientPubkey The gift recipient's public key
   * @param tier The premium tier to gift
   * @param duration Duration in months
   */
  openExternalGiftUrl(
    pubkey: string,
    recipientPubkey: string,
    tier?: string,
    duration?: number
  ): void {
    if (this.platformService.canPayWithAppStore()) return;
    const url = new URL(EXTERNAL_PAYMENT_URL);
    url.searchParams.set('pubkey', pubkey);
    url.searchParams.set('gift', recipientPubkey);
    if (tier) {
      url.searchParams.set('tier', tier);
    }
    if (duration) {
      url.searchParams.set('duration', String(duration));
    }

    window.open(url.toString(), '_blank');

    this.snackBar.open(
      'Opening gift payment page in your browser.',
      'OK',
      { duration: 8000 }
    );
  }

  // UUIDv8 shared with StorePurchaseService. Do not expose a raw Nostr key to StoreKit.
  private appleAccountToken(pubkey: string): string {
    const bytes = sha256(utf8ToBytes(`nostria:app-store:${pubkey}`));
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytesToHex(bytes);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  private async recoverUnfinished(pubkey: string): Promise<void> {
    const response = await this.invokeNativeStore('unfinished', 'plugin:storekit|unfinished');
    if (!response.success) return;
    const token = this.appleAccountToken(pubkey);
    for (const purchase of response.purchases ?? []) {
      if (purchase.appAccountToken === token && this.accounts.pubkey() === pubkey) {
        await this.activateApplePurchase(purchase, pubkey);
      }
    }
  }

  async restoreSubscription(pubkey: string): Promise<'active' | 'empty' | 'failed'> {
    if (!pubkey || !this.platformService.canPayWithAppStore()) return 'failed';
    const response = await this.restoreAppStorePurchases();
    if (!response.success) return 'failed';
    const purchases = response.purchases?.filter(p =>
      STORE_PRODUCTS.some(product => product.productId === p.productId)
    );
    if (!purchases?.length) return 'empty';
    for (const purchase of purchases) {
      if (await this.activateApplePurchase(purchase, pubkey)) return 'active';
    }
    return 'failed';
  }

  private async activateApplePurchase(
    purchase: NonNullable<AppStorePurchaseResponse['purchases']>[number],
    pubkey: string
  ): Promise<boolean> {
    const token = purchase.jwsRepresentation || purchase.transactionId;
    if (!token || !purchase.productId) return false;
    return this.verifyPurchaseWithBackend(token, pubkey, 'app-store', { productId: purchase.productId });
  }

  /**
   * Verify a store purchase with the Nostria backend.
   * The backend will validate the purchase token with the store
   * and activate the subscription.
   *
   * @param purchaseToken The token from the store purchase (JWS preferred for App Store)
   * @param pubkey The user's public key
   * @param store Which store the purchase was from
   * @param options Optional productId / username for account activation
   */
  async verifyPurchaseWithBackend(
    purchaseToken: string,
    pubkey: string,
    store: 'play-store' | 'app-store',
    options?: VerifyStorePurchaseOptions
  ): Promise<boolean> {
    const key = `${store}:${pubkey}:${purchaseToken}`;
    const pending = this.verifying.get(key);
    if (pending) return pending;
    const request = this.verifyAndFinish(purchaseToken, pubkey, store, options);
    this.verifying.set(key, request);
    try {
      return await request;
    } finally {
      this.verifying.delete(key);
    }
  }

  private async verifyAndFinish(
    purchaseToken: string,
    pubkey: string,
    store: 'play-store' | 'app-store',
    options?: VerifyStorePurchaseOptions
  ): Promise<boolean> {
    const url = new URL('api/account/verify-store-purchase', environment.backendUrl).toString();

    this.debug.info('verify', `Verifying ${store} purchase with backend`, {
      url,
      pubkey: pubkey ? `${pubkey.slice(0, 12)}…` : '(missing)',
      productId: options?.productId,
      username: options?.username || undefined,
      token: StoreDebugService.summarizeToken(purchaseToken),
      sendingJws: Boolean(options?.jwsRepresentation),
    });

    try {
      const headers = new Headers({ 'Content-Type': 'application/json' });
      if (store === 'app-store') {
        if (this.accounts.pubkey() !== pubkey) return false;
        const auth = await this.nostr.getNIP98AuthToken({ url, method: 'POST' });
        headers.set('Authorization', `Nostr ${auth}`);
      }
      const response = await fetch(url, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify({
          purchaseToken,
          pubkey,
          store,
          productId: options?.productId,
          username: options?.username || undefined,
          jwsRepresentation: options?.jwsRepresentation,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        this.logger.error('Backend purchase verification failed:', errorData);
        this.debug.error('verify', `Backend verification failed (HTTP ${response.status})`, errorData);
        return false;
      }

      const result = await response.json().catch(() => ({}));
      if (store === 'app-store') {
        const protectedPlan = result.isSandbox === true && result.account?.isSandbox !== true &&
          ['basic', 'premium', 'premium_plus'].includes(result.account?.tier);
        if (result.success !== true || result.store !== store || result.productId !== options?.productId ||
            !result.transactionId || result.account?.pubkey !== pubkey ||
            (!(result.account.expires > Date.now()) && !(protectedPlan && result.account.expires == null))) {
          return false;
        }
        this.accounts.addSubscription(result.account);
        if (protectedPlan && this.accounts.pubkey() === pubkey) {
          this.snackBar.open(
            $localize`:@@iap.testProtected:Test purchase verified. Your current subscription is unchanged.`,
            undefined, { duration: 6000 }
          );
        }
        const request = { transactionId: result.transactionId };
        if (this.isTauriShell()) {
          await this.invokeNativeStore('finish', 'plugin:storekit|finish', { request });
        } else {
          await this.postAppStoreAction('finish', 'finish', request);
        }
      }
      this.debug.success('verify', 'Backend verification succeeded', {
        alreadyProcessed: (result as { alreadyProcessed?: boolean }).alreadyProcessed,
        transactionId: (result as { transactionId?: string }).transactionId,
        tier: (result as { account?: { tier?: string } }).account?.tier,
        expires: (result as { account?: { expires?: number } }).account?.expires,
      });
      return true;
    } catch (error) {
      this.logger.error('Failed to verify purchase with backend:', error);
      this.debug.error('verify', 'Backend verification request threw', error);
      return false;
    }
  }
}
