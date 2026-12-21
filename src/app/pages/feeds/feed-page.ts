import { DestroyRef, inject, signal } from '@angular/core';
import type { Event } from 'nostr-tools';
import { DataService } from '../../services/data.service';

const PAGE_SIZE = 10;

/** Spread the cost of mounting a page over several frames on touch screens. */
export class FeedPage {
  private readonly data = inject(DataService);
  private readonly count = signal(PAGE_SIZE);
  readonly limit = this.count.asReadonly();
  private frame?: number;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.reset());
  }

  reset(): void {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.count.set(PAGE_SIZE);
  }

  // Start the first screen's shared lookups before the cards and their observers mount.
  prefetchAuthors(rows: Event[]): void {
    const authors = new Set(rows.slice(0, 4).map(event => event.pubkey));
    for (const author of authors) {
      if (author && !this.data.getCachedProfile(author)) {
        void this.data.getProfile(author).catch(() => {
          // The visible profile component can retry with its normal error handling.
        });
      }
    }
  }

  append(): void {
    if (this.frame !== undefined) return;
    const target = this.count() + PAGE_SIZE;
    if (typeof window === 'undefined' || !window.matchMedia('(pointer: coarse)').matches) {
      this.count.set(target);
      return;
    }

    const step = () => {
      const next = Math.min(target, this.count() + 2);
      this.count.set(next);
      this.frame = next < target ? requestAnimationFrame(step) : undefined;
    };
    step();
  }
}
