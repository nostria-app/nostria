import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Event, kinds, matchFilter } from 'nostr-tools';
import { DatabaseService } from './database.service';
import { IgnoredRelayAuditService } from './ignored-relay-audit.service';
import { ProfileStateFactory } from './profile-state-factory.service';
import { RegionService } from './region.service';
import { UserRelayService } from './relays/user-relay';

describe('Profile timeline refresh', () => {
  const pubkey = 'a'.repeat(64);

  function note(minutesAgo: number, tags: string[][] = []): Event {
    return {
      id: minutesAgo.toString(16).padStart(64, '0'),
      pubkey,
      created_at: 1797404276 - minutesAgo * 60,
      kind: kinds.ShortTextNote,
      content: 'Test note',
      tags,
      sig: '',
    };
  }

  it.each([2, 15])('fills a gap with replies hidden and %i cached notes (#655)', async count => {
    const cached = Array.from({ length: count }, (_, i) => note(i * 60));
    const standalone = note(30, [
      ['p', 'b'.repeat(64), 'wss://relay.ditto.pub'],
      ['p', pubkey, 'wss://relay.ditto.pub'],
      ['proxy', 'https://mastodon.social/users/Tutanota/statuses/117789701007197835', 'activitypub'],
    ]);
    const reply = note(10, [['e', standalone.id, '', 'root']]);
    const events = [cached[0], reply, standalone, ...cached.slice(1)];
    const relay = {
      refreshRelaysForPubkey: async () => {},
      query: async (_, filter) => events.filter(event => matchFilter(filter, event)),
      getEventByPubkeyAndKind: async () => null,
    } satisfies Pick<UserRelayService, 'refreshRelaysForPubkey' | 'query' | 'getEventByPubkeyAndKind'>;
    const database = {
      getEventsByPubkey: async () => cached,
      saveEvents: async () => {},
    } satisfies Pick<DatabaseService, 'getEventsByPubkey' | 'saveEvents'>;
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: UserRelayService, useValue: relay },
        { provide: DatabaseService, useValue: database },
        { provide: IgnoredRelayAuditService, useValue: {} },
        { provide: RegionService, useValue: {} },
      ],
    });
    const state = TestBed.inject(ProfileStateFactory).create();
    try {
      state.setCurrentProfilePubkey(pubkey);
      TestBed.tick();
      await vi.waitFor(() => expect(state.isInitiallyLoading()).toBe(false));

      const topIds = () => state.displayedTimeline().slice(0, 3).map(record => record.event.id);
      expect(topIds()).toEqual([cached[0].id, standalone.id, cached[1].id]);
      state.updateTimelineFilter({ showReplies: true });
      expect(topIds()).toEqual([cached[0].id, reply.id, standalone.id]);
    } finally {
      state.reset();
      state.destroy();
    }
  });
});
