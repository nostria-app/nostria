import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import type { OpenGraphData } from '../../services/opengraph.service';
import { SocialPreviewComponent } from './social-preview.component';

@Component({
  selector: 'app-social-preview-list',
  imports: [SocialPreviewComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (links().length === 1) {
      <app-social-preview [url]="links()[0].url" [previewData]="links()[0].data"
        [compact]="true" [prominentImage]="true" [singleLinkLayout]="true" />
    } @else if (links().length > 1) {
      <ul class="preview-strip" (keydown)="onKeydown($event)">
        @for (link of links(); track link.url) {
          <li>
            <app-social-preview [url]="link.url" [previewData]="link.data" [inStrip]="true" />
          </li>
        }
      </ul>
    }
  `,
  styles: `
    :host {
      display: block;
      min-width: 0;
      clear: both;
    }

    .preview-strip {
      display: flex;
      gap: 0.625rem;
      margin: 0.5rem 0;
      padding: 0;
      list-style: none;
      overflow-x: auto;
      overscroll-behavior-x: contain;
      scroll-snap-type: x mandatory;
      scrollbar-width: thin;
      scrollbar-color: var(--mat-sys-outline-variant) transparent;
    }

    li {
      flex: 0 0 min(82%, 16rem);
      min-width: 0;
      scroll-snap-align: start;
    }

    li:last-child {
      scroll-snap-align: end;
    }
  `,
})
export class SocialPreviewListComponent {
  // Collapsed notes supply URLs. Expanded notes also use the metadata in the text.
  readonly items = input.required<readonly string[] | readonly OpenGraphData[]>();
  readonly links = computed(() => this.items().map(item => typeof item === 'string'
    ? { url: item, data: null }
    : { url: item.url, data: item }));

  onKeydown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    if (!(event.target instanceof HTMLAnchorElement)) return;

    const item = event.target.closest('li');
    const forward = (event.key === 'ArrowRight') !== event.target.matches(':dir(rtl)');
    const next = forward ? item?.nextElementSibling : item?.previousElementSibling;
    event.preventDefault();
    event.stopPropagation();
    const link = next?.querySelector('a');
    if (link) {
      link.focus({ preventScroll: true });
      link.scrollIntoView({ block: 'nearest', inline: 'start' });
    }
  }
}
