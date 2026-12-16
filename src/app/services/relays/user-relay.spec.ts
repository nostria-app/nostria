import '@angular/compiler';
import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Event } from 'nostr-tools';

import { UserRelayService } from './user-relay';
import { DEFAULT_ACCOUNT_RELAY } from './default-account-relays';
import { DiscoveryRelayService } from './discovery-relay';
import { LoggerService } from '../logger.service';
import { RelaysService } from './relays';
import { RelayPoolService } from './relay-pool';
import { UserRelaysService } from './user-relays';
import { AccountRelayService } from './account-relay';
import { UtilitiesService } from '../utilities.service';

describe('UserRelayService', () => {
  let service: UserRelayService;
  let poolGetMock: ReturnType<typeof vi.fn>;
  let poolQueryMock: ReturnType<typeof vi.fn>;
  let ensureRelaysForPubkeyMock: ReturnType<typeof vi.fn>;
  let refreshUserRelaysMock: ReturnType<typeof vi.fn>;
  let getRelaysForPubkeyMock: ReturnType<typeof vi.fn>;
  let getOptimalRelaysMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    TestBed.resetTestingModule();
    poolGetMock = vi.fn();
    poolQueryMock = vi.fn().mockResolvedValue([]);
    ensureRelaysForPubkeyMock = vi.fn().mockResolvedValue(undefined);
    refreshUserRelaysMock = vi.fn().mockResolvedValue(['wss://user-relay-a', 'wss://user-relay-b']);
    getRelaysForPubkeyMock = vi.fn().mockReturnValue(['wss://user-relay-a', 'wss://user-relay-b']);
    getOptimalRelaysMock = vi.fn((relayUrls: string[], limit?: number) => relayUrls.slice(0, limit ?? relayUrls.length));

    await TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        UserRelayService,
        {
          provide: DiscoveryRelayService,
          useValue: {
            getRelayUrls: vi.fn().mockReturnValue(['wss://discovery-relay']),
          },
        },
        {
          provide: LoggerService,
          useValue: {
            debug: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
          },
        },
        {
          provide: RelaysService,
          useValue: {
            getOptimalRelays: getOptimalRelaysMock,
            getKnownCountCapableRelays: vi.fn((urls: string[]) => urls.filter(url => url.includes('damus') || url.includes('user-relay-a'))),
            getCachedCountCapableRelays: vi.fn().mockReturnValue(['wss://relay.damus.io/']),
            getConnectedRelays: vi.fn().mockReturnValue(['wss://relay.damus.io/', 'wss://relay.primal.net/']),
          },
        },
        {
          provide: RelayPoolService,
          useValue: {
            get: poolGetMock,
            query: poolQueryMock,
            isBacklogged: vi.fn().mockReturnValue(false),
            getQueueLength: vi.fn().mockReturnValue(0),
            getActiveRequestCount: vi.fn().mockReturnValue(0),
          },
        },
        {
          provide: UserRelaysService,
          useValue: {
            ensureRelaysForPubkey: ensureRelaysForPubkeyMock,
            refreshUserRelays: refreshUserRelaysMock,
            getRelaysForPubkey: getRelaysForPubkeyMock,
            isLoadingRelaysForPubkey: vi.fn().mockReturnValue(false),
            clearUserRelaysCache: vi.fn(),
          },
        },
        {
          provide: AccountRelayService,
          useValue: {
            getRelayUrls: vi.fn().mockReturnValue(['wss://account-relay']),
            isInitialized: vi.fn().mockReturnValue(true),
          },
        },
        {
          provide: UtilitiesService,
          useValue: {
            preferredRelays: ['wss://preferred-a', 'wss://preferred-b', 'wss://preferred-c'],
            getUniqueNormalizedRelayUrls: (urls: string[]) => [...new Set(urls)],
          },
        },
      ],
    }).compileComponents();

    service = TestBed.inject(UserRelayService);
  });

  it('skips preferred relay fallback when relay pool is backlogged', async () => {
    const relayPool = TestBed.inject(RelayPoolService) as unknown as {
      isBacklogged: ReturnType<typeof vi.fn>;
    };

    poolGetMock.mockResolvedValue(null);
    relayPool.isBacklogged.mockReturnValue(true);

    const event = await service.getEventByPubkeyAndKindAndTag('author-pubkey', 30023, { key: 'd', value: 'article-id' });

    expect(event).toBeNull();
    expect(poolGetMock).toHaveBeenCalledTimes(1);
  });

  it('caches recent misses for getEventById to avoid repeated relay requests', async () => {
    poolGetMock.mockResolvedValue(null);

    const first = await service.getEventById('author-pubkey', 'event-id');
    const second = await service.getEventById('author-pubkey', 'event-id');

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(ensureRelaysForPubkeyMock).toHaveBeenCalledTimes(1);
    expect(poolGetMock).toHaveBeenCalledTimes(1);
  });

  it('bypasses cached misses for getEventById when requested', async () => {
    poolGetMock.mockResolvedValue(null);

    await service.getEventById('author-pubkey', 'event-id');
    await service.getEventById('author-pubkey', 'event-id', { bypassCache: true });

    expect(ensureRelaysForPubkeyMock).toHaveBeenCalledTimes(2);
    expect(poolGetMock).toHaveBeenCalledTimes(2);
  });

  it('queries the full refreshed relay set when requested', async () => {
    await service.query('author-pubkey', { authors: ['author-pubkey'], kinds: [1] }, { refreshRelays: true, useFullRelaySet: true });

    expect(refreshUserRelaysMock).toHaveBeenCalledTimes(1);
    expect(ensureRelaysForPubkeyMock).not.toHaveBeenCalled();
    expect(getOptimalRelaysMock).not.toHaveBeenCalled();
    expect(poolQueryMock).toHaveBeenCalledWith(['wss://user-relay-a', 'wss://user-relay-b'], { authors: ['author-pubkey'], kinds: [1] });
  });

  it('falls back to account relays when the author has no outbox relays', async () => {
    getRelaysForPubkeyMock.mockReturnValue([]);
    poolQueryMock.mockResolvedValue([]);

    await service.query('author-without-relays', { authors: ['author-without-relays'], kinds: [1] });

    expect(ensureRelaysForPubkeyMock).toHaveBeenCalledWith('author-without-relays');
    expect(poolQueryMock).toHaveBeenCalledWith(
      ['wss://account-relay'],
      { authors: ['author-without-relays'], kinds: [1] }
    );
  });

  it('does not use account fallback when outbox relays are available', async () => {
    getRelaysForPubkeyMock.mockReturnValue(['wss://user-relay-a']);
    poolQueryMock.mockResolvedValue([]);

    await service.query('author-pubkey', { authors: ['author-pubkey'], kinds: [1] });

    expect(poolQueryMock).toHaveBeenCalledWith(
      ['wss://user-relay-a'],
      { authors: ['author-pubkey'], kinds: [1] }
    );
  });

  it('finds article comments across author, account and default relays without duplicates', async () => {
    const article: Event = {
      id: 'revised-article', kind: 30023, pubkey: 'author', tags: [['d', 'udp-nostr']],
      content: '', created_at: 1786662083, sig: '',
    };
    const comment = { ...article, id: 'comment', kind: 1111, tags: [['A', '30023:author:udp-nostr']] };
    poolQueryMock.mockResolvedValue([comment, comment]);

    const page = { kinds: [1111, 1], limit: 20, until: 1786662084 };
    const comments = await service.getAddressableComments(article, page);

    expect(ensureRelaysForPubkeyMock).toHaveBeenCalledWith(article.pubkey);
    expect(poolQueryMock).toHaveBeenCalledWith(
      expect.arrayContaining(['wss://user-relay-a', 'wss://account-relay', DEFAULT_ACCOUNT_RELAY]),
      { ...page, '#A': ['30023:author:udp-nostr'] },
      expect.any(Number),
    );
    expect(comments).toEqual([comment]);
  });

  it('collects COUNT relays from the full author set plus known COUNT-capable relays', async () => {
    getRelaysForPubkeyMock.mockReturnValue(['wss://user-relay-a', 'wss://user-relay-b']);

    const urls = await service.getCountRelayUrls('author-pubkey');

    expect(getOptimalRelaysMock).not.toHaveBeenCalled();
    expect(urls).toContain('wss://user-relay-a');
    expect(urls).toContain('wss://relay.damus.io/');
  });
});
