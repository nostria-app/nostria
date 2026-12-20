import { finalizeEvent, generateSecretKey, matchFilters, nip19 } from 'nostr-tools';
import { test, expect } from '../../fixtures';

test.describe('Event View @public @network', () => {
  const author = generateSecretKey();
  const created_at = Math.floor(Date.now() / 1000) - 60;
  const relay = 'wss://thread.test';
  const root = finalizeEvent({ kind: 1, created_at, content: 'Thread root fixture', tags: [] }, author);
  const reply = finalizeEvent({
    kind: 1, created_at: created_at + 1, content: 'Thread reply fixture',
    tags: [['e', root.id, relay, 'root', root.pubkey], ['p', root.pubkey]],
  }, generateSecretKey());
  const urls = [
    'https://nostria.app/news', 'https://hotel.example/rooms', 'https://events.example/meetup',
    'https://offline.example/schedule', 'https://social.example/join', 'https://podcast.example/latest',
  ];
  const links = finalizeEvent({
    kind: 1, created_at, content: ['Weekend reading', ...urls].join('\n'), tags: [],
  }, author);
  const metadata = finalizeEvent({
    kind: 0, created_at, content: '{"name":"threadtester"}', tags: [],
  }, author);

  test.beforeEach(async ({ page }) => {
    await page.routeWebSocket(/wss?:\/\//, socket => {
      socket.onMessage(message => {
        const frame = JSON.parse(message.toString());
        if (!Array.isArray(frame) || frame[0] !== 'REQ') return;
        const [, subscription, ...filters] = frame;
        const direct = filters.some(filter => filter.ids?.length === 1);
        for (const event of [root, reply, metadata, links]) {
          if (direct && new URL(socket.url()).hostname !== 'thread.test') continue;
          if (matchFilters(filters, event)) socket.send(JSON.stringify(['EVENT', subscription, event]));
        }
        // Exact ids must render even if a relay never sends EOSE.
        if (!direct) socket.send(JSON.stringify(['EOSE', subscription]));
      });
    });
  });

  test('renders the requested event, its author and replies', async ({
    page, waitForNostrReady: waitForAppReady, captureScreenshot, saveConsoleLogs,
  }) => {
    const nevent = nip19.neventEncode({ id: root.id, relays: [relay] });
    await page.goto(`/e/${nevent}`);
    await waitForAppReady();
    const main = page.locator('#main-event');
    await expect(main).toContainText(root.content);
    await expect(main).toContainText('threadtester');
    await expect(page.locator('.threaded-reply').filter({ hasText: reply.content }).first()).toBeVisible();
    await captureScreenshot('event-view');
    await saveConsoleLogs('event-view-loaded');
  });

  test('loads the parent of a direct reply via its relay hint', async ({
    page, waitForNostrReady: waitForAppReady, saveConsoleLogs,
  }) => {
    const nevent = nip19.neventEncode({ id: reply.id, relays: [relay] });
    await page.goto(`/e/${nevent}`);
    await waitForAppReady();
    await expect(page.locator('#main-event')).toContainText(reply.content);
    await expect(page.locator('.parent-events')).toContainText(root.content);
    await saveConsoleLogs('event-view-parent');
  });

  test('keeps multiple previews in a single scrollable row when metadata is slow or missing', async ({
    page, waitForNostrReady: waitForAppReady, isMobile, saveConsoleLogs,
  }) => {
    const main = page.locator('#main-event');
    const strip = main.locator('.preview-strip');
    const cards = strip.getByRole('link');
    let firstCardReady = false;
    await page.emulateMedia({ colorScheme: isMobile ? 'dark' : 'light' });
    await page.route('https://metadata.nostria.app/og**', async route => {
      const url = new URL(route.request().url()).searchParams.get('url');
      if (url === urls[3]) {
        // A slow host must not keep the other cards in a loading state.
        await cards.first().getByText('Nostria news').waitFor({ timeout: 5000 }).catch(() => {});
        firstCardReady = await cards.first().getByText('Nostria news').isVisible();
        return route.fulfill({ status: 503 });
      }
      if (url === urls[0]) {
        return route.fulfill({ json: { title: 'Nostria news', image: 'https://art.example/cover.jpg' } });
      }
      if (url === urls[1]) {
        return route.fulfill({ json: { title: 'Hotel Atlantis', image: 'https://art.example/broken.jpg' } });
      }
      return route.fulfill({ json: { title: 'Local events this weekend' } });
    });
    await page.route('https://art.example/cover.jpg', route => route.fulfill({ path: 'public/assets/nostria-social.jpg' }));
    await page.route('https://art.example/broken.jpg', route => route.fulfill({ status: 404 }));

    const nevent = nip19.neventEncode({ id: links.id, relays: [relay] });
    await page.goto(`/e/${nevent}`);
    await waitForAppReady();
    await expect(cards).toHaveCount(urls.length);
    await expect(cards.first()).toContainText('Nostria news');
    await expect.poll(() => cards.first().locator('img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
    await expect(cards.nth(1)).toContainText('Hotel Atlantis');
    await expect(cards.nth(1).locator('img')).toHaveCount(0);
    await expect(main.locator('app-note-content')).toHaveText('Weekend reading');
    await expect(cards.nth(3)).toHaveAttribute('aria-busy', 'false');
    expect(firstCardReady).toBe(true);
    await expect(cards.nth(3)).toHaveAttribute('href', urls[3]);
    await expect(cards.nth(3)).toContainText('offline.example');
    const size = await strip.evaluate(el => ({
      width: el.clientWidth, total: el.scrollWidth, height: el.clientHeight,
    }));
    expect(size.total).toBeGreaterThan(size.width);
    expect(size.height).toBeLessThan(200);
    await strip.screenshot({ path: `test-results/screenshots/preview-strip-${isMobile ? 'mobile' : 'desktop'}.png` });
    const row = main.locator('app-social-preview-list');
    const previous = row.getByRole('button', { name: 'Previous', exact: true });
    const next = row.getByRole('button', { name: 'Next', exact: true });
    await expect(previous).toBeHidden();
    await expect(next).toBeHidden();
    if (!isMobile) {
      const threadUrl = page.url();
      await strip.hover();
      await expect(previous).toBeHidden();
      await next.click();
      const step = await strip.evaluate(el => {
        const [first, second] = el.querySelectorAll('li');
        return second.offsetLeft - first.offsetLeft;
      });
      const position = () => strip.evaluate(el => el.scrollLeft);
      await expect.poll(position).toBeCloseTo(step, 0);
      await expect(previous).toBeVisible();
      await expect(next).toBeVisible();
      await row.screenshot({ path: 'test-results/screenshots/preview-strip-hover.png' });
      await previous.click();
      await expect.poll(position).toBe(0);
      await expect(previous).toBeHidden();
      await page.mouse.move(0, 0);
      await expect(next).toBeHidden();

      // Observe clicks at capture time, like the native external-link handler.
      await strip.evaluate(el => {
        el.dataset['clicks'] = '0';
        document.addEventListener('click', event => {
          if (!event.composedPath().includes(el)) return;
          event.preventDefault();
          el.dataset['clicks'] = String(Number(el.dataset['clicks']) + 1);
        }, true);
      });
      const rect = (await strip.boundingBox())!;
      const drag = async (from: number, to: number) => {
        await page.mouse.move(rect.x + from, rect.y + 55);
        await page.mouse.down();
        await page.mouse.move(rect.x + to, rect.y + 55, { steps: 8 });
        await page.mouse.up();
      };
      await drag(210, 35);
      await expect.poll(position).toBeCloseTo(step, 0);
      await drag(40, 220);
      await expect.poll(position).toBe(0);
      await drag(210, 195);
      await expect(strip).toHaveAttribute('data-clicks', '0');
      await drag(210, 208);
      await expect(strip).toHaveAttribute('data-clicks', '1');
      await expect(page).toHaveURL(threadUrl);
    }

    await cards.first().focus();
    for (let i = 1; i < urls.length; i++) {
      await page.keyboard.press('ArrowRight');
      await expect(cards.nth(i)).toBeFocused();
    }
    await expect(cards.last()).toBeInViewport({ ratio: 0.9 });
    await expect(cards.last()).toHaveAttribute('href', urls.at(-1)!);
    if (!isMobile) {
      await strip.hover();
      await expect(previous).toBeVisible();
      await expect(next).toBeHidden();
    }
    await page.keyboard.press('Home');
    await expect(cards.first()).toBeFocused();
    await page.keyboard.press('End');
    await expect(cards.last()).toBeFocused();
    await saveConsoleLogs('preview-strip');
  });
});
