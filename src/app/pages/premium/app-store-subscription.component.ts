import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { Router } from '@angular/router';

import { AccountStateService } from '../../services/account-state.service';
import {
  AppStoreProductDetails,
  InAppPurchaseService,
  STORE_PRODUCTS,
  StoreProduct,
} from '../../services/in-app-purchase.service';

// Only the monthly subscriptions are listed in App Store Connect.
const applePlans = STORE_PRODUCTS.filter(plan => plan.billingCycle === 'monthly');
const fallbackDetails = {
  basic: { name: 'Nostria Basic', storage: '1 GB' },
  premium: { name: 'Nostria Premium', storage: '5 GB' },
  premium_plus: { name: 'Nostria Premium+', storage: '50 GB' },
};

@Component({
  selector: 'app-store-subscription',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatButtonModule, MatCardModule, MatProgressSpinnerModule],
  templateUrl: './app-store-subscription.component.html',
  styles: `
    :host { display: block; max-width: 36rem; margin: auto; padding: 1rem; }
    mat-card { margin-block: 1rem; }
    mat-card-actions, footer { display: flex; flex-wrap: wrap; gap: .5rem; }
    footer { justify-content: space-between; margin-top: 1rem; }
    a { color: var(--mat-sys-primary); }
    .price { font: var(--mat-sys-title-large); }
  `,
})
export class AppStoreSubscriptionComponent {
  private readonly router = inject(Router);
  private readonly accounts = inject(AccountStateService);
  readonly iap = inject(InAppPurchaseService);
  readonly signedIn = computed(() => this.accounts.canSign());
  readonly active = this.accounts.hasActiveSubscription;
  readonly plans = signal<(StoreProduct & AppStoreProductDetails)[]>([]);
  readonly loadError = signal('');
  readonly loading = signal(false);
  readonly busy = signal(false);
  readonly message = signal('');
  readonly period = {
    monthly: $localize`:@@iap.monthly:Monthly`,
    quarterly: $localize`:@@iap.quarterly:Every 3 months`,
    yearly: $localize`:@@iap.yearly:Yearly`,
  };

  constructor() {
    if (!this.active()) void this.loadPlans();
  }

  async loadPlans(): Promise<void> {
    this.loading.set(true);
    this.loadError.set('');
    this.plans.set([]);
    try {
      const [config, lookup] = await Promise.all([
        this.iap.getBackendStoreConfig(),
        this.iap.getAppStoreProducts(applePlans.map(p => p.productId)),
      ]);
      if (!config?.appStore?.configured || !Array.isArray(config.products)) {
        this.loadError.set(config ? 'IAP-CONFIG' : 'IAP-API');
        return;
      }
      if (lookup.errorCode) {
        this.loadError.set(lookup.errorCode);
        return;
      }
      let issue = 'IAP-CATALOG';
      const plans = applePlans.flatMap(plan => {
        const item = lookup.products.find(p => p.productId === plan.productId);
        if (!item || !config.products.some(p =>
          p.productId === plan.productId && p.kind === 'subscription' &&
          p.tier === plan.tier && p.billingCycle === plan.billingCycle
        )) return [];
        if (!item.displayPrice?.trim()) {
          issue = 'IAP-PRICE';
          return [];
        }

        // StoreKit can return a priced product with empty localized metadata.
        const fallback = fallbackDetails[plan.tier];
        return [{
          ...plan,
          displayPrice: item.displayPrice,
          displayName: item.displayName?.trim() || fallback.name,
          description: item.description?.trim() ||
            `@nostria.app · ${fallback.storage} ${$localize`:@@home.backup.description:Cloud storage`}`,
        }];
      });
      this.plans.set(plans);
      if (!plans.length) this.loadError.set(issue);
    } finally {
      this.loading.set(false);
    }
  }

  async checkout(productId?: string): Promise<void> {
    if (this.busy() || !this.signedIn()) return;
    const pubkey = this.accounts.pubkey();
    this.busy.set(true);
    this.message.set('');
    try {
      if (productId) {
        const purchase = await this.iap.purchaseWithAppStore(productId);
        if (purchase.error === 'Purchase cancelled by user') return;
        if (purchase.error?.includes('pending approval')) {
          this.message.set($localize`:@@iap.pending:Waiting for purchase approval.`);
          return;
        }
        if (!purchase.success || !purchase.purchaseToken ||
            !await this.iap.verifyPurchaseWithBackend(purchase.purchaseToken, pubkey, 'app-store', { productId })) {
          this.message.set($localize`:@@iap.failed:Subscription not confirmed. If you were charged, restore purchases with the original account.`);
          return;
        }
      } else {
        const restored = await this.iap.restoreSubscription(pubkey);
        if (restored !== 'active') {
          this.message.set(restored === 'empty'
            ? $localize`:@@iap.empty:No active App Store subscription found.`
            : $localize`:@@iap.restoreFailed:Could not restore purchases. Check your account and try again.`);
          return;
        }
      }
      if (this.accounts.pubkey() === pubkey) await this.router.navigate(['/premium']);
    } finally {
      this.busy.set(false);
    }
  }
}
