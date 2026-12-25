import { finalizeEvent, generateSecretKey, matchFilters, nip19 } from 'nostr-tools';
import { TestAuthHelper } from '../../helpers/auth';
import { test, expect } from '../../fixtures';

test.describe('App Store subscriptions @auth', () => {
  test.use({ serviceWorkers: 'block' });

  for (const [flow, isSandbox] of [
    ['upgrade', false], ['renew', false], ['upgrade', true], ['renew', true],
  ] as const) {
    test(`${flow} uses StoreKit and restores verified ${isSandbox ? 'sandbox' : 'paid'} access`, async ({
      authenticatedPage: page, waitForNostrReady: waitForAppReady, saveConsoleLogs,
    }, testInfo) => {
      const key = generateSecretKey();
      await new TestAuthHelper(nip19.nsecEncode(key)).injectAuth(page);
      // NIP-65 relay list prevents the new-account setup redirect during checkout.
      const relays = finalizeEvent({
        kind: 10002, created_at: Math.floor(Date.now() / 1000), content: '',
        tags: [['r', 'wss://relay.test']],
      }, key);
      await page.routeWebSocket(/^wss:\/\//, socket => {
        socket.onMessage(message => {
          const [type, id, ...filters] = JSON.parse(message.toString());
          if (type !== 'REQ') return;
          if (matchFilters(filters, relays)) socket.send(JSON.stringify(['EVENT', id, relays]));
          socket.send(JSON.stringify(['EOSE', id]));
        });
      });
      const productId = 'nostria_premium_monthly';
      const theme = flow === 'upgrade' ? 'light' : 'dark';
      await page.setViewportSize({ width: 430, height: 932 });
      await page.addInitScript(({ productId, theme }) => {
        localStorage.setItem('nostria-theme', theme);
        const shell = window as typeof window & {
          nostriaStoreKitCallback: (value: object) => void;
          storeActions: string[];
        };
        shell.storeActions = [];
        Object.assign(window, {
          __NOSTRIA_NATIVE_IOS__: true,
          webkit: { messageHandlers: { nostriaStoreKit: {
            postMessage: ({ action }: { action: string }) => {
              shell.storeActions.push(action);
              const product = {
                productId, displayName: 'Nostria Premium', description: 'Username and storage',
                displayPrice: 'NOK 109.00',
              };
              const purchases = [{ productId, jwsRepresentation: 'apple.test.jws', transactionId: '123' }];
              queueMicrotask(() => shell.nostriaStoreKitCallback({
                action, success: true, products: [product], purchases, ...purchases[0],
              }));
            },
          } } },
        });
      }, { productId, theme });
      await page.route('**/api/store/config', route => route.fulfill({ json: {
        appStore: { configured: true },
        products: [{ productId, tier: 'premium', billingCycle: 'monthly', kind: 'subscription' }],
      } }));
      let account: { pubkey: string; expires: number; tier: string; isSandbox: boolean } | undefined;
      await page.route('**/api/account', route => route.fulfill({ json: account ?? {} }));
      const history = { tier: 'premium', billingCycle: 'monthly', priceCents: 0 };
      await page.route('**/api/account/subscription-history?*', route => route.fulfill({
        json: isSandbox ? [{ ...history, paymentId: '1', isSandbox, purchaseDate: Date.now() }] : [],
      }));
      await page.route('**/api/payment/history?*', route => route.fulfill({
        json: isSandbox ? [{ ...history, id: '1', status: 'sandbox', created: Date.now() }] : [],
      }));
      await page.route('**/api/account/verify-store-purchase', async route => {
        const request = route.request();
        const body = request.postDataJSON();
        expect(request.headers()['authorization']).toMatch(/^Nostr /);
        expect(body).toMatchObject({ productId, purchaseToken: 'apple.test.jws', store: 'app-store' });
        account = {
          pubkey: body.pubkey, expires: Date.now() + 86400000 * (isSandbox ? 1 : 31),
          tier: 'premium', isSandbox,
        };
        await route.fulfill({ json: {
          success: true, transactionId: '123', productId, store: 'app-store', isSandbox,
          account,
        } });
      });
      await page.goto(`/premium/${flow}`);
      await waitForAppReady();
      const checkout = page.locator('app-store-subscription');
      await expect(checkout).toContainText('NOK 109.00');
      await expect(checkout).not.toContainText(/Lightning|Pay in Browser|\$9.99/);
      await expect(checkout.getByRole('button', { name: 'Restore Purchases' })).toBeEnabled();
      await checkout.screenshot({ path: testInfo.outputPath(`subscription-${theme}.png`) });
      const buy = flow === 'upgrade';
      await checkout.getByRole('button', { name: buy ? 'Subscribe' : 'Restore Purchases', exact: true }).click();
      await expect(page).toHaveURL(/\/premium$/);
      expect(account?.pubkey).toBe(relays.pubkey);
      await expect(page.locator('app-accounts .subscription-card')).toContainText('Active');
      const card = page.locator('app-accounts .subscription-card');
      await expect(card.getByText('Test subscription')).toHaveCount(isSandbox ? 1 : 0);
      if (isSandbox) {
        await expect(card).not.toContainText('0 days remaining');
        await card.screenshot({ path: testInfo.outputPath(`sandbox-${theme}.png`) });
        const historyCard = page.locator('app-accounts .history-card');
        await expect(historyCard.getByText('Test subscription')).toBeVisible();
        await historyCard.getByRole('tab', { name: 'Payments' }).click();
        await expect(historyCard.locator('.history-item-meta')).toHaveText('Test subscription');
      }
      await expect(page.locator('app-accounts')).toContainText('Manage Subscriptions');
      await expect(page.locator('a[href*="nostria.app/premium"]')).toHaveCount(0);
      expect(await page.evaluate(() => (window as unknown as { storeActions: string[] }).storeActions))
        .toEqual(['getproducts', buy ? 'purchase' : 'restore', 'finish']);
      await saveConsoleLogs(`store-${flow}`);
    });
  }
});
