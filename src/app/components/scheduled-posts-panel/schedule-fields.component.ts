import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input, model } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatDatepickerModule } from '@angular/material/datepicker';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatTimepickerModule } from '@angular/material/timepicker';
import { ScheduledPostsService } from '../../services/scheduled-posts.service';

export interface ScheduleFields {
  day: Date | null;
  time: Date | null;
}

export function scheduleDate({ day, time }: ScheduleFields): Date | null {
  if (!day || !time) return null;
  const date = new Date(day);
  date.setHours(time.getHours(), time.getMinutes(), 0, 0);
  // A wall time in a daylight-saving gap must not silently move to a later hour.
  return date.getHours() === time.getHours() && date.getMinutes() === time.getMinutes()
    ? date : null;
}

@Component({
  selector: 'app-schedule-fields',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [DatePipe, FormsModule, MatFormFieldModule, MatInputModule, MatDatepickerModule, MatTimepickerModule],
  template: `
    <div class="fields">
      <mat-form-field appearance="outline" subscriptSizing="dynamic">
        <mat-label i18n="@@scheduled.dateLabel">Date</mat-label>
        <input matInput [matDatepicker]="picker" [ngModel]="fields().day"
          (ngModelChange)="setDay($event)" [min]="today()" [disabled]="disabled()" required />
        <mat-datepicker-toggle matIconSuffix [for]="picker" />
        <mat-datepicker #picker [dateClass]="dateClass" />
      </mat-form-field>
      <mat-form-field appearance="outline" subscriptSizing="dynamic">
        <mat-label i18n="@@scheduled.timeLabel">Time</mat-label>
        <input matInput [matTimepicker]="clock" [ngModel]="fields().time"
          (ngModelChange)="setTime($event)" [disabled]="disabled()" required />
        <mat-timepicker-toggle matIconSuffix [for]="clock" />
        <mat-timepicker #clock interval="15m" />
      </mat-form-field>
    </div>
    <div aria-live="polite">
      @if (!date() || date()!.getTime() <= queue.now()) {
        <span class="error" i18n="@@scheduled.invalid">Choose a future time and sign the post again.</span>
      } @else if (date()!.getTime() >= expiration()) {
        <span class="error" i18n="@@scheduled.expiration">Expiration must be after the scheduled time.</span>
      } @else {
        <time>{{ date() | date:'mediumDate' }} · {{ date() | date:'shortTime' }} ({{ date() | date:'ZZZZ' }})</time>
      }
    </div>
  `,
  styles: `
    :host { display: grid; gap: 8px; font: var(--mat-sys-body-small); }
    .fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(144px, 100%), 1fr)); gap: 8px; }
    mat-form-field { min-width: 0; }
    .error { color: var(--mat-sys-error); }
  `,
})
export class ScheduleFieldsComponent {
  readonly fields = model.required<ScheduleFields>();
  readonly disabled = input(false);
  readonly expiration = input(Infinity);
  readonly queue = inject(ScheduledPostsService);
  readonly today = computed(() => new Date(this.queue.now()));
  readonly date = computed(() => scheduleDate(this.fields()));
  private readonly scheduledDays = computed(() => new Set(this.queue.posts()
    .map(post => new Date(post.events[0].created_at * 1000).toDateString())));

  readonly dateClass = (date: Date, view: string) =>
    view === 'month' && this.scheduledDays().has(date.toDateString()) ? 'scheduled-post-day' : '';

  setDay(day: Date | null): void {
    this.fields.update(fields => ({ ...fields, day }));
  }

  setTime(time: Date | null): void {
    this.fields.update(fields => ({ ...fields, time }));
  }
}
