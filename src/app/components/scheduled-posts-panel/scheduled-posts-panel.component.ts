import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { DateAdapter } from '@angular/material/core';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar } from '@angular/material/snack-bar';
import { nip19 } from 'nostr-tools';
import { AccountStateService } from '../../services/account-state.service';
import { EventService } from '../../services/event';
import { UserProfileComponent } from '../user-profile/user-profile.component';
import { NostrService } from '../../services/nostr.service';
import { ScheduledPost, ScheduledPostsService, scheduledExpiration } from '../../services/scheduled-posts.service';
import { ScheduleFields, ScheduleFieldsComponent, scheduleDate } from './schedule-fields.component';

@Component({
  selector: 'app-scheduled-posts-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [DatePipe, MatButtonModule, MatIconModule, ScheduleFieldsComponent, UserProfileComponent],
  templateUrl: './scheduled-posts-panel.component.html',
  styleUrl: './scheduled-posts-panel.component.scss',
})
export class ScheduledPostsPanelComponent {
  readonly queue = inject(ScheduledPostsService);
  private readonly snackBar = inject(MatSnackBar);
  private readonly adapter = inject<DateAdapter<Date>>(DateAdapter);
  private readonly account = inject(AccountStateService);
  private readonly nostr = inject(NostrService);
  private readonly eventService = inject(EventService);
  readonly canSchedule = input(false);
  readonly accountName = input.required<string>();
  readonly useDate = output<Date>();
  readonly action = signal<{ id: string; type: 'cancel' | 'move' } | null>(null);
  readonly busy = signal(false);
  readonly fields = signal<ScheduleFields>({ day: null, time: null });
  readonly replacement = computed(() => scheduleDate(this.fields())?.getTime() ?? 0);

  readonly selected = signal<Date | null>(null);
  private readonly monthOverride = signal<Date | null>(null);
  readonly month = computed(() => {
    const first = this.queue.posts()[0];
    return this.monthOverride() ?? (first ? new Date(first.events[0].created_at * 1000) : this.today());
  });
  readonly today = computed(() => new Date(this.queue.now()));
  readonly weekdays = this.adapter.getDayOfWeekNames('short');
  readonly firstDay = this.adapter.getFirstDayOfWeek();
  readonly days = computed(() => {
    const month = this.month();
    const counts = new Map<string, number>();
    for (const post of this.queue.posts()) {
      const key = new Date(post.events[0].created_at * 1000).toDateString();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return Array.from({ length: this.adapter.getNumDaysInMonth(month) }, (_, index) => {
      const date = new Date(month.getFullYear(), month.getMonth(), index + 1);
      return {
        date,
        count: counts.get(date.toDateString()) ?? 0,
        column: index === 0 ? (date.getDay() + 7 - this.firstDay) % 7 + 1 : null,
        selected: this.adapter.sameDate(date, this.selected()),
        today: this.adapter.sameDate(date, this.today()),
      };
    });
  });
  readonly canUseDate = computed(() => {
    const day = this.selected();
    return day && this.canSchedule() && this.adapter.compareDate(day, this.today()) >= 0;
  });
  readonly visible = computed(() => {
    const day = this.selected();
    return this.queue.posts().filter(post => !day ||
      this.adapter.sameDate(day, new Date(post.events[0].created_at * 1000))).map(post => {
      const first = post.events[0];
      const expiration = scheduledExpiration(post.events);
      const author = nip19.npubEncode(first.pubkey);
      return {
        post, expiration,
        profile: first.pubkey === this.account.pubkey() ? this.account.profile() : null,
        compactAuthor: first.pubkey === this.account.pubkey()
          ? this.accountName() : author.slice(0, 12) + '…' + author.slice(-6),
        mediaCount: first.tags.filter(tag => tag[0] === 'imeta').length,
        expiresAt: Number.isFinite(expiration) ? expiration : null,
        timestamp: first.created_at * 1000,
        title: first.tags.find(tag => tag[0] === 'title')?.[1],
        relays: [...new Set(post.relayUrls.flat())],
        expired: expiration <= this.queue.now(),
        sending: post.leaseUntil > this.queue.now(),
        canEdit: !post.claim && first.pubkey === this.account.pubkey(),
      };
    });
  });

  constructor() { void this.queue.processDue(); }

  navigate(delta: number): void {
    const month = this.adapter.addCalendarMonths(this.month(), delta);
    this.select(null);
    this.monthOverride.set(month);
  }

  select(date: Date | null): void {
    this.action.set(null);
    this.selected.set(date);
    this.monthOverride.set(date);
  }

  async edit(post: ScheduledPost): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      const result = await this.eventService.createNote({ scheduledPost: post });
      if (result?.scheduledAt) this.select(new Date(result.scheduledAt * 1000));
    } finally {
      this.busy.set(false);
    }
  }

  move(post: ScheduledPost): void {
    const day = new Date(post.events[0].created_at * 1000);
    this.fields.set({ day, time: day });
    this.action.set({ id: post.id, type: 'move' });
  }

  async update(post: ScheduledPost, operation: 'cancel' | 'pause' | 'resume' | 'retry' | 'move'): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      switch (operation) {
        case 'cancel':
          await this.queue.cancel(post.id);
          break;
        case 'pause':
        case 'resume':
          await this.queue.setPaused(post.id, operation === 'pause');
          break;
        case 'retry':
          await this.queue.retry(post.id);
          break;
        case 'move': {
          const date = this.replacement();
          if (this.account.pubkey() !== post.events[0].pubkey) return;
          await this.queue.reschedule(post, date / 1000, event => this.nostr.signEvent(event));
          this.select(new Date(date));
          this.snackBar.open($localize`:@@scheduled.saved:Post scheduled on this device.`,
            undefined, { duration: 3000, verticalPosition: 'top' });
          break;
        }
      }
      this.action.set(null);
    } catch (error) {
      this.snackBar.open(error instanceof Error ? error.message :
        $localize`:@@scheduled.storageError:Unable to access scheduled posts. Check device storage and try again.`,
      undefined, { duration: 5000 });
    } finally {
      this.busy.set(false);
    }
  }
}
