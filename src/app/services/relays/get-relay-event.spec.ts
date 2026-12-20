import type { Event, SimplePool } from 'nostr-tools';
import { getRelayEvent } from './get-relay-event';

describe('getRelayEvent', () => {
  const urls = ['wss://fast.example', 'wss://slow.example'];
  const id = 'a'.repeat(64);
  const event: Event = {
    id, kind: 1, created_at: 123, pubkey: 'b'.repeat(64), sig: 'c'.repeat(128), tags: [], content: '',
  };

  function setup() {
    const close = vi.fn();
    const pool = {
      subscribe: vi.fn<SimplePool['subscribe']>().mockReturnValue({ close }),
      get: vi.fn<SimplePool['get']>().mockResolvedValue(event),
    };
    const result = getRelayEvent(pool, urls, { ids: [id] }, 3000);
    return { close, result, handlers: pool.subscribe.mock.calls[0][2] };
  }

  it('returns an exact match and releases the subscription without waiting for EOSE', async () => {
    const { handlers, result, close } = setup();
    handlers.onevent?.({ ...event, id: 'd'.repeat(64) });
    handlers.onevent?.(event);
    await expect(result).resolves.toBe(event);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('returns an early miss after all relays finish', async () => {
    const { handlers, result, close } = setup();
    handlers.oneose?.();
    await expect(result).resolves.toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes a stalled subscription on timeout', async () => {
    vi.useFakeTimers();
    try {
      const { result, close } = setup();
      await vi.advanceTimersByTimeAsync(3000);
      await expect(result).resolves.toBeNull();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains newest-event selection for metadata, multiple ids and prefixes', async () => {
    const pool = {
      subscribe: vi.fn<SimplePool['subscribe']>(),
      get: vi.fn<SimplePool['get']>().mockResolvedValue(event),
    };
    for (const filter of [{ kinds: [0] }, { ids: [id, 'b'.repeat(64)] }, { ids: ['abcd'] }]) {
      await expect(getRelayEvent(pool, urls, filter, 3000)).resolves.toBe(event);
    }
    expect(pool.get).toHaveBeenCalledTimes(3);
    expect(pool.subscribe).not.toHaveBeenCalled();
  });
});
