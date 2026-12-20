import {
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  linkedSignal,
  viewChild,
  ElementRef,
  ChangeDetectionStrategy,
} from '@angular/core';

import { MatListModule } from '@angular/material/list';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { UserProfileComponent } from '../user-profile/user-profile.component';
import { AccountStateService } from '../../services/account-state.service';
import { UtilitiesService } from '../../services/utilities.service';
import { UserRelaysService } from '../../services/relays/user-relays';
import { DatabaseService } from '../../services/database.service';
import { UserDataService } from '../../services/user-data.service';
import { NostrRecord } from '../../interfaces';
import { nip19 } from 'nostr-tools';
import { FollowingService } from '../../services/following.service';
import { LoggerService } from '../../services/logger.service';

export interface MentionSelection {
  pubkey: string;
  nprofileUri: string;
  displayName: string;
}

export interface MentionAutocompleteConfig {
  /** Current cursor position in the text */
  cursorPosition: number;
  /** The mention search query (text after @) */
  query: string;
  /** Starting position of the @ mention in the text */
  mentionStart: number;
}

@Component({
  selector: 'app-mention-autocomplete',
  imports: [
    MatListModule,
    MatIconModule,
    MatProgressSpinnerModule,
    UserProfileComponent
  ],
  template: `
    @if (isVisible()) {
      <div 
        class="mention-autocomplete"
        [style.top.px]="position().top"
        [style.left.px]="position().left"
        [style.maxHeight.px]="maxHeight()"
        (keydown)="onKeyDown($event)"
        tabindex="0"
        #autocompleteContainer
      >
        <div class="mention-autocomplete-header">
          <mat-icon class="mention-icon">alternate_email</mat-icon>
          <span class="mention-title">Mention someone</span>
          <span class="mention-count">({{ searchResults().length }})</span>
        </div>
        
        <div class="mention-autocomplete-list">
          @for (profile of searchResults(); track profile.event.pubkey; let i = $index) {
            <div 
              class="mention-item"
              [class.focused]="focusedIndex() === i"
              (click)="selectMention(profile)"
              (mouseenter)="setFocusedIndex(i)"
              tabindex="0"
              role="button"
              [attr.aria-selected]="focusedIndex() === i"
              #mentionItem
            >
              <div class="mention-item-avatar">
                <app-user-profile
                  [pubkey]="profile.event.pubkey"
                  [view]="'small'"
                  [hostWidthAuto]="false"
                ></app-user-profile>
              </div>
              <div class="mention-item-details">
                <div class="mention-item-name">
                  {{ getDisplayName(profile) }}
                  @if (isFollowing(profile.event.pubkey)) {
                    <span class="mention-item-following">
                      <mat-icon class="following-icon">person_check</mat-icon>
                      Following
                    </span>
                  }
                </div>
                @if (getIdentifier(profile); as identifier) {
                  <div class="mention-item-identifier">
                    {{ identifier }}
                  </div>
                }
              </div>
            </div>
          }
        </div>

        <div class="mention-autocomplete-footer">
          <small class="mention-hint">
            ↑↓ to navigate • Enter to select • Esc to close
          </small>
        </div>
      </div>
    }
  `,
  styleUrl: './mention-autocomplete.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MentionAutocompleteComponent {
  // Services
  private readonly accountState = inject(AccountStateService);
  private readonly followingService = inject(FollowingService);
  private readonly userRelaysService = inject(UserRelaysService);
  private readonly database = inject(DatabaseService);
  private readonly userData = inject(UserDataService);
  readonly utilities = inject(UtilitiesService);
  private readonly logger = inject(LoggerService);

  // Inputs
  config = input.required<MentionAutocompleteConfig | null>();
  /** Maximum number of results to show */
  maxResults = input<number>(8);
  /** Position for the autocomplete dropdown */
  position = input<{ top: number; left: number }>({ top: 0, left: 0 });
  /** Maximum height of the dropdown */
  maxHeight = input<number>(300);

  // Outputs
  mentionSelected = output<MentionSelection>();
  dismissed = output<void>();

  // View references
  autocompleteContainer = viewChild<ElementRef<HTMLDivElement>>('autocompleteContainer');

  private readonly query = computed(() => this.config()?.query ?? null);
  private readonly followed = computed(() => {
    const query = this.query();
    if (query === null) return [];
    const profiles = query
      ? this.followingService.searchProfiles(query)
      : this.followingService.profiles();
    return this.followingService.toNostrRecords(profiles.slice(0, this.maxResults()));
  });
  private readonly cached = signal<{ query: string; events: NostrRecord['event'][] } | null>(null);

  readonly searchResults = computed(() => {
    const results = [...this.followed()];
    const cached = this.cached();
    if (!cached || cached.query !== this.query() || results.length >= this.maxResults()) {
      return results;
    }
    const seen = new Set(results.map(profile => profile.event.pubkey));
    for (const event of cached.events) {
      if (seen.has(event.pubkey)) continue;
      seen.add(event.pubkey);
      results.push(this.userData.toRecord(event));
      if (results.length >= this.maxResults()) break;
    }
    return results;
  });
  readonly isVisible = computed(() => this.searchResults().length > 0);
  readonly focusedIndex = linkedSignal({ source: this.searchResults, computation: () => 0 });

  constructor() {
    this.followingService.activate();
    // IndexedDB scans the entire profile store. Keep followed results instant while typing.
    effect(onCleanup => {
      const query = this.query();
      if (!query || this.followed().length >= this.maxResults()) return;

      let cancelled = false;
      const timer = setTimeout(async () => {
        try {
          const events = await this.database.searchCachedProfiles(query);
          if (!cancelled) this.cached.set({ query, events });
        } catch (error) {
          this.logger.warn('[MentionAutocomplete] Error searching cached profiles:', error);
        }
      }, 120);
      onCleanup(() => {
        cancelled = true;
        clearTimeout(timer);
      });
    });

    effect(() => {
      const index = this.focusedIndex();
      if (this.isVisible()) this.scrollToFocusedItem(index);
    });
  }

  onKeyDown(event: KeyboardEvent): void {
    const results = this.searchResults();

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        event.stopPropagation();
        this.focusedIndex.update(index =>
          Math.min(index + 1, results.length - 1)
        );
        break;

      case 'ArrowUp':
        event.preventDefault();
        event.stopPropagation();
        this.focusedIndex.update(index => Math.max(index - 1, 0));
        break;

      case 'Enter': {
        event.preventDefault();
        event.stopPropagation();
        const focusedProfile = results[this.focusedIndex()];
        if (focusedProfile) {
          this.selectMention(focusedProfile);
        }
        break;
      } case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        this.dismissed.emit();
        break;
    }
  }

  private scrollToFocusedItem(index: number): void {
    setTimeout(() => {
      const container = this.autocompleteContainer()?.nativeElement;
      const items = container?.querySelectorAll('.mention-item');

      if (items && items[index]) {
        const item = items[index] as HTMLElement;
        item.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
          inline: 'nearest'
        });
      }
    }, 10);
  }

  setFocusedIndex(index: number): void {
    this.focusedIndex.set(index);
  }

  selectMention(profile: NostrRecord): void {
    // Create NIP-27 compliant mention
    const mentionSelection: MentionSelection = {
      pubkey: profile.event.pubkey,
      nprofileUri: this.createNprofileUri(profile.event.pubkey),
      displayName: this.getDisplayName(profile),
    };

    this.mentionSelected.emit(mentionSelection);
  }

  private createNprofileUri(pubkey: string): string {
    try {
      // Get user's relays for this pubkey
      const relays = this.userRelaysService.getRelaysForPubkey(pubkey);

      const nprofile = nip19.nprofileEncode({
        pubkey,
        relays: relays?.slice(0, 3) || [], // Include up to 3 relay hints
      });

      return `nostr:${nprofile}`;
    } catch (error) {
      this.logger.warn('Failed to create nprofile URI, falling back to npub:', error);

      // Fallback to npub if nprofile fails
      const npub = nip19.npubEncode(pubkey);
      return `nostr:${npub}`;
    }
  }

  getDisplayName(profile: NostrRecord): string {
    return (
      profile.data?.display_name ||
      profile.data?.name ||
      this.utilities.getTruncatedNpub(profile.event.pubkey)
    );
  }

  getIdentifier(profile: NostrRecord): string | null {
    if (profile.data?.nip05) {
      return this.utilities.parseNip05(profile.data.nip05);
    }
    if (profile.data?.lud16) {
      return profile.data.lud16;
    }
    return null;
  }

  isFollowing(pubkey: string): boolean {
    return this.accountState.followingList().includes(pubkey);
  }
}