import {
  Component,
  inject,
  signal,
  computed,
  effect,
  ChangeDetectionStrategy,
  OnDestroy,
  ElementRef,
  viewChild,
  afterRenderEffect,
  untracked,
  input,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { EventComponent } from '../../../components/event/event.component';
import { LoggerService } from '../../../services/logger.service';
import { RepostService } from '../../../services/repost.service';
import { SharedRelayService } from '../../../services/relays/shared-relay';
import { AccountRelayService } from '../../../services/relays/account-relay';
import { DatabaseService } from '../../../services/database.service';
import { TrustService } from '../../../services/trust.service';
import { Event, Filter } from 'nostr-tools';
import { getEffectiveMaxTagsAllowed, MaxFeedTagsAllowed } from '../../../services/local-settings.service';
import { FeedPage } from '../feed-page';

export interface ListFeedData {
  dTag: string;
  title: string;
  pubkeys: string[];
}

@Component({
  selector: 'app-list-column',
  imports: [
    CommonModule,
    MatButtonModule,
    MatIconModule,
    MatProgressSpinnerModule,
    EventComponent,
  ],
  template: `
    <div class="list-column">
      <!-- Content -->
      <div class="list-content" #listContent>
        @if (isLoading() && displayedEvents().length === 0) {
          <!-- Loading skeleton -->
          <div class="list-skeleton-items">
            @for (item of [1, 2, 3, 4, 5]; track $index) {
              <div class="feed-item-skeleton">
                <div class="item-header-skeleton">
                  <div class="avatar-skeleton"></div>
                  <div class="user-info-skeleton">
                    <div class="username-skeleton"></div>
                    <div class="timestamp-skeleton"></div>
                  </div>
                </div>
                <div class="item-content-skeleton">
                  <div class="content-line-skeleton"></div>
                  <div class="content-line-skeleton"></div>
                  <div class="content-line-skeleton short"></div>
                </div>
                <div class="item-actions-skeleton">
                  <div class="action-skeleton"></div>
                  <div class="action-skeleton"></div>
                  <div class="action-skeleton"></div>
                  <div class="action-skeleton"></div>
                </div>
              </div>
            }
            <div class="skeleton-loading-indicator">
              <div class="loading-dots">
                <span></span>
                <span></span>
                <span></span>
              </div>
              <span class="loading-text">Loading posts from list...</span>
            </div>
          </div>
        } @else if (error()) {
          <div class="error-state">
            <mat-icon>error_outline</mat-icon>
            <span>{{ error() }}</span>
            <button mat-stroked-button (click)="refresh()">
              <mat-icon>refresh</mat-icon>
              Try Again
            </button>
          </div>
        } @else if (!hasEvents() && !isLoading()) {
          <div class="empty-state">
            <mat-icon>article</mat-icon>
            <span>No posts found</span>
            <span class="empty-hint">People in this list haven't posted recently</span>
          </div>
        } @else {
          <div class="list-events">
            @for (event of displayedEvents(); track event.id) {
              <app-event [event]="event" [inFeedsPanel]="true" [attr.data-feed-event-id]="event.id" />
            }

            @if (hasMore()) {
              <div class="load-more-section">
                <button mat-stroked-button (click)="loadMore()" [disabled]="isLoadingMore()">
                  @if (isLoadingMore()) {
                    <mat-spinner diameter="18"></mat-spinner>
                  } @else {
                    <mat-icon>expand_more</mat-icon>
                  }
                  <span>Load More</span>
                </button>
              </div>
            }

            <div #loadMoreTrigger class="load-more-trigger" aria-hidden="true"></div>
          </div>
        }
      </div>
    </div>
  `,
  styleUrl: './list-column.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ListColumnComponent implements OnDestroy {
  private logger = inject(LoggerService);
  private repostService = inject(RepostService);
  private sharedRelayService = inject(SharedRelayService);
  private accountRelay = inject(AccountRelayService);
  private database = inject(DatabaseService);
  private trustService = inject(TrustService);

  // Input for the list data
  listData = input<ListFeedData | null>(null);

  private generation = 0;
  private readonly queryKinds = computed(() => {
    const kinds = this.filterKinds();
    return kinds.length ? [...new Set(kinds)].sort((a, b) => a - b) : [1, 6, 16, 1111, 30023];
  }, { equal: (a, b) => a.length === b.length && a.every((kind, i) => kind === b[i]) });

  // Pagination cursor for mentioned mode (oldest event timestamp)
  private mentionedUntilCursor = signal<number | null>(null);
  // Whether more mentioned events can potentially be fetched from relays
  private mentionedHasMore = signal(true);
  // Count consecutive fetches that returned no new events, to stop pagination
  private mentionedEmptyFetchCount = 0;

  private readonly loadMoreTrigger = viewChild<ElementRef<HTMLDivElement>>('loadMoreTrigger');

  // Filter inputs from parent
  showReplies = input(false);
  showReposts = input(true);

  // Mentioned mode: when true, query for events where list members are mentioned (#p tag)
  // instead of events authored by list members
  mentionedMode = input(false);

  // Kinds to filter by (from parent filter panel)
  filterKinds = input<number[]>([]);

  maxTagsAllowed = input<MaxFeedTagsAllowed>('any');
  hideWordle = input(true);
  wotMinRank = input<number | undefined>(undefined);

  // State
  isLoading = signal(false);
  isRefreshing = signal(false);
  isLoadingMore = signal(false);
  isLoadingFromRelays = signal(false);
  error = signal<string | null>(null);

  // Events
  private allEvents = signal<Event[]>([]);
  private readonly page = new FeedPage();

  // Filtered events based on settings
  private filteredEvents = computed(() => {
    const events = this.allEvents();
    const showReplies = this.showReplies();
    const showReposts = this.showReposts();
    const filterKinds = this.filterKinds();
    const maxTagsAllowed = getEffectiveMaxTagsAllowed({ maxTagsAllowed: this.maxTagsAllowed() });
    const hideWordle = this.hideWordle();
    const wotMinRank = this.wotMinRank();

    return events.filter(event => {
      // Filter by kinds if specified
      if (filterKinds.length > 0 && !filterKinds.includes(event.kind)) {
        return false;
      }

      if (maxTagsAllowed !== undefined && event.tags.length > maxTagsAllowed) {
        return false;
      }

      if (hideWordle && event.tags.some(tag => tag[0] === 't' && tag[1]?.toLowerCase() === 'wordle')) {
        return false;
      }

      if (wotMinRank !== undefined) {
        const rank = this.trustService.getRankSignal(event.pubkey);
        const passesRank = wotMinRank === 0
          ? typeof rank === 'number' && rank > 0
          : typeof rank === 'number' && rank >= wotMinRank;

        if (!passesRank) {
          return false;
        }
      }

      // Check if it's a repost
      const isRepost = this.repostService.isRepostEvent(event);

      if (isRepost) {
        return showReposts;
      }

      // For non-repost events, filter based on showReplies
      if (!showReplies) {
        const hasReplyTag = event.tags.some(tag => tag[0] === 'e');
        return !hasReplyTag;
      }

      return true;
    });
  });

  // Computed signals
  displayedEvents = computed(() => this.filteredEvents().slice(0, this.page.limit()));
  hasEvents = computed(() => this.displayedEvents().length > 0);
  // In mentioned mode, we can always fetch more from relays until the relay returns nothing.
  // In authored mode, we only paginate through the locally-loaded set.
  hasMore = computed(() => {
    const localHasMore = this.page.limit() < this.filteredEvents().length;
    if (localHasMore) return true;
    // In mentioned mode, there may be older events on the relay
    if (this.mentionedMode() && this.mentionedHasMore()) return true;
    return false;
  });

  constructor() {
    effect(() => {
      const data = this.listData();
      const mentioned = this.mentionedMode();
      const kinds = this.queryKinds();
      untracked(() => {
        this.allEvents.set([]);
        void this.loadEventsFromList(data, mentioned, kinds);
      });
    });

    // Reobserve after a page renders, even if the trigger never left the viewport.
    afterRenderEffect(onCleanup => {
      const trigger = this.loadMoreTrigger()?.nativeElement;
      if (!trigger || !this.hasMore() || this.isLoading() || this.isLoadingMore()) return;
      const observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) this.loadMore();
      }, { root: trigger.closest('.columns-container'), rootMargin: '200px' });
      observer.observe(trigger);
      onCleanup(() => observer.disconnect());
    });
  }

  ngOnDestroy(): void {
    this.generation++;
  }

  private async loadEventsFromList(
    data: ListFeedData | null, mentioned: boolean, kinds: number[], refresh = false,
  ): Promise<void> {
    const generation = ++this.generation;
    const pubkeys = data?.pubkeys ?? [];
    this.page.reset();
    this.mentionedUntilCursor.set(null);
    this.mentionedHasMore.set(mentioned && pubkeys.length > 0);
    this.mentionedEmptyFetchCount = 0;
    this.isLoadingMore.set(false);
    this.isLoadingFromRelays.set(false);
    this.isLoading.set(pubkeys.length > 0);
    this.isRefreshing.set(refresh && pubkeys.length > 0);
    this.error.set(null);
    if (!pubkeys.length) return;

    try {
      if (mentioned) {
        this.isLoadingFromRelays.set(true);
        const count = await this.loadMentionedEventsFromRelays(pubkeys, generation);
        if (generation === this.generation && count === 0) this.mentionedHasMore.set(false);
        return;
      }

      // Each indexed read already fans out across all authors. Show cached notes
      // first without opening transactions for every kind at once.
      const loaded = new Map<string, Event>();
      for (const kind of kinds) {
        try {
          const cached = await this.database.getEventsByPubkeyAndKind(pubkeys, kind);
          if (generation !== this.generation) return;
          this.mergeEvents(loaded, cached);
        } catch (err) {
          if (generation !== this.generation) return;
          this.logger.debug(`[ListColumn] Failed to load kind ${kind} from database:`, err);
        }
      }
      this.isLoadingFromRelays.set(true);
      await this.loadEventsFromRelays(pubkeys, kinds, loaded, generation);
    } catch (err) {
      if (generation !== this.generation) return;
      this.logger.error('[ListColumn] Error loading events:', err);
      this.error.set('Failed to load events from list');
    } finally {
      if (generation === this.generation) {
        this.isLoadingFromRelays.set(false);
        this.isLoading.set(false);
        this.isRefreshing.set(false);
      }
    }
  }

  /**
   * Fetch events from relays using the outbox model
   */
  private async loadEventsFromRelays(
    pubkeys: string[], kinds: number[], loaded: Map<string, Event>, generation: number,
  ): Promise<void> {
    const eventsPerUser = 15;
    // Process users in parallel batches to avoid overwhelming relays
    const batchSize = 10;
    for (let i = 0; i < pubkeys.length; i += batchSize) {
      const batch = pubkeys.slice(i, i + batchSize);

      const batchPromises = batch.map(async (pubkey) => {
        try {
          const events = await this.sharedRelayService.getMany(pubkey, {
            authors: [pubkey],
            kinds,
            limit: eventsPerUser,
          }, { timeout: 5000 });

          return events;
        } catch (err) {
          this.logger.debug(`[ListColumn] Failed to fetch events for ${pubkey.slice(0, 8)}:`, err);
          return [];
        }
      });

      const batchResults = await Promise.all(batchPromises);
      if (generation !== this.generation) return;
      this.mergeEvents(loaded, batchResults.flat());
    }
  }

  /**
   * Fetch events from account relays where pubkeys are mentioned (#p tag)
   * Unlike authored mode, we can't use the outbox model here since we don't know
   * who authored the events. Instead, we query account relays with #p tag filters.
   * Pubkeys are batched to avoid creating overly large filters.
   *
   * @param until Optional cursor: only fetch events older than this timestamp
   * @returns The number of new (previously unseen) events fetched
   */
  private async loadMentionedEventsFromRelays(
    pubkeys: string[], generation: number, until?: number,
  ): Promise<number> {
    const loaded = new Map(this.allEvents().map(event => [event.id, event]));
    const kinds = this.queryKinds();
    const batchSize = 10;
    let newEventCount = 0;
    // Track the oldest timestamp from THIS fetch (not the global pool)
    // to advance the cursor even when all events are duplicates.
    let oldestInThisFetch: number | null = null;

    for (let i = 0; i < pubkeys.length; i += batchSize) {
      const batch = pubkeys.slice(i, i + batchSize);

      try {
        const filter: Filter = {
          kinds,
          '#p': batch,
          limit: batch.length * 15,
        };
        if (until !== undefined) {
          filter.until = until - 1; // exclusive: fetch strictly older
        }

        const events = await this.accountRelay.getMany(filter, { timeout: 8000 });
        if (generation !== this.generation) return 0;

        for (const event of events) {
          // Track oldest from this fetch regardless of duplication
          if (oldestInThisFetch === null || event.created_at < oldestInThisFetch) {
            oldestInThisFetch = event.created_at;
          }
        }
        newEventCount += this.mergeEvents(loaded, events);
      } catch (err) {
        if (generation !== this.generation) return 0;
        this.logger.debug(`[ListColumn] Failed to fetch mentioned events for batch ${i / batchSize}:`, err);
      }
    }

    // Advance the cursor based on what the relay returned in THIS fetch,
    // so the next page query skips past these events even if they were all duplicates.
    if (oldestInThisFetch !== null) {
      this.mentionedUntilCursor.set(oldestInThisFetch);
    }

    return newEventCount;
  }

  private mergeEvents(loaded: Map<string, Event>, events: Event[]): number {
    const previousSize = loaded.size;
    for (const event of events) loaded.set(event.id, event);
    if (loaded.size !== previousSize) {
      this.allEvents.set([...loaded.values()].sort((a, b) => b.created_at - a.created_at));
      if (previousSize === 0) this.page.prefetchAuthors(this.displayedEvents());
    }
    return loaded.size - previousSize;
  }

  async refresh(): Promise<void> {
    await this.loadEventsFromList(this.listData(), this.mentionedMode(), this.queryKinds(), true);
  }

  loadMore(): void {
    if (this.isLoadingMore()) return;
    const localHasMore = this.page.limit() < this.filteredEvents().length;

    if (localHasMore) {
      // Still have locally loaded events to show
      this.page.append();
    } else if (this.mentionedMode() && this.mentionedHasMore() && !this.isLoading()) {
      // In mentioned mode with all local events displayed — fetch the next page from relays
      this.fetchNextMentionedPage();
    }
  }

  /**
   * Fetch the next page of mentioned events using time-based cursor pagination.
   * Uses the oldest event's timestamp as the `until` parameter.
   */
  private async fetchNextMentionedPage(): Promise<void> {
    const data = this.listData();
    if (!data || data.pubkeys.length === 0) return;

    const generation = this.generation;
    this.isLoadingMore.set(true);

    try {
      const cursor = this.mentionedUntilCursor();
      const newEvents = await this.loadMentionedEventsFromRelays(data.pubkeys, generation, cursor ?? undefined);
      if (generation !== this.generation) return;

      if (newEvents === 0) {
        this.mentionedEmptyFetchCount++;
        // Stop if the relay returned nothing, or if we've had 3 consecutive
        // fetches with no new unique events (all duplicates / cursor not advancing)
        if (this.mentionedEmptyFetchCount >= 3) {
          this.mentionedHasMore.set(false);
        }
      } else {
        this.mentionedEmptyFetchCount = 0;
        this.page.append();
      }
    } catch (err) {
      this.logger.error('[ListColumn] Error fetching next mentioned page:', err);
    } finally {
      if (generation === this.generation) this.isLoadingMore.set(false);
    }
  }
}
