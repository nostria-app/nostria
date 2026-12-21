import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { Event } from 'nostr-tools';
import { DatabaseService } from '../../../services/database.service';
import { LoggerService } from '../../../services/logger.service';
import { AccountRelayService } from '../../../services/relays/account-relay';
import { SharedRelayService } from '../../../services/relays/shared-relay';
import { RepostService } from '../../../services/repost.service';
import { TrustService } from '../../../services/trust.service';
import { ListColumnComponent } from './list-column.component';

describe('ListColumnComponent', () => {
  const list = { dTag: 'local', title: 'Local', pubkeys: ['a'.repeat(64)] };

  function note(i: number): Event {
    return { id: String(i), created_at: 100 - i, pubkey: list.pubkeys[0], content: '', sig: '', kind: 1, tags: [] };
  }

  function setup() {
    const read = vi.fn<DatabaseService['getEventsByPubkeyAndKind']>().mockResolvedValue([]);
    const authored = vi.fn<SharedRelayService['getMany']>().mockResolvedValue([]);
    const mentioned = vi.fn<AccountRelayService['getMany']>().mockResolvedValue([]);
    TestBed.configureTestingModule({
      imports: [ListColumnComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DatabaseService, useValue: { getEventsByPubkeyAndKind: read } },
        { provide: SharedRelayService, useValue: { getMany: authored } },
        { provide: AccountRelayService, useValue: { getMany: mentioned } },
        { provide: RepostService, useValue: { isRepostEvent: () => false } },
        { provide: TrustService, useValue: {} },
        { provide: LoggerService, useValue: { debug: vi.fn(), error: vi.fn() } },
      ],
    }).overrideComponent(ListColumnComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(ListColumnComponent);
    fixture.componentRef.setInput('listData', list);
    fixture.componentRef.setInput('filterKinds', [1]);
    return { fixture, column: fixture.componentInstance, read, authored, mentioned };
  }

  it('displays cached rows early and drops late relay batches after membership changes', async () => {
    const { fixture, column, read, authored } = setup();
    let finish!: (events: Event[]) => void;
    const slow = new Promise<Event[]>(resolve => { finish = resolve; });
    read.mockResolvedValueOnce([note(1)]).mockResolvedValueOnce([note(2)]);
    authored.mockReturnValueOnce(slow);
    fixture.detectChanges();
    await vi.waitFor(() => expect(authored).toHaveBeenCalledOnce());
    expect(column.displayedEvents()).toEqual([note(1)]);
    expect(column.isLoading()).toBe(true);

    fixture.componentRef.setInput('listData', { ...list, pubkeys: ['b'.repeat(64)] });
    fixture.detectChanges();
    await vi.waitFor(() => expect(column.isLoading()).toBe(false));
    expect(authored).toHaveBeenCalledTimes(2);
    finish([note(0)]);
    await fixture.whenStable();
    expect(column.displayedEvents()).toEqual([note(2)]);
  });

  it('limits the DOM to one additional page even when a relay returns many mentions', async () => {
    const { fixture, column, mentioned } = setup();
    fixture.componentRef.setInput('mentionedMode', true);
    mentioned.mockResolvedValueOnce(Array.from({ length: 10 }, (_, i) => note(i)))
      .mockResolvedValueOnce(Array.from({ length: 50 }, (_, i) => note(i + 10)));
    fixture.detectChanges();
    await vi.waitFor(() => expect(column.isLoading()).toBe(false));
    column.loadMore();
    column.loadMore();
    await vi.waitFor(() => expect(column.isLoadingMore()).toBe(false));
    expect(column.displayedEvents()).toHaveLength(20);
    column.loadMore();
    expect(column.displayedEvents()).toHaveLength(30);
    expect(mentioned).toHaveBeenCalledTimes(2);
  });
});
