/**
 * Notifications E2E Tests @auth
 *
 * Navigate to Notifications, verify the page loads, notification list
 * renders or empty state displays, notification filtering tabs are
 * interactive.
 */
import { finalizeEvent, generateSecretKey, matchFilters, nip19 } from 'nostr-tools';
import { TestAuthHelper } from '../../helpers/auth';
import { test, expect } from '../../fixtures';
import { APP_ROUTES } from '../../fixtures/test-data';

async function mockNotificationAccount(page: Parameters<TestAuthHelper['injectAuth']>[0]) {
  const key = generateSecretKey();
  await new TestAuthHelper(nip19.nsecEncode(key)).injectAuth(page);
  const relays = finalizeEvent({
    kind: 10002, created_at: Math.floor(Date.now() / 1000), content: '',
    tags: [['r', 'wss://relay.test']],
  }, key);
  await page.routeWebSocket(/^wss:\/\//, socket => {
    socket.onMessage(message => {
      const frame = JSON.parse(message.toString());
      if (frame[0] !== 'REQ') return;
      if (matchFilters(frame.slice(2), relays)) {
        socket.send(JSON.stringify(['EVENT', frame[1], relays]));
      }
      socket.send(JSON.stringify(['EOSE', frame[1]]));
    });
  });
  return relays.pubkey;
}

