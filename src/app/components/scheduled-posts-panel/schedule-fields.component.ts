import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, DestroyRef, LOCALE_ID, afterNextRender, computed,
  inject, input, model, signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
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
  // Preserve the exact second and offset of a preset or existing signed post.
  if (day.getTime() === time.getTime()) return new Date(day);
  const date = new Date(day);
  date.setHours(time.getHours(), time.getMinutes(), 0, 0);
  // A wall time in a daylight-saving gap must not silently move to a later hour.
  return date.getHours() === time.getHours() && date.getMinutes() === time.getMinutes()
    ? date : null;
}

@Component({
  selector: 'app-schedule-fields',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    DatePipe, FormsModule, MatButtonModule, MatFormFieldModule, MatInputModule,
    MatDatepickerModule, MatTimepickerModule,
  ],
  template: `
    <div class="presets">
      <button type="button" mat-stroked-button [disabled]="disabled()" (click)="choose('hour')"
        i18n="@@scheduled.hour">Post in 1 hour</button>
      <button type="button" mat-stroked-button [disabled]="disabled()" (click)="choose('tomorrow')"
        i18n="@@scheduled.tomorrow">Post tomorrow, same time</button>
      <button type="button" mat-stroked-button [disabled]="disabled()" (click)="choose('week')"
        i18n="@@scheduled.week">Post a week from now</button>
    </div>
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
    <div class="timing">
      @let selected = date();
      @if (!selected || selected.getTime() <= now()) {
        <span class="error" i18n="@@scheduled.invalid">Choose a future time and sign the post again.</span>
      } @else if (selected.getTime() >= expiration()) {
        <span class="error" i18n="@@scheduled.expiration">Expiration must be after the scheduled time.</span>
      } @else {
        <time aria-live="polite">{{ selected | date:'mediumDate' }} · {{ selected | date:'shortTime' }} ({{ selected | date:'ZZZZ' }})</time>
        <span role="timer"><span i18n="@@scheduled.remaining">Time remaining</span> · {{ remaining() }}</span>
      }
    </div>
  `,
  styles: `
    :host { display: grid; gap: 8px; font: var(--mat-sys-body-small); }
    .presets, .timing { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .presets button { font: var(--mat-sys-label-medium); padding-inline: 10px; height: auto; min-height: 34px; }
    .timing { justify-content: space-between; }
    [role='timer'] { color: var(--mat-sys-primary); font: var(--mat-sys-label-medium); }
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
  readonly now = signal(Date.now());
  private readonly locale = inject(LOCALE_ID);
  private readonly durationUnits = ['day', 'hour', 'minute', 'second'].map(unit =>
    new Intl.NumberFormat(this.locale, { style: 'unit', unit, unitDisplay: 'short' }));
  readonly remaining = computed(() => {
    const seconds = Math.ceil(((this.date()?.getTime() ?? 0) - this.now()) / 1000);
    const minutes = Math.ceil(seconds / 60);
    const units = seconds < 60 ? [0, 0, 0, seconds] :
      [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24, minutes % 60];
    return units.map((value, index) => value > 0 ? this.durationUnits[index].format(value) : '')
      .filter(Boolean).join(' ');
  });
  private readonly scheduledDays = computed(() => new Set(this.queue.posts()
    .map(post => new Date(post.events[0].created_at * 1000).toDateString())));

  readonly dateClass = (date: Date, view: string) =>
    view === 'month' && this.scheduledDays().has(date.toDateString()) ? 'scheduled-post-day' : '';

  constructor() {
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      const timer = setInterval(() => this.now.set(Date.now()), 1000);
      destroyRef.onDestroy(() => clearInterval(timer));
    });
  }

  choose(preset: 'hour' | 'tomorrow' | 'week'): void {
    const now = Date.now();
    const date = new Date(now);
    if (preset === 'hour') date.setTime(now + 3_600_000);
    else date.setDate(date.getDate() + (preset === 'week' ? 7 : 1));
    date.setMilliseconds(0);
    this.now.set(now);
    this.fields.set({ day: date, time: date });
  }

  setDay(day: Date | null): void {
    this.fields.update(fields => ({ ...fields, day }));
  }

  setTime(time: Date | null): void {
    this.fields.update(fields => ({ ...fields, time }));
  }
}
