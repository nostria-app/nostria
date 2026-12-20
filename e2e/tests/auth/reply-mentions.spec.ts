import { finalizeEvent, generateSecretKey, matchFilters, nip19 } from 'nostr-tools';
import { test, expect } from '../../fixtures';
import { TestAuthHelper } from '../../helpers/auth';
import { HomePage } from '../../pages';

test.describe('Reply mentions @auth', () => {
  test('keeps suggestions selectable in a root reply with the keyboard open', async ({
    authenticatedPage: page, waitForNostrReady: waitForAppReady, isMobile, saveConsoleLogs,
  }) => {
    const key = generateSecretKey();
    const author = generateSecretKey();
    await new TestAuthHelper(nip19.nsecEncode(key)).injectAuth(page);
    const created_at = Math.floor(Date.now() / 1000) - 60;
    const root = finalizeEvent({ kind: 1, created_at, content: 'Reply mention test', tags: [] }, author);
    const events = [
      root,
      finalizeEvent({ kind: 0, created_at, content: '{"name":"renitest"}', tags: [] }, author),
      finalizeEvent({ kind: 3, created_at, content: '', tags: [['p', root.pubkey]] }, key),
      finalizeEvent({ kind: 10002, created_at, content: '', tags: [['r', 'wss://relay.test']] }, key),
    ];
    await page.routeWebSocket(/wss?:\/\//, socket => {
      socket.onMessage(message => {
        const frame = JSON.parse(message.toString());
        if (!Array.isArray(frame)) return;
        if (frame[0] === 'EVENT') socket.send(JSON.stringify(['OK', frame[1].id, true, '']));
        if (frame[0] !== 'REQ') return;
        const [, subscription, ...filters] = frame;
        for (const event of events) {
          if (matchFilters(filters, event)) socket.send(JSON.stringify(['EVENT', subscription, event]));
        }
        socket.send(JSON.stringify(['EOSE', subscription]));
      });
    });
    await page.emulateMedia({ colorScheme: isMobile ? 'dark' : 'light' });
    await page.goto('/f?r=relay.test');
    await waitForAppReady();
    const card = new HomePage(page).noteCards.filter({ hasText: root.content }).first();
    await card.locator('.comment-action').click();
    const editor = page.locator('app-note-editor-dialog');
    const content = editor.locator('.content-textarea');
    await content.focus();
    if (isMobile) {
      // WebKit emulation has no on-screen keyboard. Simulate its reduced, panned viewport.
      await page.evaluate(() => {
        const viewport = window.visualViewport!;
        Object.defineProperties(viewport, {
          height: { value: 360, configurable: true },
          offsetTop: { value: 160, configurable: true },
        });
        viewport.dispatchEvent(new Event('resize'));
      });
    }
    await content.pressSequentially('@reni');
    await expect(content).toHaveText('@reni');
    const suggestion = editor.locator('.mention-item').filter({ hasText: 'renitest' }).first();
    await expect(suggestion).toBeVisible();
    await expect.poll(() => suggestion.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const viewport = window.visualViewport!;
      return rect.top >= viewport.offsetTop && rect.bottom <= viewport.offsetTop + viewport.height
        && element.contains(document.elementFromPoint(rect.left + 12, rect.top + rect.height / 2));
    })).toBe(true);
    if (isMobile) await suggestion.tap();
    else await suggestion.click();
    await expect(content).toContainText('@renitest');
    await expect(suggestion).toHaveCount(0);
    await saveConsoleLogs('reply-mentions');
  });
});
