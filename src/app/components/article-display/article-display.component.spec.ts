import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { AccountLocalStateService } from '../../services/account-local-state.service';
import { AccountStateService } from '../../services/account-state.service';
import { BookmarkService } from '../../services/bookmark.service';
import { DataService } from '../../services/data.service';
import { EventService } from '../../services/event';
import { FormatService } from '../../services/format/format.service';
import { LayoutService } from '../../services/layout.service';
import { ParsingService } from '../../services/parsing.service';
import { ReferencedEventService } from '../../services/referenced-event.service';
import { RelayPoolService } from '../../services/relays/relay-pool';
import { UserRelayService } from '../../services/relays/user-relay';
import { UserRelaysService } from '../../services/relays/user-relays';
import { SatDisplayService } from '../../services/sat-display.service';
import { UtilitiesService } from '../../services/utilities.service';
import { ZapService } from '../../services/zap.service';
import { ArticleData, ArticleDisplayComponent } from './article-display.component';

describe('article event embeds', () => {
  it('leaves invalid metadata inert and retries only the valid reference', async () => {
    const getReferencedEvent = vi.fn<ReferencedEventService['getReferencedEvent']>()
      .mockResolvedValue(null);
    TestBed.configureTestingModule({
      imports: [ArticleDisplayComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ReferencedEventService, useValue: { getReferencedEvent } },
        { provide: UtilitiesService, useValue: {
          normalizeRenderedEventContent: (text: string) => text,
        } satisfies Pick<UtilitiesService, 'normalizeRenderedEventContent'> },
        ...[
          AccountLocalStateService, AccountStateService, BookmarkService, DataService,
          EventService, LayoutService, MatDialog, ParsingService, RelayPoolService,
          SatDisplayService, UserRelayService, UserRelaysService, ZapService,
        ].map(provide => ({ provide, useValue: {} })),
      ],
    }).overrideComponent(ArticleDisplayComponent, {
      set: { imports: [], template: '<div #markdownContentHost [innerHTML]="parsedContent()"></div>' },
    });

    const id = 'ab'.repeat(32);
    const parsedContent = TestBed.inject(FormatService).markdownToHtmlNonBlocking(
      [id.slice(1), 'z'.repeat(64), 'quoted&quot;value', id].map(value =>
        `<div class="nostr-embed-preview" data-event-id="${value}" data-author="invalid">Preview</div>`
      ).join('\n')
    );
    const fixture = TestBed.createComponent(ArticleDisplayComponent);
    fixture.componentRef.setInput('article', {
      parsedContent, contentLoading: false,
    } satisfies Partial<ArticleData>);
    fixture.detectChanges();

    const host: HTMLElement = fixture.nativeElement;
    await vi.waitFor(() => expect(host.querySelector('.article-embed-retry')).toBeTruthy());
    const previews = host.querySelectorAll<HTMLElement>('.nostr-embed-preview');
    expect(previews[2].dataset['eventId']).toBe('quoted"value');
    expect(host.querySelectorAll('.article-embed-placeholder')).toHaveLength(1);
    expect(getReferencedEvent).toHaveBeenCalledExactlyOnceWith(id, { authorPubkey: undefined });
    host.querySelector<HTMLButtonElement>('.article-embed-retry')!.click();
    expect(host.querySelector<HTMLElement>('.loading')?.dataset['eventId']).toBe(id);
    expect(getReferencedEvent).toHaveBeenCalledTimes(2);
  });
});
