import { finalizeEvent, generateSecretKey, matchFilters, nip19, verifyEvent, type Event } from 'nostr-tools';
import { test, expect } from '../../fixtures';
import { TestAuthHelper } from '../../helpers/auth';

test.describe('Brainstorm activation @auth @network', () => {
  // Keep the challenge and signed login inside the HTTP mock on production builds too.
  test.use({ serviceWorkers: 'block' });

  test('signs a session challenge and publishes the current scoring relay', async ({
    authenticatedPage: page, waitForNostrReady: waitForAppReady, saveConsoleLogs,
  }) => {
    const key = generateSecretKey();
    await new TestAuthHelper(nip19.nsecEncode(key)).injectAuth(page);
    const relayList = finalizeEvent({
      kind: 10002, created_at: Math.floor(Date.now() / 1000), content: '',
      tags: [['r', 'wss://relay.test']],
    }, key);
    const published: Event[] = [];
    await page.routeWebSocket(/wss?:\/\//, socket => {
      socket.onMessage(message => {
        const frame = JSON.parse(message.toString());
        if (!Array.isArray(frame)) return;
        const [type, payload, ...filters] = frame;
        if (type === 'REQ') {
          if (matchFilters(filters, relayList)) socket.send(JSON.stringify(['EVENT', payload, relayList]));
          socket.send(JSON.stringify(['EOSE', payload]));
        } else if (type === 'EVENT') {
          if (payload.kind === 10040) published.push(payload);
          socket.send(JSON.stringify(['OK', payload.id, true, '']));
        }
      });
    });

    const challenge = 'ab'.repeat(32);
    const setup = ['30382:rank', '30382:followers'].map(metric =>
      [metric, 'a'.repeat(64), 'wss://scores.brainstorm.world']);
    const logins: Event[] = [];
    const requests: string[] = [];
    await page.route('https://api.brainstorm.world/**', route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === `/authChallenge/${relayList.pubkey}`) {
        return route.fulfill({ json: { data: { challenge } } });
      }
      if (path === `/authChallenge/${relayList.pubkey}/verify`) {
        logins.push(request.postDataJSON().signed_event);
        return route.fulfill({ json: { data: { token: 'test-session' } } });
      }
      if (path === `/setup/${relayList.pubkey}`) return route.fulfill({ json: setup });
      if (request.headers()['authorization'] === 'Bearer test-session') {
        requests.push(`${request.method()} ${path}`);
        return route.fulfill({ json: { data: { status: 'success' } } });
      }
      return route.fulfill({ status: 401 });
    });

    await page.goto('/settings/web-of-trust');
    await waitForAppReady();
    const action = page.locator('.service-card').filter({ hasText: 'Brainstorm' }).locator('button');
    await action.click();
    await expect(action).toContainText('Activated');
    await expect.poll(() => requests).toContain('POST /user/graperank');
    expect(logins).toHaveLength(1);
    expect(verifyEvent(logins[0])).toBe(true);
    expect(logins[0]).toMatchObject({ kind: 22242, pubkey: relayList.pubkey, content: '' });
    expect(logins[0].tags).toEqual(expect.arrayContaining([['t', 'brainstorm_login'], ['challenge', challenge]]));
    expect(verifyEvent(published[0])).toBe(true);
    expect(published[0].tags).toEqual(expect.arrayContaining(setup));
    await saveConsoleLogs('brainstorm-activation');
  });
});
