import { type Event, finalizeEvent, generateSecretKey, matchFilters, nip19 } from 'nostr-tools';
import { test as base } from '../fixtures';
import { TestAuthHelper } from '../helpers/auth';

// Use a disposable account and only the events seeded by this test.
export const test = base.extend<{ relayEvents: Event[]; holdFeedOpen: boolean; holdRepliesOpen: boolean }>({
  relayEvents: async ({}, use) => use([]),
  holdFeedOpen: [false, { option: true }],
  holdRepliesOpen: [false, { option: true }],
  authenticatedPage: async ({ page, relayEvents, holdFeedOpen, holdRepliesOpen }, use) => {
    const key = generateSecretKey();
    const auth = new TestAuthHelper(nip19.nsecEncode(key));
    await auth.injectAuth(page);
    relayEvents.push(finalizeEvent({
      kind: 10002, created_at: Math.floor(Date.now() / 1000), content: '',
      tags: [['r', 'wss://relay.test']],
    }, key));
    await page.routeWebSocket(/wss?:\/\//, socket => {
      socket.onMessage(message => {
        const frame = JSON.parse(message.toString());
        if (!Array.isArray(frame)) return;
        if (frame[0] === 'EVENT') socket.send(JSON.stringify(['OK', frame[1].id, true, '']));
        if (frame[0] !== 'REQ') return;
        const [, id, ...filters] = frame;
        for (const event of relayEvents) {
          if (matchFilters(filters, event)) socket.send(JSON.stringify(['EVENT', id, event]));
        }
        if (holdRepliesOpen && filters.some(filter => filter.kinds?.includes(1) && filter['#e'])) return;
        if (holdFeedOpen && filters.some(filter =>
          filter.kinds?.includes(1) && !filter.authors && !filter['#e'] && !filter['#q']
        )) return;
        socket.send(JSON.stringify(['EOSE', id]));
      });
    });
    await use(page);
    await auth.clearAuth(page);
  },
});
