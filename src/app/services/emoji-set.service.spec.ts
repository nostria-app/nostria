import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DataService } from './data.service';
import { DatabaseService } from './database.service';
import { EmojiSetService } from './emoji-set.service';
import { LoggerService } from './logger.service';
import { NostrService } from './nostr.service';
import { UserDataService } from './user-data.service';

describe('EmojiSetService', () => {
  const pubkey = 'a'.repeat(64);

  function setup() {
    const getEventByPubkeyAndKind = vi.fn<UserDataService['getEventByPubkeyAndKind']>().mockResolvedValue(null);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: DataService, useValue: {} },
        { provide: DatabaseService, useValue: {} },
        { provide: UserDataService, useValue: { getEventByPubkeyAndKind } },
        { provide: NostrService, useValue: {} },
        { provide: LoggerService, useValue: { error: vi.fn() } },
      ],
    });
    return { service: TestBed.inject(EmojiSetService), getEventByPubkeyAndKind };
  }

  it('shares flat and grouped lookups across cards, including missing lists', async () => {
    const { service, getEventByPubkeyAndKind } = setup();
    await Promise.all([service.getUserEmojiSets(pubkey), service.getUserEmojiSetsGrouped(pubkey)]);
    expect(await service.getUserEmojiSetsGrouped(pubkey)).toEqual([]);
    expect(getEventByPubkeyAndKind).toHaveBeenCalledTimes(1);
    service.clearUserCache(pubkey);
    await service.getUserEmojiSets(pubkey);
    expect(getEventByPubkeyAndKind).toHaveBeenCalledTimes(2);
  });

  it('preserves inline emoji priority and resolves each referenced set only once', async () => {
    const { service, getEventByPubkeyAndKind } = setup();
    const address = `30030:${pubkey}:set:one`;
    const ref = ['a', address];
    const event = {
      pubkey, created_at: 100, content: '', kind: 10030, sig: '', id: 'test',
      tags: [ref, ref, ['emoji', 'sun', 'https://example.com/sun.png']],
    };
    getEventByPubkeyAndKind.mockResolvedValue({ event, data: '' });
    const getSet = vi.spyOn(service, 'getEmojiSet').mockResolvedValue({
      id: address, title: 'Set', event, emojis: new Map([['sun', 'other'], ['moon', 'moon']]),
    });
    const flat = await service.getUserEmojiSets(pubkey);
    expect(flat.get('sun')).toBe('https://example.com/sun.png');
    expect(flat.get('moon')).toBe('moon');
    expect((await service.getUserEmojiSetsGrouped(pubkey)).map(group => group.id)).toEqual(['inline', address]);
    expect(await service.getEmojiSetAddressForShortcode(pubkey, 'moon')).toBe(address);
    expect(getEventByPubkeyAndKind).toHaveBeenCalledTimes(1);
    expect(getSet).toHaveBeenCalledExactlyOnceWith(pubkey, 'set:one');
  });
});
