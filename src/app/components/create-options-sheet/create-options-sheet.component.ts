import { Component, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { MatBottomSheetRef } from '@angular/material/bottom-sheet';
import { MatIconModule } from '@angular/material/icon';
import { MatListModule } from '@angular/material/list';
import { CreateActionsService, CreateOption } from '../create-menu/create-actions.service';

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-create-options-sheet',
  imports: [MatListModule, MatIconModule],
  templateUrl: './create-options-sheet.component.html',
  styleUrl: './create-options-sheet.component.scss',
})
export class CreateOptionsSheetComponent {
  private bottomSheetRef = inject(MatBottomSheetRef<CreateOptionsSheetComponent>);
  private readonly actions = inject(CreateActionsService);
  readonly createOptions = this.actions.createOptions;
  readonly moreOptions = this.actions.moreOptions;
  readonly showMore = signal(false);

  selectOption(option: CreateOption): void {
    void this.actions.open(option);
    this.bottomSheetRef.dismiss();
  }

  toggleMore(): void {
    this.showMore.update(v => !v);
  }
}
