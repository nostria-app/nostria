import { DOCUMENT, Injectable, inject } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { EventService } from '../../services/event';
import { LayoutService } from '../../services/layout.service';

export interface CreateOption {
  label: string;
  icon: string;
  action: () => void | Promise<unknown>;
}

@Injectable({ providedIn: 'root' })
export class CreateActionsService {
  private readonly layout = inject(LayoutService);
  private readonly eventService = inject(EventService);
  private readonly snackBar = inject(MatSnackBar);
  private readonly dialog = inject(MatDialog);
  private readonly document = inject(DOCUMENT);

  readonly createOptions: CreateOption[] = [
    {
      label: $localize`:@@create.option.note:Note`,
      icon: 'create',
      action: () => this.eventService.createNote(),
    },
    {
      label: $localize`:@@create.option.article:Article`,
      icon: 'article',
      action: () => this.layout.createArticle(),
    },
    {
      label: $localize`:@@create.option.media:Media`,
      icon: 'add_photo_alternate',
      action: () => this.layout.openMediaCreatorDialog(),
    },
    {
      label: $localize`:@@create.option.message:Message`,
      icon: 'mail',
      action: () => this.layout.openMessages(),
    },
    {
      label: $localize`:@@scheduled.title:Scheduled posts`,
      icon: 'schedule_send',
      action: () => this.eventService.createNote({ initialPanel: 'scheduled-posts' }),
    },
  ];

  readonly moreOptions: CreateOption[] = [
    {
      label: $localize`:@@create.option.list:List`,
      icon: 'list',
      action: () => this.layout.createFollowSet(),
    },
    {
      label: $localize`:@@create.option.video:Video Clip`,
      icon: 'cinematic_blur',
      action: () => this.layout.openRecordVideoDialog(),
    },
    {
      label: $localize`:@@create.option.audio:Audio Clip`,
      icon: 'mic',
      action: () => this.layout.openRecordAudioDialog(),
    },
    {
      label: $localize`:@@create.option.music:Music Track`,
      icon: 'music_note',
      action: () => this.layout.openMusicUpload(),
    },
    {
      label: $localize`:@@create.option.podcast:Podcast Episode`,
      icon: 'podcasts',
      action: () => this.layout.openPodcastPublish(),
    },
    {
      label: $localize`:@@create.option.livestream:Live Stream`,
      icon: 'live_tv',
      action: () => this.layout.openLiveStreamDialog(),
    },
  ];

  async open(option: CreateOption): Promise<void> {
    // Some actions resolve on open, but Note and List wait for the dialog to close.
    let loading: ReturnType<MatSnackBar['open']> | undefined;
    const timer = setTimeout(() => {
      loading = this.snackBar.open($localize`:@@common.loading:Loading...`);
    }, 500);
    const stopLoading = () => {
      clearTimeout(timer);
      loading?.dismiss();
    };
    const opened = this.dialog.afterOpened.subscribe(stopLoading);
    try {
      await option.action();
    } catch (error) {
      console.error('Failed to open editor', option.label, error);
      // A tab left open across a deployment may reference a retired editor chunk.
      // Keep the user's work intact until they choose to refresh.
      this.snackBar.open(
        `${option.label} — ${$localize`:@@settings.logging.error:Error`}`,
        $localize`:@@scheduled.refresh:Refresh`,
        { duration: 10000 },
      ).onAction().subscribe(() => this.document.defaultView?.location.reload());
    } finally {
      opened.unsubscribe();
      stopLoading();
    }
  }
}
