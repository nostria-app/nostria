import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { expect } from '../../fixtures';
import { test } from '../../fixtures/mock-relay';

test.describe('Relay feed rendering @auth @network', () => {
  test.use({ holdFeedOpen: true });

  test('shows ordered unique notes before EOSE and paginates in the feed scrollport', async ({
    authenticatedPage: page, relayEvents, waitForNostrReady: waitForAppReady, saveConsoleLogs,
  }) => {
    const author = generateSecretKey();
    const now = Math.floor(Date.now() / 1000);
    const notes = Array.from({ length: 24 }, (_, i) => finalizeEvent({
      kind: 1, created_at: now - i - 1, tags: [], content: `Timeline entry number ${i}.`,
    }, author));
    relayEvents.push(notes[0], ...notes.slice().reverse());
    await page.goto('/f?r=relay.test');
    await waitForAppReady();
    const rows = page.locator('app-relay-column app-event[data-feed-event-id]');
    await expect(rows.first()).toContainText(notes[0].content, { timeout: 3000 });
    await expect(page.locator('.column-skeleton-items')).toBeHidden();
    await expect(rows).toHaveCount(10);
    await expect(rows.nth(1)).toHaveAttribute('data-feed-event-id', notes[1].id);

    const feed = page.locator('.columns-container');
    await feed.evaluate(el => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }));
    await expect(rows).toHaveCount(20);
    await expect(rows.nth(10)).toContainText(notes[10].content);
    await page.locator('.scroll-to-top-btn').click();
    await expect.poll(() => feed.evaluate(el => el.scrollTop)).toBeLessThan(2);
    await page.locator('.relay-actions button').filter({ hasText: 'refresh' }).click();
    await expect(page.locator('.relay-actions mat-spinner')).toBeVisible();
    await expect(rows.first()).toContainText(notes[0].content);
    await expect(rows).toHaveCount(20);
    await saveConsoleLogs('feed-rendering');
  });
});

test.describe('Feed engagement @auth @network', () => {
  test.use({ holdRepliesOpen: true });

  test('shows the profile and likes while reply subscriptions are still open', async ({
    authenticatedPage: page, relayEvents, waitForNostrReady: waitForAppReady, saveConsoleLogs,
  }) => {
    const author = generateSecretKey();
    const now = Math.floor(Date.now() / 1000);
    const note = finalizeEvent({ kind: 1, created_at: now, tags: [], content: 'New post' }, author);
    relayEvents.push(note, finalizeEvent({
      kind: 0, created_at: now, tags: [], content: JSON.stringify({ name: 'Iris' }),
    }, author));
    for (let i = 0; i < 3; i++) {
      relayEvents.push(finalizeEvent({
        kind: 7, created_at: now, tags: [['e', note.id], ['p', note.pubkey]], content: '+',
      }, generateSecretKey()));
    }
    await page.goto('/f?r=relay.test');
    await waitForAppReady();
    const row = page.locator('app-relay-column app-event[data-feed-event-id]').first();
    await expect(row).toContainText('Iris');
    await expect(row.locator('.like-action .action-count')).toHaveText('3');
    await saveConsoleLogs('feed-engagement');
  });
});
