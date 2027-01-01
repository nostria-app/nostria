import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatSnackBar } from '@angular/material/snack-bar';
import { AccountStateService } from '../../../services/account-state.service';
import { CorsProxyService } from '../../../services/cors-proxy.service';
import { DataService } from '../../../services/data.service';
import { MediaService } from '../../../services/media.service';
import { MentionInputService } from '../../../services/mention-input.service';
import { NostrService } from '../../../services/nostr.service';
import { RelayPoolService } from '../../../services/relays/relay-pool';
import { RelaysService } from '../../../services/relays/relays';
import { UtilitiesService } from '../../../services/utilities.service';
import { ImportRssDialogComponent } from './import-rss-dialog.component';

describe('RSS music import', () => {
  it('extracts description text without creating elements in the active document', async () => {
    const xml = `<rss><channel><item>
      <enclosure url="https://example.invalid/audio.mp3"/>
      <description><![CDATA[<p>Artist &amp; <b>title</b></p>]]></description>
    </item></channel></rss>`;
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: CorsProxyService, useValue: {
          fetchText: async () => xml,
        } satisfies Pick<CorsProxyService, 'fetchText'> },
        { provide: MatSnackBar, useValue: { open: vi.fn() } },
        ...[
          AccountStateService, DataService, MediaService, MentionInputService,
          NostrService, RelayPoolService, RelaysService, UtilitiesService,
        ].map(provide => ({ provide, useValue: {} })),
      ],
    });
    const dialog = TestBed.createComponent(ImportRssDialogComponent).componentInstance;
    dialog.rssUrl.set('https://example.invalid/feed');
    const setHtml = vi.spyOn(Element.prototype, 'innerHTML', 'set');
    try {
      await dialog.fetchRss();
      expect(dialog.tracks()[0]?.description).toBe('Artist & title');
      expect(setHtml).not.toHaveBeenCalled();
    } finally {
      setHtml.mockRestore();
    }
  });
});
