import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatSnackBar } from '@angular/material/snack-bar';

import { AccountStateService } from './account-state.service';
import { InAppPurchaseService } from './in-app-purchase.service';
import { LoggerService } from './logger.service';
import { NostrService } from './nostr.service';
import { PlatformService } from './platform.service';
import { StoreDebugService } from './store-debug.service';

describe('App Store delivery', () => {
  const pubkey = 'a'.repeat(64);
  const productId = 'nostria_premium_monthly';
  const addSubscription = vi.fn();
  const request = vi.fn<typeof fetch>();
  const postMessage = vi.fn();
  const open = vi.fn<MatSnackBar['open']>();
  let iap: InAppPurchaseService;

  beforeEach(() => {
    vi.stubGlobal('webkit', { messageHandlers: { nostriaStoreKit: { postMessage } } });
    vi.stubGlobal('nostriaStoreKitCallback', undefined);
    vi.stubGlobal('fetch', request);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AccountStateService, useValue: {
          pubkey: signal(pubkey), canSign: () => true,
          addSubscription,
        } },
        { provide: NostrService, useValue: {
          getNIP98AuthToken: vi.fn().mockResolvedValue('signed'),
        } satisfies Pick<NostrService, 'getNIP98AuthToken'> },
        { provide: MatSnackBar, useValue: { open } satisfies Pick<MatSnackBar, 'open'> },
        { provide: LoggerService, useValue: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
        { provide: StoreDebugService, useValue: {
          info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(),
        } satisfies Pick<StoreDebugService, 'info' | 'success' | 'warn' | 'error'> },
      ],
    });
    TestBed.inject(PlatformService).isNativeIOS.set(true);
    iap = TestBed.inject(InAppPurchaseService);
    TestBed.tick();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  function callback(response: object): void {
    (window as unknown as { nostriaStoreKitCallback: (data: object) => void })
      .nostriaStoreKitCallback(response);
  }

  it('binds purchase to the server-compatible UUID and never finishes on cancellation', async () => {
    const purchase = iap.purchaseWithAppStore(productId);
    expect(postMessage).toHaveBeenCalledWith({
      action: 'purchase', productId, appAccountToken: '261c8488-dad6-8da6-b5e2-9253338133e3',
    });
    callback({ success: false, error: 'Purchase cancelled by user' });
    expect((await purchase).success).toBe(false);
    expect(iap.purchasing()).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('does not finish or cache a failed restore even on HTTP 200', async () => {
    request.mockResolvedValue(Response.json({ success: false }));
    const restore = iap.restoreSubscription(pubkey);
    callback({ success: true, action: 'restore', purchases: [{ productId, transactionId: '12' }] });
    expect(await restore).toBe('failed');
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(addSubscription).not.toHaveBeenCalled();
  });

  it('finishes a verified sandbox purchase without replacing a protected plan', async () => {
    const account = { pubkey, tier: 'basic', expires: Date.now() + 60000 };
    request.mockResolvedValue(Response.json({
      success: true, isSandbox: true, store: 'app-store', productId, transactionId: '12', account,
    }));
    postMessage.mockImplementation(({ action }) => callback({ action, success: true }));
    expect(await iap.verifyPurchaseWithBackend('123', pubkey, 'app-store', { productId })).toBe(true);
    expect(addSubscription).toHaveBeenCalledWith(account);
    expect(open).toHaveBeenCalledWith(expect.stringContaining('unchanged'), undefined, expect.anything());
    expect(postMessage).toHaveBeenCalledWith({ action: 'finish', transactionId: '12' });
  });

  it('ignores unrelated products and restores using the signed transaction', async () => {
    const account = { pubkey, tier: 'premium', expires: Date.now() + 60000 };
    request.mockResolvedValue(Response.json({
      success: true, store: 'app-store', productId, transactionId: '12', account,
    }));
    postMessage.mockImplementation(({ action }) => {
      if (action === 'finish') {
        expect(addSubscription).toHaveBeenCalledWith(account);
        callback({ action, success: true });
      }
    });
    const restore = iap.restoreSubscription(pubkey);
    callback({ action: 'restore', success: true, purchases: [
      { productId: 'unknown', transactionId: '1' },
      { productId, transactionId: '12', jwsRepresentation: 'signed.apple.transaction' },
    ] });
    expect(await restore).toBe('active');
    expect(request).toHaveBeenCalledTimes(1);
    const options = request.mock.calls[0][1]!;
    expect(new Headers(options.headers).get('Authorization')).toBe('Nostr signed');
    expect(JSON.parse(String(options.body))).toMatchObject({ purchaseToken: 'signed.apple.transaction' });
    expect(postMessage).toHaveBeenLastCalledWith({ action: 'finish', transactionId: '12' });
  });
});
