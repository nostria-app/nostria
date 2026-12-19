import { ChangeDetectionStrategy, Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MediaPlayerService, YouTubePlayer } from '../../../services/media-player.service';
import { YouTubeEmbedDirective } from './youtube-embed.directive';

@Component({
  imports: [YouTubeEmbedDirective],
  template: `<iframe appYouTubeEmbed (embedRejected)="rejected()" (stalledChange)="stalled($event)"></iframe>`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
class TestHost {
  readonly rejected = vi.fn();
  readonly stalled = vi.fn();
}

type PlayerApi = Awaited<ReturnType<MediaPlayerService['loadYouTubeApi']>>;
type PlayerOptions = ConstructorParameters<PlayerApi['Player']>[1];

describe('YouTubeEmbedDirective', () => {
  afterEach(() => vi.useRealTimers());

  async function setup() {
    vi.useFakeTimers();
    let events!: PlayerOptions['events'];
    class Player implements YouTubePlayer {
      constructor(_: string | HTMLIFrameElement, options: PlayerOptions) {
        events = options.events;
      }
      playVideo = vi.fn();
      pauseVideo = vi.fn();
      stopVideo = vi.fn();
      destroy = vi.fn();
    }
    const media = {
      loadYouTubeApi: async () => ({ Player }),
    } satisfies Pick<MediaPlayerService, 'loadYouTubeApi'>;
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), { provide: MediaPlayerService, useValue: media }],
    });
    const fixture = TestBed.createComponent(TestHost);
    fixture.detectChanges();
    await Promise.resolve();
    return { fixture, events, ...fixture.componentInstance };
  }

  it('offers the browser after sustained buffering and recovers without stopping the player', async () => {
    const { events, stalled, rejected } = await setup();
    events.onStateChange?.({ data: 1 });
    events.onStateChange?.({ data: 3 });
    vi.advanceTimersByTime(11_000);
    expect(stalled).not.toHaveBeenCalled();
    events.onStateChange?.({ data: -1 });
    vi.advanceTimersByTime(1_000);
    expect(stalled).toHaveBeenLastCalledWith(true);
    expect(rejected).not.toHaveBeenCalled();
    events.onStateChange?.({ data: 1 });
    expect(stalled).toHaveBeenLastCalledWith(false);
    events.onStateChange?.({ data: 2 });
    vi.advanceTimersByTime(15_000);
    expect(stalled).toHaveBeenCalledTimes(2);
  });

  it('handles startup timeouts, embed refusals and stale callbacks after teardown', async () => {
    const { fixture, events, stalled, rejected } = await setup();
    vi.advanceTimersByTime(12_000);
    expect(stalled).toHaveBeenCalledWith(true);
    events.onError?.({ data: 150 });
    expect(rejected).toHaveBeenCalledOnce();
    fixture.destroy();
    events.onError?.({ data: 101 });
    expect(rejected).toHaveBeenCalledOnce();
  });
});
