import { finalizeEvent, generateSecretKey, matchFilters, nip19, verifyEvent, type Event } from 'nostr-tools';
import { test, expect } from '../../fixtures';
import { HomePage } from '../../pages';
import { TestAuthHelper } from '../../helpers/auth';

test.describe('Note interactions @auth', () => {
  test('previews video, reacts, and sends an image reply', async ({
    authenticatedPage: page, waitForNostrReady: waitForAppReady, saveConsoleLogs, isMobile,
  }) => {
    const key = generateSecretKey();
    await new TestAuthHelper(nip19.nsecEncode(key)).injectAuth(page);
    const created_at = Math.floor(Date.now() / 1000) - 60;
    const video = 'https://www.youtube.com/watch?feature=share&v=dQw4w9WgXcQ';
    const note = finalizeEvent({ kind: 1, created_at, content: video, tags: [] }, generateSecretKey());
    const media = 'https://media.test';
    const events = [
      note,
      finalizeEvent({ kind: 10002, created_at, content: '', tags: [['r', 'wss://relay.test']] }, key),
      finalizeEvent({ kind: 10063, created_at, content: '', tags: [['server', media]] }, key),
    ];
    const published: Event[] = [];
    await page.routeWebSocket(/wss?:\/\//, socket => {
      socket.onMessage(message => {
        const frame = JSON.parse(message.toString());
        if (!Array.isArray(frame)) return;
        const [type, payload, ...filters] = frame;
        if (type === 'REQ') {
          for (const event of events) {
            if (matchFilters(filters, event)) socket.send(JSON.stringify(['EVENT', payload, event]));
          }
          socket.send(JSON.stringify(['EOSE', payload]));
        } else if (type === 'EVENT') {
          if (!events.some(event => event.id === payload.id)) {
            events.push(payload);
            published.push(payload);
          }
          socket.send(JSON.stringify(['OK', payload.id, true, '']));
        }
      });
    });
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const url = media + '/photo.png';
    await page.route(media + '/**', route => {
      const request = route.request();
      if (request.method() === 'GET') return route.fulfill({ contentType: 'image/png', body: png });
      return route.fulfill({ json: { url, type: 'image/png', size: png.length, uploaded: created_at,
        sha256: request.headers()['x-sha-256'] } });
    });
    await page.route('https://img.youtube.com/**', route =>
      route.fulfill({ contentType: 'image/png', body: png }));
    await page.route('https://www.youtube.com/iframe_api', route => route.fulfill({
      contentType: 'text/javascript',
      body: `
        window.YT = { Player: class {
          constructor(iframe, { events }) {
            this.frame = iframe;
            this.events = events;
            events.onReady({ target: this });
          }
          playVideo() {
            this.frame.title = 'Playing';
            this.frame.addEventListener('reject-video', () => this.events.onError({ data: 150 }));
          }
          destroy() {}
        }};
        window.onYouTubeIframeAPIReady();
      `,
    }));
    await page.route('https://www.youtube.com/embed/**', route => route.fulfill({ body: '' }));
    await page.emulateMedia({ colorScheme: isMobile ? 'dark' : 'light' });
    await page.goto('/f?r=relay.test');
    await waitForAppReady();
    const card = new HomePage(page).noteCards.filter({ has: page.locator('.youtube-container') }).first();
    const preview = card.locator('.youtube-preview');
    await expect(preview).toBeVisible();
    const thumbnail = card.locator('.youtube-container > img');
    await expect(thumbnail)
      .toHaveAttribute('src', 'https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
    await expect(card.locator('.youtube-container iframe')).toHaveCount(0);
    await expect(thumbnail).toHaveJSProperty('naturalWidth', 1);
    await preview.click();
    await expect(card.locator('.youtube-container iframe'))
      .toHaveAttribute('src', /youtube\.com\/embed\/dQw4w9WgXcQ\?/);
    await expect(card.locator('.youtube-container iframe')).not.toHaveAttribute('src', /autoplay=1/);
    await expect(card.locator('a.preview-link:not(.youtube-sign-in)')).toHaveAttribute('href', video);
    const player = card.locator('.youtube-container iframe');
    const embed = new URL((await player.getAttribute('src'))!);
    expect(embed.searchParams.get('origin')).toBe(new URL(page.url()).origin);
    await expect(player).toHaveAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    await expect(player).toHaveAttribute('title', 'Playing');
    await player.evaluate(frame => frame.setAttribute('data-before-sign-in', 'true'));
    await player.dispatchEvent('youtubeSignInClosed');
    await expect(player).not.toHaveAttribute('data-before-sign-in', 'true');
    await expect(player).toHaveAttribute('title', 'Playing');
    await player.dispatchEvent('reject-video');
    const fallback = card.locator('.youtube-fallback a');
    await expect(fallback).toHaveAttribute('href', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    await expect(fallback).toHaveAttribute('target', '_blank');
    await card.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(player).toHaveAttribute('title', 'Playing');

    const like = card.locator('.reaction-button-trigger');
    if (isMobile) await like.tap();
    else await like.click();
    await expect.poll(() => published.filter(event => event.kind === 7)).toHaveLength(1);
    const reaction = published.find(event => event.kind === 7)!;
    expect(verifyEvent(reaction)).toBe(true);
    expect(reaction.tags).toContainEqual(['e', note.id]);

    await expect(page.locator('.desktop-quick-reaction-menu')).toHaveCount(0);
    const replyButton = card.locator('.comment-action');
    await replyButton.dispatchEvent('pointerdown', { pointerType: 'touch' });
    await replyButton.dispatchEvent('pointercancel', { pointerType: 'touch' });
    if (isMobile) await replyButton.tap();
    else await replyButton.click();
    const editor = page.locator('app-note-editor-dialog');
    await editor.locator('.content-textarea').fill('Image reply');
    const add = editor.locator('.plus-button');
    if (isMobile) await add.tap();
    else await add.click();
    const upload = page.getByRole('menuitem', { name: /Upload media/ });
    const [picker] = await Promise.all([
      page.waitForEvent('filechooser'),
      isMobile ? upload.tap() : upload.click(),
    ]);
    await picker.setFiles({ name: 'photo.png', mimeType: 'image/png', buffer: png });
    await expect(editor.locator('.pending-upload')).toBeVisible();
    const publish = editor.locator('.publish-button');
    if (isMobile) await publish.tap();
    else await publish.click();
    await expect.poll(() => published.filter(event => event.kind === 1)).toHaveLength(1);
    const reply = published.find(event => event.kind === 1)!;
    expect(verifyEvent(reply)).toBe(true);
    expect(reply.tags.some(tag => tag[0] === 'e' && tag[1] === note.id)).toBe(true);
    expect(reply.content).toContain(url);
    expect(reply.content).toContain('Image reply');
    expect(reply.tags.some(tag => tag[0] === 'imeta' && tag.includes('url ' + url))).toBe(true);
    await saveConsoleLogs('note-interactions');
  });
});
