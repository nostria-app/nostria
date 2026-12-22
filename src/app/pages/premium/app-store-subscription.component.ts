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
    try {
      const [config, products] = await Promise.all([
        this.iap.getBackendStoreConfig(),
        this.iap.getAppStoreProducts(STORE_PRODUCTS.map(p => p.productId)),
      ]);
      this.plans.set(STORE_PRODUCTS.flatMap(plan => {
        const item = products.find(p => p.productId === plan.productId);
        const supported = config?.appStore.configured && config.products.some(p =>
          p.productId === plan.productId && p.kind === 'subscription' &&
          p.tier === plan.tier && p.billingCycle === plan.billingCycle
        );
        return supported && item?.displayPrice && item.displayName && item.description
          ? [{ ...plan, ...item }] : [];
      }));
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
