import { finalizeEvent, matchFilters, nip19, verifyEvent, type Event } from 'nostr-tools';
import { test, expect } from '../../fixtures';
import { TestAuthHelper } from '../../helpers/auth';
import type { ScheduledPost } from '../../../src/app/services/scheduled-posts.service';

test.describe('Scheduled posts @auth @smoke', () => {
  test.afterEach(async ({ saveConsoleLogs }) => { await saveConsoleLogs('scheduled-posts'); });
  test('signs locally, persists, cancels, and delivers overdue posts on restart', async ({
    authenticatedPage: page, waitForNostrReady: waitForAppReady,
  }) => {
    const published: Event[] = [];
    const { auth } = TestAuthHelper.fromEnvOrGenerate();
    await auth.injectAuth(page);
    await page.addInitScript(() => {
      const settings = JSON.parse(localStorage.getItem('nostria-settings') ?? '{}');
      localStorage.setItem('nostria-settings', JSON.stringify({
        ...settings, noteEditorNewExperience: false, imageCacheEnabled: false,
      }));
    });
    const decoded = nip19.decode(auth.nsec);
    if (decoded.type !== 'nsec') throw new Error('Invalid test key');
    const relayList = finalizeEvent({ kind: 10002, content: '',
      created_at: Math.floor(Date.now() / 1000), tags: [['r', 'wss://relay.test']] }, decoded.data);
    const picture = 'http://localhost:4200/icons/icon-128x128.png';
    const profile = finalizeEvent({ kind: 0, created_at: relayList.created_at, tags: [],
      content: JSON.stringify({ name: 'Scheduled Author', picture }) }, decoded.data);
    const server = 'https://media.test';
    const mediaList = finalizeEvent({ kind: 10063, created_at: relayList.created_at, content: '',
      tags: [['server', server]] }, decoded.data);
    const photoUrl = server + '/replacement.png';
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    await page.route('**/api/ImageOptimizeProxy**', route =>
      route.fulfill({ path: 'public/icons/icon-128x128.png', contentType: 'image/png' }));
    await page.route(server + '/**', route => {
      const request = route.request();
      if (request.method() === 'GET') return route.fulfill({ contentType: 'image/png', body: png });
      return route.fulfill({ json: { url: photoUrl, type: 'image/png', size: png.length,
        uploaded: relayList.created_at, sha256: request.headers()['x-sha-256'] } });
    });
    await page.routeWebSocket(/wss?:\/\//, socket => {
      socket.onMessage(message => {
        const frame = JSON.parse(message.toString());
        if (frame[0] === 'REQ') {
          for (const event of [profile, relayList, mediaList]) {
            if (matchFilters(frame.slice(2), event)) socket.send(JSON.stringify(['EVENT', frame[1], event]));
          }
          socket.send(JSON.stringify(['EOSE', frame[1]]));
        }
        if (frame[0] === 'EVENT') {
          published.push(frame[1]);
          socket.send(JSON.stringify(['OK', frame[1].id, true, '']));
        }
      });
    });
    await page.goto('/');
    await waitForAppReady();
    await page.locator('button.command-palette-button').click();
    const palette = page.locator('.command-palette-container');
    await palette.locator('input').fill('Create Note');
    await palette.locator('mat-list-item').filter({ hasText: 'Create Note' }).click();
    const editor = page.locator('app-note-editor-dialog');
    await expect(editor).toBeVisible();
    await expect(editor.locator('textarea.content-textarea')).toHaveCount(0);
    await expect(editor.getByRole('textbox', { name: 'Note content' }))
      .toHaveAttribute('contenteditable', 'plaintext-only');
    await expect(editor.locator('.schedule-options')).toHaveCount(0);
    const content = 'Device-local scheduled post regression\nSecond line';
    await editor.locator('.content-textarea').fill('Device-local scheduled post regression');
    await editor.locator('.content-textarea').press('End');
    await editor.locator('.content-textarea').press('Enter');
    await page.keyboard.insertText('Second line');
    const scheduleButton = editor.getByRole('button', { name: 'Schedule post', exact: true });
    await expect(scheduleButton).toHaveAttribute('aria-pressed', 'false');
    await expect(editor.locator('.schedule-button + button mat-icon')).toHaveText('settings');
    await scheduleButton.click();
    await expect(scheduleButton).toHaveAttribute('aria-pressed', 'true');
    const dateInput = editor.getByRole('textbox', { name: 'Date', exact: true });
    const timeInput = editor.getByRole('combobox', { name: 'Time', exact: true });
    const initialDate = await dateInput.inputValue();
    const initialTime = await timeInput.inputValue();
    const initialAge = await page.evaluate(({ date, time }) =>
      Date.now() - new Date(`${date} ${time}`).getTime(), { date: initialDate, time: initialTime });
    expect(-initialAge).toBeGreaterThan(3_590_000);
    expect(-initialAge).toBeLessThanOrEqual(4_500_000);
    const schedule = editor.getByRole('button', { name: 'Schedule', exact: true });
    await dateInput.fill('1/1/2000');
    await dateInput.press('Tab');
    await expect(schedule).toBeDisabled();
    await expect(editor.getByText('Choose a future time and sign the post again.')).toBeVisible();
    await dateInput.fill(initialDate);
    await dateInput.press('Tab');
    await expect(schedule).toBeEnabled();
    await expect.poll(async () => {
      const input = await editor.locator('.content-textarea').boundingBox();
      const panel = await editor.locator('.schedule-options').boundingBox();
      return !!input && !!panel && panel.y >= input.y + input.height;
    }).toBe(true);
    await scheduleButton.click();
    await expect(editor.locator('.schedule-options')).toHaveCount(0);
    await editor.locator('.schedule-button + button').click();
    await expect(editor.getByText('New Editor Experience', { exact: true })).toHaveCount(0);
    await editor.locator('.close-advanced-options').click();
    await expect(editor.locator('.content-textarea')).toHaveText(content);
    await scheduleButton.click();
    await expect(dateInput).toHaveValue(initialDate);
    await expect(timeInput).toHaveValue(initialTime);
    await editor.getByRole('button', { name: 'Post in 1 hour' }).click();
    await expect(editor.getByRole('timer')).toContainText(/1 hr/);
    await editor.getByRole('button', { name: 'Post a week from now' }).click();
    const week = new Date();
    week.setDate(week.getDate() + 7);
    await expect(dateInput).toHaveValue(week.toLocaleDateString('en-US'));
    await editor.getByRole('button', { name: 'Post tomorrow, same time' }).click();
    const date = new Date(Date.now() + 86_400_000);
    await expect(dateInput).toHaveValue(date.toLocaleDateString('en-US'));
    date.setHours(23, 45, 0, 0);
    await timeInput.fill('11:45 PM');
    await timeInput.press('Tab');
    await dateInput.fill(date.toLocaleDateString('en-US'));
    await dateInput.press('Tab');
    await expect(timeInput).toHaveValue('11:45 PM');
    await editor.locator('.schedule-options mat-datepicker-toggle button').click();
    await expect(page.locator('mat-calendar')).toBeVisible();
    await page.locator('mat-calendar .mat-calendar-body-active').click();
    await expect(page.locator('mat-calendar')).toBeHidden();
    await expect(timeInput).toHaveValue('11:45 PM');
    await editor.locator('.schedule-options mat-timepicker-toggle button').click();
    await expect(page.locator('.mat-timepicker-panel')).toBeVisible();
    await page.getByRole('option', { name: '11:45 PM', exact: true }).click();
    await expect(page.locator('.mat-timepicker-panel')).toBeHidden();
    await scheduleButton.click();
    await scheduleButton.click();
    await expect(dateInput).toHaveValue(date.toLocaleDateString('en-US'));
    await expect(timeInput).toHaveValue('11:45 PM');
    await editor.locator('.mobile-actions-trigger').click();
    await page.getByRole('menuitem', { name: 'Scheduled posts', exact: true }).click();
    const manager = editor.locator('app-scheduled-posts-panel');
    await expect(manager).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await expect(editor.locator('.content-textarea')).toHaveCount(0);
    await expect(editor.getByRole('button', { name: 'Schedule', exact: true })).toHaveCount(0);
    await page.keyboard.press('Alt+Enter');
    await expect(manager).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(manager).toHaveCount(0);
    await expect(editor.locator('.content-textarea')).toHaveText(content);
    await expect(dateInput).toHaveValue(date.toLocaleDateString('en-US'));
    await expect(timeInput).toHaveValue('11:45 PM');
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
    await page.screenshot({ path: 'test-results/screenshots/scheduled-composer-light.png', animations: 'disabled' });
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.screenshot({ path: 'test-results/screenshots/scheduled-composer-dark.png', animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(scheduleButton).toBeInViewport();
    await expect(editor.locator('.schedule-button + button')).toBeInViewport();
    await expect(editor.getByRole('button', { name: 'Schedule', exact: true })).toBeInViewport();
    await page.screenshot({ path: 'test-results/screenshots/scheduled-composer-mobile-dark.png', animations: 'disabled' });
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
    await page.screenshot({ path: 'test-results/screenshots/scheduled-composer-mobile-light.png', animations: 'disabled' });
    await page.setViewportSize({ width: 1280, height: 720 });
    await editor.getByRole('button', { name: 'Schedule', exact: true }).click();
    await expect(editor).toBeHidden({ timeout: 20000 });

    const readPosts = () => page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('nostria-scheduled-posts', 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        return await new Promise<ScheduledPost[]>((resolve, reject) => {
          const request = db.transaction('posts').objectStore('posts').getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      } finally { db.close(); }
    });
    const stored = await readPosts();
    expect(stored).toHaveLength(1);
    const signed = stored[0].events[0];
    expect(signed.content).toBe(content);
    expect(signed.created_at).toBe(date.getTime() / 1000);
    expect(verifyEvent(signed)).toBe(true);
    expect(published.some(event => event.id === signed.id)).toBe(false);

    await page.reload();
    await waitForAppReady();
    await page.locator('button.command-palette-button').click();
    await palette.locator('input').fill('Scheduled posts');
    await palette.locator('mat-list-item').filter({ hasText: 'Scheduled posts' }).click();
    await expect(editor).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await expect(manager.getByText(content, { exact: true })).toBeVisible();
    const marked = manager.locator('.has-posts');
    await expect(marked).toHaveCount(1);
    await expect(marked.locator('small')).toHaveText('1');
    await manager.getByRole('button', { name: 'Next month' }).click();
    await expect(marked).toHaveCount(0);
    await manager.getByRole('button', { name: 'Previous month' }).click();
    await expect(marked).toHaveCount(1);
    await manager.getByRole('button', { name: 'Today', exact: true }).click();
    await expect(manager.getByText('No posts scheduled for this date.')).toBeVisible();
    await manager.getByRole('button', { name: /All dates/ }).click();
    await expect(manager.getByText(content, { exact: true })).toBeVisible();
    await manager.locator('summary').click();
    await expect(manager.locator('app-user-profile .user-avatar')).toBeVisible();
    await expect(manager.locator('app-user-profile')).toContainText('Scheduled Author');
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
    await page.screenshot({ path: 'test-results/screenshots/scheduled-manager-light.png', animations: 'disabled' });
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.screenshot({ path: 'test-results/screenshots/scheduled-manager-dark.png', animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(editor.locator('.back-from-overlay')).toBeInViewport();
    await expect(manager.getByRole('button', { name: 'Cancel post', exact: true })).toBeInViewport();
    await page.screenshot({ path: 'test-results/screenshots/scheduled-manager-mobile-dark.png', animations: 'disabled' });
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
    await page.screenshot({ path: 'test-results/screenshots/scheduled-manager-mobile-light.png', animations: 'disabled' });
    await manager.locator('summary').click();
    await marked.click();
    await manager.getByRole('button', { name: 'Use this date' }).click();
    await expect(editor.locator('.content-textarea')).toBeVisible();
    await expect(dateInput).toHaveValue(date.toLocaleDateString('en-US'));
    await editor.locator('.schedule-options mat-datepicker-toggle button').click();
    await expect(page.locator('mat-calendar .scheduled-post-day')).toHaveCount(1);
    await page.locator('mat-calendar .scheduled-post-day').click();
    await editor.locator('.schedule-heading button').click();
    await expect(manager.getByText(content, { exact: true })).toBeVisible();
    await manager.getByRole('button', { name: 'Pause', exact: true }).click();
    await expect(manager.getByText('Paused', { exact: true })).toBeVisible();
    await manager.getByRole('button', { name: 'Reschedule', exact: true }).click();
    const save = manager.getByRole('button', { name: 'Sign and reschedule' });
    await expect(save).toBeDisabled();
    await timeInput.fill('11:15 PM');
    await timeInput.press('Tab');
    await save.click();
    await expect(save).toBeHidden();
    await expect(manager.locator('article time')).toContainText('11:15 PM');
    await expect(manager.getByText('Paused', { exact: true })).toBeVisible();
    await manager.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect(manager.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    await expect(manager.getByText(content, { exact: true })).toBeVisible();
    expect(published.some(event => event.content === content)).toBe(false);
    const edit = manager.getByRole('button', { name: 'Edit', exact: true });
    const editing = editor.filter({ hasText: 'Edit scheduled post' });
    await edit.click();
    await editing.locator('.content-textarea').fill('Updated text');
    await editing.locator('input[type="file"]').setInputFiles({
      name: 'replacement.png', mimeType: 'image/png', buffer: png,
    });
    await expect(editing.locator('.media-thumbnail')).toHaveCount(1);
    await editing.getByRole('button', { name: 'Sign and save' }).click();
    await expect(editing).toBeHidden();
    const [updated] = await readPosts();
    expect(updated.events[0].content).toContain('Updated text');
    expect(updated.events[0].content).toContain(photoUrl);
    expect(updated.events[0].tags.some(tag => tag[0] === 'imeta' && tag.includes('url ' + photoUrl))).toBe(true);
    expect(verifyEvent(updated.events[0])).toBe(true);
    expect(published.some(event => event.id === updated.id)).toBe(false);
    await manager.getByRole('button', { name: 'Cancel post', exact: true }).click();
    await manager.getByRole('button', { name: 'Confirm cancellation' }).click();
    await expect(marked).toHaveCount(0);
    await manager.getByRole('button', { name: /All dates/ }).click();
    await expect(manager.getByText('No scheduled posts on this device.')).toBeVisible();
    expect(published.some(event => event.id === signed.id)).toBe(false);

    await page.setViewportSize({ width: 1280, height: 720 });

    const restore = (record: ScheduledPost) => page.evaluate(async post => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('nostria-scheduled-posts', 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const tx = db.transaction('posts', 'readwrite');
        tx.objectStore('posts').put(post);
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } finally { db.close(); }
    }, record);

    const attachment = ['imeta', 'url ' + picture, 'm image/png', 'dim 128x128', 'alt Cover'];
    const media = finalizeEvent({ kind: 20, created_at: signed.created_at, content: 'Original caption',
      tags: [['title', 'Photo story'], attachment, ['imeta', 'url ' + picture + '?second', 'm image/png']] }, decoded.data);
    const companion = finalizeEvent({ kind: 1, created_at: signed.created_at, content: 'Original wrapper',
      tags: [['q', media.id, '', auth.pubkey]] }, decoded.data);
    await restore({ ...stored[0], id: media.id, events: [media, companion], paused: true,
      relayUrls: [stored[0].relayUrls[0], stored[0].relayUrls[0]] });
    await manager.getByRole('button', { name: 'Refresh' }).click();
    await edit.click();
    await expect(editing.locator('.media-thumbnail')).toHaveCount(2);
    await page.screenshot({ path: 'test-results/screenshots/scheduled-editor-light.png', animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.screenshot({ path: 'test-results/screenshots/scheduled-editor-mobile-dark.png', animations: 'disabled' });
    await page.setViewportSize({ width: 1280, height: 720 });
    await editing.locator('.remove-media-btn').last().click();
    await editing.locator('.content-textarea').fill('Discard this');
    await editing.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(editing).toBeHidden();
    expect((await readPosts())[0].events.map(event => event.id)).toEqual([media.id, companion.id]);
    await edit.click();
    await expect(editing.locator('.content-textarea')).toHaveText('Original caption');
    await expect(editing.locator('.media-thumbnail')).toHaveCount(2);
    await editing.locator('.remove-media-btn').last().click();
    await editing.locator('.content-textarea').fill('Updated caption #scheduled');
    await editing.getByRole('button', { name: 'Sign and save' }).click();
    await expect(editing).toBeHidden();
    await expect(manager.getByText('Updated caption #scheduled')).toBeVisible();
    const edited = await readPosts();
    expect(edited).toHaveLength(1);
    expect(edited[0].paused).toBe(true);
    const [photo, wrapper] = edited[0].events;
    expect(photo.id).not.toBe(media.id);
    expect(photo.tags.filter(tag => tag[0] === 'imeta')).toEqual([attachment]);
    expect(photo.tags).toContainEqual(['t', 'scheduled']);
    expect(wrapper.tags).toContainEqual(['q', photo.id, '', auth.pubkey]);
    expect(wrapper.content).toContain(nip19.neventEncode({ id: photo.id, author: auth.pubkey, kind: 20 }));
    expect(edited[0].events.every(event => event.created_at === signed.created_at && verifyEvent(event))).toBe(true);
    expect(published.some(event => event.id === photo.id || event.id === wrapper.id)).toBe(false);
    await manager.getByRole('button', { name: 'Cancel post', exact: true }).click();
    await manager.getByRole('button', { name: 'Confirm cancellation' }).click();
    await expect(manager.locator('article')).toHaveCount(0);

    // Restore the signed record to model an app closed before its scheduled delivery.
    await restore(stored[0]);
    await page.clock.install({ time: date.getTime() + 60_000 });
    await page.reload();
    await waitForAppReady();
    await expect.poll(() => published.filter(event => event.id === signed.id).length).toBe(1);
    expect(published.find(event => event.id === signed.id)).toEqual(
      JSON.parse(JSON.stringify(signed)));
    await page.locator('button.command-palette-button').click();
    await palette.locator('input').fill('Scheduled posts');
    await palette.locator('mat-list-item').filter({ hasText: 'Scheduled posts' }).click();
    await expect(manager.getByText('No scheduled posts on this device.')).toBeVisible();
  });
});
