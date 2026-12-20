import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { expect } from '../../fixtures';
import { test } from '../../fixtures/mock-relay';

test.describe('Feed note height @auth', () => {
  test('uses available phone height and expands the rest of a long note', async ({
    authenticatedPage: page, relayEvents, waitForNostrReady: waitForAppReady, saveConsoleLogs,
  }) => {
    relayEvents.push(finalizeEvent({
      kind: 1, created_at: Math.floor(Date.now() / 1000) - 60, tags: [],
      content: 'Long post demonstration with plenty of words and more text in a single sentence. '.repeat(24),
    }, generateSecretKey()));
    await page.setViewportSize({ width: 390, height: 660 });
    await page.goto('/f?r=relay.test');
    await waitForAppReady();
    const wrapper = page.locator('.main-content-wrapper').filter({ hasText: 'Long post demonstration' }).first();
    const more = page.locator('.main-content-wrapper.collapsed + .show-more-btn').first();
    const nav = page.locator('.mobile-bottom-cube');
    await expect(wrapper).toBeVisible();
    await expect(more).toBeVisible();
    for (const height of [660, 880]) {
      await page.setViewportSize({ width: 390, height });
      await expect.poll(async () => {
        const [bar, button] = await Promise.all([nav.boundingBox(), more.boundingBox()]);
        return bar && button ? Math.round(bar.y - button.y - button.height) : null;
      }).toBe(8);
    }
    const previewHeight = await wrapper.evaluate(el => el.clientHeight);
    await more.click();
    await expect(more).toBeHidden();
    await expect.poll(() => wrapper.evaluate(el => el.clientHeight)).toBeGreaterThan(previewHeight);
    await saveConsoleLogs('note-height');
  });

  test('removes the fade and button when the whole note fits after a resize', async ({
    authenticatedPage: page, relayEvents, waitForNostrReady: waitForAppReady, saveConsoleLogs,
  }) => {
    relayEvents.push(finalizeEvent({
      kind: 1, created_at: Math.floor(Date.now() / 1000) - 60, tags: [],
      content: 'Weekend reading and a few thoughts on local events. '.repeat(10),
    }, generateSecretKey()));
    await page.setViewportSize({ width: 390, height: 640 });
    await page.goto('/f?r=relay.test');
    await waitForAppReady();
    const wrapper = page.locator('.main-content-wrapper.collapsed').first();
    const more = page.locator('.main-content-wrapper.collapsed + .show-more-btn').first();
    await expect(wrapper).toContainText('Weekend reading');
    await expect(more).toBeVisible();
    await page.setViewportSize({ width: 390, height: 960 });
    await expect(more).toBeHidden();
    await expect.poll(() => wrapper.evaluate(el => getComputedStyle(el, '::after').display)).toBe('none');
    await page.setViewportSize({ width: 390, height: 640 });
    await expect(more).toBeVisible();
    await saveConsoleLogs('note-height-fits');
  });
});
