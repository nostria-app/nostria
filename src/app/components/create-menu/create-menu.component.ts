import { Component, inject, output, signal, ChangeDetectionStrategy } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { MatButtonModule } from '@angular/material/button';
import { CreateActionsService, CreateOption } from './create-actions.service';

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-create-menu',
  imports: [MatIconModule, MatButtonModule],
  templateUrl: './create-menu.component.html',
  styleUrl: './create-menu.component.scss',
})
export class CreateMenuComponent {
  private readonly actions = inject(CreateActionsService);
  readonly createOptions = this.actions.createOptions;
  readonly moreOptions = this.actions.moreOptions;
  readonly showMore = signal(false);
  readonly closed = output<void>();

  onItemClick(option: CreateOption): void {
    void this.actions.open(option);
    this.closed.emit();
  }

  toggleMore(): void {
    this.showMore.update(v => !v);
  }
}
