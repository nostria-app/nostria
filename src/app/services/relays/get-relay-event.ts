import type { Event, Filter, SimplePool } from 'nostr-tools';

type ReadPool = Pick<SimplePool, 'get' | 'subscribe'>;

export async function getRelayEvent(
  pool: ReadPool,
  urls: string[],
  filter: Filter,
  maxWait: number,
): Promise<Event | null> {
  // Only a complete NIP-01 id is immutable. Other filters need the newest result across relays.
  const id = filter.ids?.[0];
  if (!id || filter.ids?.length !== 1 || !/^[0-9a-f]{64}$/.test(id)) {
    return pool.get(urls, filter, { maxWait });
  }

  let subscription: ReturnType<ReadPool['subscribe']> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<Event | null>(resolve => {
      timer = setTimeout(() => resolve(null), maxWait);
      subscription = pool.subscribe(urls, { ...filter, limit: 1 }, {
        maxWait,
        onevent: event => {
          if (event.id === id) resolve(event);
        },
        oneose: () => resolve(null),
        onclose: () => resolve(null),
      });
    });
  } finally {
    clearTimeout(timer);
    subscription?.close();
  }
}
