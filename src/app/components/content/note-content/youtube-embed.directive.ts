import { isPlatformBrowser } from '@angular/common';
import { DestroyRef, Directive, ElementRef, inject, output, PLATFORM_ID } from '@angular/core';
import { MediaPlayerService, YouTubePlayer } from '../../../services/media-player.service';

const BUFFERING_TIMEOUT_MS = 12_000;

@Directive({ selector: 'iframe[appYouTubeEmbed]' })
export class YouTubeEmbedDirective {
  readonly embedRejected = output<void>();
  readonly stalledChange = output<boolean>();

  constructor() {
    if (!isPlatformBrowser(inject(PLATFORM_ID))) return;

    const iframe = inject<ElementRef<HTMLIFrameElement>>(ElementRef).nativeElement;
    const destroyRef = inject(DestroyRef);
    let player: YouTubePlayer | undefined;
    let timer: number | undefined;
    let stalled = false;

    const setStalled = (value: boolean) => {
      if (destroyRef.destroyed || stalled === value) return;
      stalled = value;
      this.stalledChange.emit(value);
    };
    const watchBuffering = () => {
      if (timer !== undefined || stalled || destroyRef.destroyed) return;
      timer = window.setTimeout(() => setStalled(true), BUFFERING_TIMEOUT_MS);
    };
    const stopWatching = () => {
      window.clearTimeout(timer);
      timer = undefined;
      setStalled(false);
    };

    destroyRef.onDestroy(() => {
      window.clearTimeout(timer);
      player?.destroy();
    });

    // Cover a blocked API script or a player that never gets as far as onReady.
    watchBuffering();
    inject(MediaPlayerService).loadYouTubeApi().then(api => {
      if (destroyRef.destroyed) return;
      player = new api.Player(iframe, {
        events: {
          onReady: ({ target }) => {
            if (!destroyRef.destroyed) target.playVideo();
          },
          onStateChange: ({ data }) => {
            // Unstarted (-1) and buffering (3) may alternate without playback starting.
            if (data === -1 || data === 3) watchBuffering();
            else if (data === 0 || data === 1 || data === 2) stopWatching();
          },
          onAutoplayBlocked: stopWatching,
          onError: ({ data }) => {
            if (destroyRef.destroyed) return;
            if (data === 101 || data === 150 || data === 153) this.embedRejected.emit();
            else setStalled(true);
          },
        },
      });
    }).catch(() => setStalled(true));
  }
}
