import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatSnackBar } from '@angular/material/snack-bar';
import { AccountStateService } from '../../services/account-state.service';
import { LoggerService } from '../../services/logger.service';
import { NostrService } from '../../services/nostr.service';
import { PlatformService } from '../../services/platform.service';
import { StoreDebugService } from '../../services/store-debug.service';
import { AppStoreSubscriptionComponent } from './app-store-subscription.component';

describe('App Store plan discovery through Tauri', () => {
  const productId = 'nostria_premium_monthly';
  const plan = { productId, tier: 'premium', billingCycle: 'monthly', kind: 'subscription' };
  const lookup = vi.fn<(payload: unknown) => Promise<unknown>>();
  const request = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal('isTauri', true);
    vi.stubGlobal('__TAURI_INTERNALS__', {
      invoke: async (command: string, payload: unknown) => {
        if (command === 'plugin:storekit|get_products') return lookup(payload);
        return { available: true };
      },
      transformCallback: () => 1,
    });
    vi.stubGlobal('fetch', request);
    request.mockImplementation(async () => Response.json({
      appStore: { configured: true, bundleId: 'app.nostria' }, products: [plan],
    }));
    TestBed.configureTestingModule({
      imports: [AppStoreSubscriptionComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AccountStateService, useValue: {
          canSign: () => true, hasActiveSubscription: signal(false), initialized: signal(false),
        } satisfies Pick<AccountStateService, 'canSign' | 'hasActiveSubscription' | 'initialized'> },
        { provide: NostrService, useValue: {} },
        { provide: MatSnackBar, useValue: {} },
        { provide: LoggerService, useValue: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
        { provide: StoreDebugService, useValue: {
          info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(),
        } satisfies Pick<StoreDebugService, 'info' | 'success' | 'warn' | 'error'> },
      ],
    });
    TestBed.inject(PlatformService).isNativeIOS.set(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  async function render() {
    const fixture = TestBed.createComponent(AppStoreSubscriptionComponent);
    await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false));
    fixture.detectChanges();
    return { component: fixture.componentInstance, element: fixture.nativeElement as HTMLElement };
  }

  it('shows the real price when StoreKit returns empty localized metadata', async () => {
    lookup.mockResolvedValue({
      success: true,
      products: [{ productId, displayName: '', description: '', displayPrice: 'NOK 109.00' }],
    });
    const { element } = await render();
    expect(lookup).toHaveBeenCalledWith({ request: { productIds: [
      'nostria_basic_monthly', productId, 'nostria_premium_plus_monthly',
    ] } });
    expect(element.textContent).toContain('NOK 109.00');
    expect(element.textContent).toContain('Nostria Premium');
    expect(element.textContent).toContain('Subscribe');
  });

  it('keeps the native copy and price after an empty lookup and retry', async () => {
    lookup.mockResolvedValueOnce({ success: true, products: [], storefront: 'NOR' })
      .mockResolvedValueOnce({ success: true, products: [{
        productId, displayName: 'Premium (monthly)', description: 'Storage', displayPrice: 'kr 99',
      }] });
    const { component, element } = await render();
    expect(element.textContent).toContain('IAP-EMPTY-NOR');
    await component.loadPlans();
    expect(component.loadError()).toBe('');
    expect(component.plans()).toMatchObject([{
      productId, displayName: 'Premium (monthly)', description: 'Storage', displayPrice: 'kr 99',
    }]);
  });

  it.each([
    ['IAP-STOREKIT', { success: false, error: 'internal details' }],
    ['IAP-PRICE', { success: true, products: [{ productId, displayPrice: ' ' }] }],
    ['IAP-CATALOG', { success: true, products: [{ productId: 'unknown', displayPrice: '$1' }] }],
  ] as const)('fails closed with %s', async (code, result) => {
    lookup.mockResolvedValue(result);
    const { element } = await render();
    expect(element.textContent).toContain(code);
    expect(element.textContent).not.toContain('internal details');
    expect(element.textContent).not.toContain('Subscribe');
  });

  it('distinguishes a rejected Tauri call from an empty product list', async () => {
    lookup.mockRejectedValue(new Error('internal details'));
    const { element } = await render();
    expect(element.textContent).toContain('IAP-BRIDGE');
    expect(element.textContent).not.toContain('internal details');
  });

  it('requires backend support even when Apple supplies complete product details', async () => {
    lookup.mockResolvedValue({ success: true, products: [{
      productId, displayName: 'Premium', description: 'Storage', displayPrice: '$9.99',
    }] });
    request.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ appStore: { configured: false }, products: [plan] }))
      .mockResolvedValueOnce(Response.json({
        appStore: { configured: true }, products: [{ ...plan, tier: 'basic' }],
      }));
    const { component } = await render();
    expect(component.loadError()).toBe('IAP-API');
    await component.loadPlans();
    expect(component.loadError()).toBe('IAP-CONFIG');
    await component.loadPlans();
    expect(component.loadError()).toBe('IAP-CATALOG');
    expect(component.plans()).toEqual([]);
  });
});
