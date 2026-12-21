import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Event, kinds } from 'nostr-tools';
import { NostrRecord } from '../interfaces';
import { Cache } from './cache';
import { DataService } from './data.service';
import { DatabaseService } from './database.service';
import { LoggerService } from './logger.service';
import { PerformanceMetricsService } from './performance-metrics.service';
import { AccountRelayService } from './relays/account-relay';
import { DiscoveryRelayService } from './relays/discovery-relay';
import { RelayPoolService } from './relays/relay-pool';
import { RelaysService } from './relays/relays';
import { SharedRelayService } from './relays/shared-relay';
import { UserRelayService } from './relays/user-relay';
import { UtilitiesService } from './utilities.service';

describe('DataService profile lookup', () => {
  const alice = 'a'.repeat(64);
  const bob = 'b'.repeat(64);
  const metadata = (pubkey: string, id: string, time: number): Event => ({
    pubkey, id: id.repeat(64), created_at: time, kind: kinds.Metadata,
    tags: [], content: '{}', sig: '0'.repeat(128),
  });

  function setup() {
    const records = new Map<string, NostrRecord>();
    const get = vi.fn<SharedRelayService['get']>();
    const getEventsByPubkeyAndKind = vi.fn<DatabaseService['getEventsByPubkeyAndKind']>();
    const saveEvent = vi.fn<DatabaseService['saveEvent']>();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        DataService,
        { provide: DatabaseService, useValue: { getEventsByPubkeyAndKind, init: vi.fn(), saveEvent } },
        { provide: Cache, useValue: {
          get: (key: string) => records.get(key),
          set: (key: string, value: NostrRecord) => records.set(key, value),
          getEntry: () => ({ timestamp: Date.now() }),
        } },
        { provide: UtilitiesService, useValue: {
          toRecord: (event: Event) => ({ event, data: {} }),
        } satisfies Pick<UtilitiesService, 'toRecord'> },
        { provide: LoggerService, useValue: { warn: vi.fn(), debug: vi.fn() } },
        { provide: PerformanceMetricsService, useValue: {
          incrementCounter: vi.fn(), startTimer: vi.fn(), endTimer: vi.fn(),
        } },
        { provide: SharedRelayService, useValue: { get } },
        ...[AccountRelayService, DiscoveryRelayService, UserRelayService, RelayPoolService, RelaysService]
          .map(provide => ({ provide, useValue: {} })),
      ],
    });
    return { data: TestBed.inject(DataService), getEventsByPubkeyAndKind, get, saveEvent };
  }

  it('groups concurrent authors, resolves metadata ties and serves repeats from memory', async () => {
    const { data, getEventsByPubkeyAndKind, get } = setup();
    const newest = metadata(alice, '1', 120);
    const other = metadata(bob, '2', 90);
    getEventsByPubkeyAndKind.mockResolvedValue([
      metadata(alice, '3', 120), newest, other, metadata(alice, '0', 119),
    ]);

    const [a, b, duplicate] = await Promise.all([
      data.getProfile(alice), data.getProfile(bob), data.getProfile(alice),
    ]);
    expect(a?.event).toEqual(newest);
    expect(b?.event).toEqual(other);
    expect(duplicate).toBe(a);
    expect(await data.getProfile(alice)).toBe(a);
    expect(getEventsByPubkeyAndKind).toHaveBeenCalledExactlyOnceWith([alice, bob], kinds.Metadata);
    expect(get).not.toHaveBeenCalled();
  });

  it('falls back to the author relay on a failed read without blocking on persistence', async () => {
    const { data, getEventsByPubkeyAndKind, get, saveEvent } = setup();
    const event = metadata(alice, '1', 120);
    getEventsByPubkeyAndKind.mockRejectedValue(new Error('storage unavailable'));
    get.mockResolvedValue(event);
    saveEvent.mockReturnValue(new Promise(() => {}));

    expect((await data.getProfile(alice))?.event).toEqual(event);
    expect(get).toHaveBeenCalledExactlyOnceWith(alice, { authors: [alice], kinds: [kinds.Metadata] });
    expect(saveEvent).toHaveBeenCalledExactlyOnceWith(event);
  });
});
