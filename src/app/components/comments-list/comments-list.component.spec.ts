import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { Event } from 'nostr-tools';
import { AccountStateService } from '../../services/account-state.service';
import { DataService } from '../../services/data.service';
import { EventService } from '../../services/event';
import { LayoutService } from '../../services/layout.service';
import { SharedRelayService } from '../../services/relays/shared-relay';
import { UserRelayService } from '../../services/relays/user-relay';
import { CommentsListComponent } from './comments-list.component';

describe('CommentsListComponent for signed-out article readers', () => {
  const article: Event = {
    id: 'article', kind: 30023, pubkey: 'author', tags: [['d', 'udp-nostr']],
    content: '', created_at: 1786662000, sig: '',
  };
  const address = '30023:author:udp-nostr';
  const comment: Event = {
    id: 'comment', kind: 1111, pubkey: 'reader', created_at: 1786662083, sig: '',
    content: 'The DPI table is awesome, thanks!',
    tags: [
      ['A', address], ['E', article.id], ['K', '30023'], ['P', article.pubkey],
      ['a', address], ['e', article.id], ['k', '30023'], ['p', article.pubkey],
    ],
  };

  function setup() {
    const getAddressableComments = vi.fn<UserRelayService['getAddressableComments']>();
    const showLoginDialog = vi.fn<LayoutService['showLoginDialog']>();
    TestBed.configureTestingModule({
      imports: [CommentsListComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AccountStateService, useValue: { pubkey: signal('') } },
        { provide: DataService, useValue: {
          toRecord: event => ({ event, data: null }),
        } satisfies Pick<DataService, 'toRecord'> },
        { provide: EventService, useValue: {} },
        { provide: LayoutService, useValue: { showLoginDialog } },
        { provide: SharedRelayService, useValue: {} },
        { provide: UserRelayService, useValue: { getAddressableComments } },
      ],
    }).overrideComponent(CommentsListComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(CommentsListComponent);
    fixture.componentRef.setInput('event', article);
    fixture.detectChanges();
    return { component: fixture.componentInstance, getAddressableComments, showLoginDialog };
  }

  it('threads a reply under the public comment and requires login only for posting', async () => {
    const { component, getAddressableComments, showLoginDialog } = setup();
    const reply = {
      ...comment, id: 'reply', created_at: comment.created_at + 1,
      tags: [['A', address], ['e', comment.id], ['k', '1111']],
    };
    getAddressableComments.mockResolvedValue([reply, comment]);

    await component.toggleComments();

    expect(getAddressableComments).toHaveBeenCalledWith(article, { kinds: [1111, 1], limit: 30 });
    expect(component.commentCount()).toBe(2);
    expect(component.commentThreads()).toHaveLength(1);
    expect(component.commentThreads()[0].comment.event).toEqual(comment);
    expect(component.commentThreads()[0].replies[0].comment.event).toEqual(reply);
    expect(showLoginDialog).not.toHaveBeenCalled();
    await component.onAddComment();
    expect(showLoginDialog).toHaveBeenCalledOnce();
  });

  it('uses the same article for older comments with the selected filter', async () => {
    const { component, getAddressableComments } = setup();
    component.commentKindFilter.set('nip22');
    getAddressableComments.mockResolvedValueOnce(
      Array.from({ length: 30 }, (_, i) => ({
        ...comment, id: String(i), created_at: comment.created_at + i,
      })),
    ).mockResolvedValueOnce([]);

    await component.loadComments();
    await component.loadMoreComments();

    expect(getAddressableComments).toHaveBeenLastCalledWith(article, {
      kinds: [1111], limit: 20, until: comment.created_at - 1,
    });
    expect(component.hasMore()).toBe(false);
  });
});