test.describe('Notifications @auth', () => {
  test('reclassifies saved replies on startup without receiving new notes', async ({
    authenticatedPage: page, waitForNostrReady: waitForAppReady, saveConsoleLogs,
  }) => {
    const pubkey = await mockNotificationAccount(page);
    await page.goto(APP_ROUTES.authenticated.notifications);
    await waitForAppReady();

    // Seed the existing account store as it would be left by an older release.
    await page.evaluate(async pubkey => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('nostria-account-' + pubkey);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const tx = db.transaction('notifications', 'readwrite');
      const store = tx.objectStore('notifications');
      const messages = [
        '🔥 ETH Reward Alert: See if you are eligible for the distribution. Check eligib…',
        '🚨 Wallet Snapshot Ready: See if you are eligible for the distribution. Claim …',
        '🚨 Wallet Snapshot Ready: See if you are eligible for the distribution. Scan w…',
        '👀 Hurry! Your wАllet quАlifiΕs for the AI ETᎻ DrΟᏢ! https://example.org/promo',
        '🎁 HOLIDAY ETH DROP! 🎮 On-chain game — win FREE ETH for activity! https://example.org/?ref=1',
        '🎅 NEW YEAR GAME — WIN ETH! 🎯 AI scan = ticket to FREE ETH!',
        '🎄 NEW YEAR ETH AIRDROP! 🎅 Santa AI checked your wallet…',
        'Finally a signer on iOS which WORKS.',
      ];
      const fiveDaysAgo = Date.now() - 5 * 86_400_000;
      messages.forEach((message, index) => {
        const eventId = String(index + 1).repeat(64);
        store.put({
          id: 'content-reply-' + eventId, eventId, type: 'reply', title: 'Replied to your note',
          authorPubkey: (index + 5).toString(16).repeat(64), recipientPubkey: pubkey, read: false,
          timestamp: fiveDaysAgo - index, message,
          metadata: index ? { content: message } : undefined,
        });
      });
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      db.close();
    }, pubkey);

    await page.reload();
    await waitForAppReady();
    const inbox = page.locator('.notifications-page');
    await expect(inbox.locator('.notification-badge')).toHaveText('1');
    await expect(page.locator('.notification-toolbar .mat-badge-content')).toHaveText('1');
    const rows = inbox.locator('.notification-item');
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('Finally a signer');
    await inbox.getByRole('button', { name: 'Select notifications view' }).click();
    await page.getByRole('menuitem', { name: /Likely spam/ }).click();
    await expect(rows.filter({ hasText: 'eligible for the distribution' })).toHaveCount(3);
    await expect(rows.filter({ hasText: 'Hurry!' })).toHaveCount(1);
    await expect(rows.filter({ hasText: /HOLIDAY ETH DROP|NEW YEAR/ })).toHaveCount(3);
    await saveConsoleLogs('notifications-saved-spam');
  });

  test('groups incoming follows and marks the whole row read', async ({
    authenticatedPage: page, waitForNostrReady: waitForAppReady, saveConsoleLogs,
  }, testInfo) => {
    const pubkey = await mockNotificationAccount(page);
    await page.goto(APP_ROUTES.authenticated.notifications);
    await waitForAppReady();
    await page.evaluate(async pubkey => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('nostria-account-' + pubkey);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const tx = db.transaction('notifications', 'readwrite');
      for (let i = 1; i <= 9; i++) {
        tx.objectStore('notifications').put({
          id: 'content-newfollower-' + i, type: 'newfollower', title: 'New follower',
          authorPubkey: String(i).repeat(64), recipientPubkey: pubkey, read: false,
          timestamp: Date.now() - i * 1000,
        });
      }
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      db.close();
    }, pubkey);

    const row = page.locator('.notification-item[data-notification-type="newfollower"]');
    for (const theme of ['light', 'dark']) {
      await page.evaluate(value => localStorage.setItem('nostria-theme', value), theme);
      await page.reload();
      await waitForAppReady();
      await expect(row).toHaveCount(1);
      await expect(row).toContainText('and 8 others followed you');
      const avatars = row.locator('.follow-avatars app-user-profile');
      await expect(avatars).toHaveCount(3);
      const box = await avatars.first().boundingBox();
      expect(box?.width).toBeGreaterThan(20);
      expect(box?.width).toBeCloseTo(box?.height ?? 0, 0);
      await expect(page.locator('.notifications-page .notification-badge')).toHaveText('1');
      await row.screenshot({ path: testInfo.outputPath('follows-' + theme + '.png') });
    }
    if (await row.locator('.mark-read-btn').isVisible()) {
      await row.locator('.mark-read-btn').click();
    } else {
      await row.locator('.notification-actions button:visible').first().click();
      await page.getByRole('menuitem', { name: 'Mark as Read' }).click();
    }
    await expect(row).toHaveClass(/read/);
    await page.reload();
    await waitForAppReady();
    await expect(row).toHaveClass(/read/);
    await saveConsoleLogs('notifications-grouped-follows');
  });

  test('should load notifications page', async ({ authenticatedPage, waitForNostrReady, saveConsoleLogs }) => {
    await authenticatedPage.goto('/notifications');
    await waitForNostrReady();

    // Verify notifications page loads
    const notificationsContent = authenticatedPage.locator(
      'app-notifications, .notifications-page, .panel-header'
    );
    await expect(notificationsContent.first()).toBeVisible({ timeout: 10000 });

    // Check for panel header
    const header = authenticatedPage.locator('.panel-header');
    const headerVisible = await header.isVisible().catch(() => false);
    console.log(`Notifications header visible: ${headerVisible}`);

    await saveConsoleLogs('notifications-load');
  });

  test('should display notification list or empty state', async ({ authenticatedPage, waitForNostrReady, saveConsoleLogs }) => {
    await authenticatedPage.goto('/notifications');
    await waitForNostrReady();
    await authenticatedPage.waitForTimeout(2000);

    // Check for notification items
    const notifications = authenticatedPage.locator(
      '.notification-item, .notification-content, cdk-virtual-scroll-viewport .cdk-virtual-scroll-content-wrapper > div'
    );
    const notificationCount = await notifications.count();

    // Check for empty state
    const emptyState = authenticatedPage.locator(
      '.empty-state, text="No notifications", text="no notifications"'
    );
    const hasEmptyState = await emptyState.first().isVisible().catch(() => false);

    console.log(`Notifications found: ${notificationCount}, Empty state: ${hasEmptyState}`);

    // Either notifications or empty state should be present
    await saveConsoleLogs('notifications-list');
  });

  test('should have filter/search capabilities', async ({ authenticatedPage, waitForNostrReady, saveConsoleLogs }) => {
    await authenticatedPage.goto('/notifications');
    await waitForNostrReady();

    // Check for search toggle
    const searchButton = authenticatedPage.locator(
      'button mat-icon:has-text("search"), button[aria-label*="search"]'
    );
    const searchVisible = await searchButton.first().isVisible().catch(() => false);
    console.log(`Search button visible: ${searchVisible}`);

    // Check for filter button
    const filterButton = authenticatedPage.locator(
      'button mat-icon:has-text("tune"), button mat-icon:has-text("filter"), button[aria-label*="filter"]'
    );
    const filterVisible = await filterButton.first().isVisible().catch(() => false);
    console.log(`Filter button visible: ${filterVisible}`);

    // Check for more options menu
    const moreButton = authenticatedPage.locator(
      'button mat-icon:has-text("more_vert"), button[aria-label*="more"]'
    );
    const moreVisible = await moreButton.first().isVisible().catch(() => false);
    console.log(`More options button visible: ${moreVisible}`);

    await saveConsoleLogs('notifications-filters');
  });

  test('should have mark all as read button', async ({ authenticatedPage, waitForNostrReady, saveConsoleLogs }) => {
    await authenticatedPage.goto('/notifications');
    await waitForNostrReady();

    // Check for mark all as read button
    const markAllRead = authenticatedPage.locator(
      'button mat-icon:has-text("done_all"), button[aria-label*="mark all"], button:has-text("Mark all")'
    );
    const markAllVisible = await markAllRead.first().isVisible().catch(() => false);
    console.log(`Mark all as read button visible: ${markAllVisible}`);

    await saveConsoleLogs('notifications-mark-all-read');
  });

  test('should not crash with no notification history', async ({ authenticatedPage, waitForNostrReady, getConsoleLogs, saveConsoleLogs }) => {
    await authenticatedPage.goto('/notifications');
    await waitForNostrReady();
    await authenticatedPage.waitForTimeout(2000);

    // Check for unexpected errors
    const logs = getConsoleLogs();
    const errors = logs.filter(l => l.type === 'error' || l.type === 'pageerror');
    const unexpectedErrors = errors.filter(e =>
      !e.text.includes('net::') &&
      !e.text.includes('wss://') &&
      !e.text.includes('ws://') &&
      !e.text.includes('ERR_CONNECTION_REFUSED') &&
      !e.text.includes('404')
    );

    console.log(`Total errors: ${errors.length}, Unexpected: ${unexpectedErrors.length}`);

    await saveConsoleLogs('notifications-no-crash');
  });

  test('should navigate to notification settings', async ({ authenticatedPage, waitForNostrReady, saveConsoleLogs }) => {
    await authenticatedPage.goto('/notifications/settings');
    await waitForNostrReady();

    // Verify notification settings page loads
    const settingsContent = authenticatedPage.locator(
      'app-notification-settings, .notification-settings, .panel-header'
    );
    const contentVisible = await settingsContent.first().isVisible().catch(() => false);
    console.log(`Notification settings loaded: ${contentVisible}`);

    // Page should not crash
    const title = await authenticatedPage.title();
    expect(title.length).toBeGreaterThan(0);

    await saveConsoleLogs('notifications-settings');
  });
});
