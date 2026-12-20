import {
  afterRenderEffect, ChangeDetectionStrategy, Component, computed, ElementRef, input, signal, viewChildren,
} from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import type { OpenGraphData } from '../../services/opengraph.service';
import { SocialPreviewComponent } from './social-preview.component';

@Component({
  selector: 'app-social-preview-list',
  imports: [MatIconModule, SocialPreviewComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (links().length === 1) {
      <app-social-preview [url]="links()[0].url" [previewData]="links()[0].data"
        [compact]="true" [prominentImage]="true" [singleLinkLayout]="true" />
    } @else if (links().length > 1) {
      <ul #strip class="preview-strip" [class.scrollable]="canGoBack() || canGoForward()"
        (pointerdown)="startDrag($event, strip)" (keydown)="onKeydown($event)">
        @for (link of links(); track link.url) {
          <li #card>
            <app-social-preview [url]="link.url" [previewData]="link.data" [inStrip]="true" />
          </li>
        }
      </ul>
      @if (canGoBack()) {
        <button type="button" class="strip-arrow previous" (click)="scrollByCard($event, strip, -1)"
          aria-label="Previous" i18n-aria-label="@@media.creator.alt.previous">
          <mat-icon>chevron_left</mat-icon>
        </button>
      }
      @if (canGoForward()) {
        <button type="button" class="strip-arrow next" (click)="scrollByCard($event, strip, 1)"
          aria-label="Next" i18n-aria-label="@@media.creator.alt.next">
          <mat-icon>chevron_right</mat-icon>
        </button>
      }
    }
  `,
  styles: `
    :host {
      position: relative;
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
      cursor: pointer;
    }

    .preview-strip.scrollable {
      cursor: grab;
      user-select: none;
      -webkit-user-select: none;
    }

    .preview-strip.dragging {
      cursor: grabbing;
      scroll-snap-type: none;
    }

    .dragging ~ .strip-arrow {
      visibility: hidden;
    }

    li {
      flex: 0 0 min(82%, 16rem);
      min-width: 0;
      scroll-snap-align: start;
    }

    li:last-child {
      scroll-snap-align: end;
    }

    .strip-arrow {
      display: none;
      position: absolute;
      top: 0.625rem;
      place-items: center;
      width: 2.5rem;
      height: 2.5rem;
      padding: 0;
      border-radius: 50%;
      border: 1px solid var(--mat-sys-outline-variant);
      background: var(--mat-sys-surface-container-lowest);
      color: var(--mat-sys-on-surface);
      box-shadow: var(--mat-sys-level2);
      cursor: pointer;
    }

    @media (any-hover: hover) {
      :host(:hover) .strip-arrow,
      :host(:has(:focus-visible)) .strip-arrow {
        display: grid;
      }
    }

    .strip-arrow:hover,
    .strip-arrow:focus-visible {
      background: var(--mat-sys-primary-container);
      color: var(--mat-sys-on-primary-container);
    }

    .previous { inset-inline-start: 0.625rem; }
    .next { inset-inline-end: 0.625rem; }
    .strip-arrow:dir(rtl) mat-icon { transform: scaleX(-1); }
  `,
})
export class SocialPreviewListComponent {
  // Collapsed notes supply URLs. Expanded notes also use the metadata in the text.
  readonly items = input.required<readonly string[] | readonly OpenGraphData[]>();
  readonly links = computed(() => this.items().map(item => typeof item === 'string'
    ? { url: item, data: null }
    : { url: item.url, data: item }));

  private readonly cards = viewChildren<ElementRef<HTMLLIElement>>('card');
  private drag?: AbortController;
  readonly canGoBack = signal(false);
  readonly canGoForward = signal(false);

  constructor() {
    // Observe just the edges so resizing and native scrolling need no per-frame handlers.
    afterRenderEffect(onCleanup => {
      const cards = this.cards();
      if (cards.length < 2 || typeof IntersectionObserver === 'undefined') return;

      const first = cards[0].nativeElement;
      const last = cards[cards.length - 1].nativeElement;
      const threshold = 0.995;
      const observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
          const available = entry.target === first ? this.canGoBack : this.canGoForward;
          available.set(entry.intersectionRatio < threshold);
        }
      }, { root: first.parentElement, threshold });
      observer.observe(first);
      observer.observe(last);
      onCleanup(() => {
        observer.disconnect();
        this.drag?.abort();
      });
    });
  }

  startDrag(event: PointerEvent, strip: HTMLUListElement): void {
    if (event.pointerType !== 'mouse' || event.button !== 0 || !event.isPrimary) return;
    const view = strip.ownerDocument.defaultView;
    if (!view || strip.scrollWidth <= strip.clientWidth) return;
    if (event.target === strip && event.offsetY >= strip.clientHeight) return;

    this.drag?.abort();
    const drag = new AbortController();
    this.drag = drag;
    const { signal } = drag;
    const start = strip.scrollLeft;
    let moved = false;

    // Listen only during a press. Waiting to capture preserves ordinary anchor clicks.
    view.addEventListener('pointermove', move => {
      if (move.pointerId !== event.pointerId) return;
      if (!(move.buttons & 1)) {
        drag.abort();
        return;
      }
      const dx = move.clientX - event.clientX;
      if (!moved) {
        if (Math.hypot(dx, move.clientY - event.clientY) < 6) return;
        moved = true;
        strip.setPointerCapture(event.pointerId);
        strip.classList.add('dragging');
      }
      strip.scrollLeft = start - dx;
    }, { signal });

    const finish = (end: PointerEvent) => {
      if (end.pointerId !== event.pointerId) return;
      drag.abort();
      if (!moved || end.type !== 'pointerup') return;

      // Tauri handles links during document capture. Intercept only this release's click.
      const blockClick = (click: MouseEvent) => {
        if (click.detail === 0 || click.button !== 0 || !click.composedPath().includes(strip)) return;
        click.preventDefault();
        click.stopImmediatePropagation();
      };
      view.addEventListener('click', blockClick, { capture: true, once: true });
      view.setTimeout(() => view.removeEventListener('click', blockClick, true), 0);
    };
    view.addEventListener('pointerup', finish, { capture: true, signal });
    view.addEventListener('pointercancel', finish, { signal });
    strip.addEventListener('lostpointercapture', finish, { signal });
    view.addEventListener('blur', () => drag.abort(), { signal });
    signal.addEventListener('abort', () => {
      strip.classList.remove('dragging');
      if (strip.hasPointerCapture(event.pointerId)) strip.releasePointerCapture(event.pointerId);
      this.drag = undefined;
    }, { once: true });
  }

  scrollByCard(event: MouseEvent, strip: HTMLUListElement, direction: -1 | 1): void {
    event.stopPropagation();
    const [first, second] = this.cards();
    // The signed distance includes the gap and follows the strip's writing direction.
    const step = second.nativeElement.offsetLeft - first.nativeElement.offsetLeft;
    const reducedMotion = strip.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)');
    strip.scrollBy({ left: direction * step, behavior: reducedMotion?.matches ? 'instant' : 'smooth' });
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!(event.target instanceof HTMLAnchorElement)) return;
    const item = event.target.closest('li');
    if (!item) return;

    let next: Element | null | undefined;
    if (event.key === 'Home') {
      next = item.parentElement?.firstElementChild;
    } else if (event.key === 'End') {
      next = item.parentElement?.lastElementChild;
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      const forward = (event.key === 'ArrowRight') !== event.target.matches(':dir(rtl)');
      next = forward ? item.nextElementSibling : item.previousElementSibling;
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const link = next?.querySelector('a');
    if (link) {
      link.focus({ preventScroll: true });
      link.scrollIntoView({ block: 'nearest', inline: 'start' });
    }
  }
}
