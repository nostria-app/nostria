import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { kinds, type NostrEvent } from 'nostr-tools';
import { BadgeService, isValidBadgeAward } from './badge.service';
import { DataService } from './data.service';
import { DatabaseService } from './database.service';
import { NostrService } from './nostr.service';
import { AccountRelayService } from './relays/account-relay';
import { UserRelayService } from './relays/user-relay';
import { AccountStateService } from './account-state.service';
import { LoggerService } from './logger.service';
import { UtilitiesService } from './utilities.service';

const issuer = 'a'.repeat(64);
const profile = 'b'.repeat(64);
const definitionATag = `${kinds.BadgeDefinition}:${issuer}:verified`;
const awardId = 'c'.repeat(64);

function makeAward(overrides: Partial<NostrEvent> = {}): NostrEvent {
  return {
    id: awardId,
    kind: kinds.BadgeAward,
    pubkey: issuer,
    created_at: 1700000000,
    sig: 'd'.repeat(128),
    content: '',
    tags: [
      ['a', definitionATag],
      ['p', profile],
    ],
    ...overrides,
  };
}

function makeProfileBadges(tags: string[][]): NostrEvent {
  return {
    id: 'e'.repeat(64),
    kind: kinds.ProfileBadges,
    pubkey: profile,
    created_at: 1700000001,
    sig: 'f'.repeat(128),
    content: '',
    tags,
  };
}

describe('isValidBadgeAward (NIP-58)', () => {
  it('accepts only awards issued by the definition author that reference it and award the profile', () => {
    expect(isValidBadgeAward(makeAward(), definitionATag, profile)).toBe(true);
    // Anyone can publish a kind 8 event naming a profile; only the issuer's counts.
    expect(isValidBadgeAward(makeAward({ pubkey: 'e'.repeat(64) }), definitionATag, profile)).toBe(false);
    expect(isValidBadgeAward(makeAward({ tags: [['p', profile]] }), definitionATag, profile)).toBe(false);
    expect(isValidBadgeAward(makeAward({ tags: [['a', definitionATag]] }), definitionATag, profile)).toBe(false);
    expect(isValidBadgeAward(makeAward({ kind: 1 }), definitionATag, profile)).toBe(false);
    expect(isValidBadgeAward(null, definitionATag, profile)).toBe(false);
  });
});

describe('BadgeService accepted badge verification', () => {
  let service: BadgeService;
  const getEventByIdMock = vi.fn();
  const getEventByPubkeyAndKindMock = vi.fn();

  beforeEach(() => {
    getEventByIdMock.mockReset();
    getEventByPubkeyAndKindMock.mockReset();

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: DataService, useValue: { getEventById: getEventByIdMock } },
        {
          provide: DatabaseService,
          useValue: {
            getEventByPubkeyAndKind: getEventByPubkeyAndKindMock,
            saveEvent: vi.fn(),
          },
        },
        { provide: NostrService, useValue: {} },
        { provide: AccountRelayService, useValue: {} },
        { provide: UtilitiesService, useValue: {} },
        { provide: UserRelayService, useValue: {} },
        { provide: LoggerService, useValue: {} },
        { provide: AccountStateService, useValue: { pubkey: () => issuer } },
      ],
    });
    service = TestBed.inject(BadgeService);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function loadCached(tags: string[][]): Promise<void> {
    getEventByPubkeyAndKindMock.mockResolvedValue(makeProfileBadges(tags));
    await service.loadAcceptedBadges(profile);
  }

  it('keeps a badge whose award is issued by the definition author', async () => {
    getEventByIdMock.mockResolvedValue({ event: makeAward() });

    await loadCached([['a', definitionATag], ['e', awardId]]);

    expect(getEventByIdMock).toHaveBeenCalledWith(awardId);
    expect(service.acceptedBadges().map(b => b.id)).toEqual([definitionATag]);
    expect(service.acceptedBadges()[0]).toMatchObject({ kind: String(kinds.BadgeDefinition), eventId: awardId });
  });

  it('drops a badge whose award is forged by a non-issuer', async () => {
    getEventByIdMock.mockResolvedValue({ event: makeAward({ pubkey: 'e'.repeat(64) }) });

    await loadCached([['a', definitionATag], ['e', awardId]]);

    expect(service.acceptedBadges()).toEqual([]);
  });

  it('drops a badge whose award does not reference the badge definition or the profile', async () => {
    getEventByIdMock.mockResolvedValue({ event: makeAward({ tags: [['a', `30009:${issuer}:other`], ['p', profile]] }) });
    await loadCached([['a', definitionATag], ['e', awardId]]);
    expect(service.acceptedBadges()).toEqual([]);

    getEventByIdMock.mockResolvedValue({ event: makeAward({ tags: [['a', definitionATag], ['p', 'f'.repeat(64)]] }) });
    await loadCached([['a', definitionATag], ['e', awardId]]);
    expect(service.acceptedBadges()).toEqual([]);
  });

  it('drops a badge whose award is not found', async () => {
    getEventByIdMock.mockResolvedValue(null);

    await loadCached([['a', definitionATag], ['e', awardId]]);

    expect(service.acceptedBadges()).toEqual([]);
  });

  it('drops a badge with no e-tag without looking anything up', async () => {
    await loadCached([['a', definitionATag]]);

    expect(getEventByIdMock).not.toHaveBeenCalled();
    expect(service.acceptedBadges()).toEqual([]);
  });

  it('keeps a badge when the award lookup throws, since that does not prove it is forged', async () => {
    getEventByIdMock.mockRejectedValue(new Error('relay down'));

    await loadCached([['a', definitionATag], ['e', awardId]]);

    expect(service.acceptedBadges().map(b => b.id)).toEqual([definitionATag]);
  });

  it('keeps a badge when the award lookup does not settle in time', async () => {
    vi.useFakeTimers();
    try {
      getEventByIdMock.mockReturnValue(new Promise(() => undefined));

      const load = loadCached([['a', definitionATag], ['e', awardId]]);
      await vi.advanceTimersByTimeAsync(5000);
      await load;

      expect(service.acceptedBadges().map(b => b.id)).toEqual([definitionATag]);
    } finally {
      vi.useRealTimers();
    }
  });
});
