import { isMusicEmbedUrl } from '../utils/music-embed-url';
import { effect, inject, signal, computed, Service } from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { Router } from '@angular/router';
import { MediaItem, OnInitialized, Playlist, PodcastProgress } from '../interfaces';
import { getYouTubeVideoId } from '../utils/url-cleaner';
import { UtilitiesService } from './utilities.service';
import { ApplicationService } from './application.service';
import { LocalStorageService } from './local-storage.service';
import { LayoutService } from './layout.service';
import { WakeLockService } from './wake-lock.service';
import { OfflineMusicService } from './offline-music.service';
import { AccountStateService } from './account-state.service';
import { AccountLocalStateService } from './account-local-state.service';
import { UserStatusService } from './user-status.service';
import { SettingsService } from './settings.service';
import {
  NativeAudioPlaybackEvent,
  NativeMediaActionEvent,
  NativeMediaSessionService,
} from './native-media-session.service';

// YouTube Player API types
export interface YouTubePlayer {
  destroy: () => void;
  playVideo: () => void;
  pauseVideo: () => void;
  stopVideo: () => void;
}

interface YouTubePlayerEvent {
  data: number;
}

interface YouTubeApi {
  Player: new (element: string | HTMLIFrameElement, config: {
    events: {
      onReady?: (event: { target: YouTubePlayer }) => void;
      onStateChange?: (event: YouTubePlayerEvent) => void;
      onError?: (event: YouTubePlayerEvent) => void;
      onAutoplayBlocked?: () => void;
    };
  }) => YouTubePlayer;
}

@Service()
export class MediaPlayerService implements OnInitialized {
  private sanitizer = inject(DomSanitizer);
  private router = inject(Router);
  utilities = inject(UtilitiesService);
  localStorage = inject(LocalStorageService);
  layout = inject(LayoutService);
  app = inject(ApplicationService);
  private wakeLockService = inject(WakeLockService);
  private offlineMusicService = inject(OfflineMusicService);
  private accountState = inject(AccountStateService);
  private accountLocalState = inject(AccountLocalStateService);
  private userStatusService = inject(UserStatusService);
  private settingsService = inject(SettingsService);
  private nativeMediaSession = inject(NativeMediaSessionService);
  media = signal<MediaItem[]>([]);
  audio?: HTMLAudioElement;
  private preloadedAudio?: HTMLAudioElement;
  private preloadedAudioIndex = -1;
  private preloadedAudioOriginalSource?: string;
  private preloadedAudioSource?: string;
  private preloadedBlobUrl?: string;
  private gaplessPreloadToken = 0;
  current = signal<MediaItem | undefined>(undefined);
  // Cache podcast positions to avoid excessive localStorage reads
  private podcastPositions = signal<Record<string, PodcastProgress>>({});
  // Track current blob URL for cleanup to prevent memory leaks
  private currentBlobUrl?: string;
  // Invalidate async cache lookups on a track switch, close or queue clear.
  private playbackGeneration = 0;
  // Track current artwork blob URL for cleanup
  private currentArtworkBlobUrl?: string;
  // Track sources where we've already retried without CORS to avoid loops
  private audioCorsFallbackRetriedSources = new Set<string>();
  // make index a signal-backed property so computed signals can react to changes
  private _index = signal<number>(0);
  get index(): number {
    return this._index();
  }
  set index(v: number) {
    this._index.set(v);
  }
  readonly MEDIA_STORAGE_KEY = 'nostria-media-queue';
  readonly PODCAST_POSITIONS_KEY = 'nostria-podcast-positions';

  // Cache for YouTube embed URLs
  private _youtubeUrlCache = new Map<string, SafeResourceUrl>();
  // Cap embed-URL caches so long-lived sessions scrolling through many feeds
  // don't accumulate an ever-growing Map of sanitized URLs.
  private readonly MEDIA_URL_CACHE_MAX = 200;
  private putLimited<T>(cache: Map<string, T>, key: string, value: T): void {
    if (cache.size >= this.MEDIA_URL_CACHE_MAX) {
      const first = cache.keys().next();
      if (!first.done) cache.delete(first.value);
    }
    cache.set(key, value);
  }

  // Convert to computed signals - consider shuffle and repeat states
  canPrevious = computed(() => {
    return this.media().length > 0;
  });
  canNext = computed(() => {
    // If shuffle or repeat is enabled, always allow navigation
    if (this.shuffle() || this.repeat() !== 'off') {
      return this.media().length > 0;
    }
    return this._index() < this.media().length - 1;
  });
  // Signal that indicates whether there are any items in the media queue
  hasQueue = computed(() => this.media().length > 0);

  // Shuffle and Repeat state
  shuffle = signal(false);
  repeat = signal<'off' | 'all' | 'one'>('off');

  // Convert to signals
  youtubeUrl = signal<SafeResourceUrl | undefined>(undefined);
  videoUrl = signal<SafeResourceUrl | undefined>(undefined);
  videoMode = signal(false);
  pausedYouTubeUrl = signal<SafeResourceUrl | undefined>(undefined);
  playbackRate = signal(1.0);

  // Signals for time and duration
  currentTimeSig = signal(0);
  durationSig = signal(0);

  // Signal for paused state - updated by play/pause actions and video element events
  private _isPaused = signal(true);
  readonly isMusicPlaying = computed(() => this.current()?.type === 'Music' && !this._isPaused());

  // Video element reference
  private videoElement?: HTMLVideoElement;

  // HLS instance for live streaming
  private hlsInstance?: any;

  // HLS Quality levels
  hlsQualityLevels = signal<{ index: number; label: string; height?: number; bitrate?: number }[]>([]);
  hlsCurrentQuality = signal<number>(-1); // -1 = auto

  // Flag to track if video/HLS playback has been initialized for current item
  private videoPlaybackInitialized = false;

  private _isFullscreen = signal(false);

  isFullscreen = this._isFullscreen.asReadonly();

  // YouTube Player API reference
  private youtubePlayer?: YouTubePlayer;
  private youtubeApiLoadingPromise: Promise<YouTubeApi> | null = null;

  // Throttling for podcast position saves
  private lastPodcastPositionSave = 0;
  private readonly PODCAST_SAVE_INTERVAL = 2000; // Save every 2 seconds
  private readonly POSITION_SAFETY_MARGIN_SECONDS = 2; // Buffer before end of media
  private readonly NATIVE_TIMELINE_SYNC_INTERVAL = 5000;
  private lastNativeTimelineSync = 0;
  private nativeAndroidAudioActive = false;
  private nativeAndroidAudioSource?: string;
  private nativeAndroidAudioFallbackAttempted = false;

  // Flag to track if media session handlers have been initialized
  private mediaSessionInitialized = false;

  private handleAudioRateChange = () => {
    if (this.audio) {
      this.playbackRate.set(this.audio.playbackRate);
    }
  };

  /**
   * Check if the Media Session API is supported
   * The Media Session API is not available in some embedded WebViews (e.g., Keychat on Android)
   */
  private get isMediaSessionSupported(): boolean {
    return !!(typeof navigator !== 'undefined' && navigator.mediaSession);
  }

  constructor() {
    this.nativeMediaSession.setActionHandler(event => {
      void this.handleNativeMediaAction(event);
    });
    this.nativeMediaSession.setPlaybackStateHandler(event => {
      this.handleNativePlaybackState(event);
    });

    if (!this.app.isBrowser()) {
      return;
    }

    effect(() => {
      if (this.app.initialized()) {
        this.initialize();
      }
    });
  }

  private handleNativePlaybackState(event: NativeAudioPlaybackEvent): void {
    if (!this.nativeAndroidAudioActive) {
      return;
    }

    if (typeof event.position === 'number' && Number.isFinite(event.position)) {
      this.currentTimeSig.set(event.position);
    }

    if (typeof event.duration === 'number' && Number.isFinite(event.duration) && event.duration > 0) {
      const previousDuration = this.durationSig();
      this.durationSig.set(event.duration);

      const currentItem = this.current();
      if (currentItem?.type === 'Music' && previousDuration <= 0) {
        this.publishMusicStatusForItem(currentItem);
      }
    }

    if (typeof event.playbackSpeed === 'number' && Number.isFinite(event.playbackSpeed) && event.playbackSpeed > 0) {
      this.playbackRate.set(event.playbackSpeed);
    }

    if (typeof event.isPlaying === 'boolean') {
      this._isPaused.set(!event.isPlaying);
      if (this.isMediaSessionSupported) {
        navigator.mediaSession.playbackState = event.isPlaying ? 'playing' : 'paused';
      }
    }

    const currentItem = this.current();
    if (currentItem?.type === 'Podcast' && typeof event.position === 'number') {
      const now = Date.now();
      if (now - this.lastPodcastPositionSave >= this.PODCAST_SAVE_INTERVAL) {
        this.savePodcastPosition(currentItem.source, event.position, event.duration);
        this.lastPodcastPositionSave = now;
      }
    }

    if (event.error) {
      console.error('Native Android audio playback error:', event.error);
      if (!this.nativeAndroidAudioFallbackAttempted) {
        this.nativeAndroidAudioFallbackAttempted = true;
        void this.fallbackFromNativeAndroidAudio();
      }
    }

    if (event.ended) {
      this.handleMediaEnded();
    }
  }

  private canUseNativeAndroidAudio(source: string, file: MediaItem): boolean {
    const isAndroid = this.nativeMediaSession.isAndroidRuntime();
    const type = file.type;
    const normalizedSource = source.trim().toLowerCase();
    const badScheme = normalizedSource.startsWith('blob:')
      || normalizedSource.startsWith('data:')
      || normalizedSource.startsWith('file:');
    if (!isAndroid) return false;
    if (!(type === 'Music' || type === 'Podcast')) return false;
    if (badScheme) return false;
    return true;
  }

  private normalizeNativeAudioSource(source: string): string {
    if (!this.app.isBrowser()) {
      return source;
    }

    try {
      return new URL(source, window.location.origin).toString();
    } catch {
      return source;
    }
  }

  private async startHtmlAudioPlayback(file: MediaItem, audioSource: string, prioritizeImmediateStart: boolean): Promise<void> {
    const generation = this.playbackGeneration;
    let resolvedAudioSource = audioSource;
    const preloadedAudio = this.consumePreloadedAudioForCurrentItem(file);

    if (preloadedAudio) {
      const previousAudio = this.audio;
      this.audio = preloadedAudio.audio;
      this.copyAudioSettings(previousAudio, this.audio);
      resolvedAudioSource = preloadedAudio.source;
    } else if (!prioritizeImmediateStart && (file.type === 'Podcast' || file.type === 'Music')) {
      if (this.shouldResolveAudioUrlViaFetch(resolvedAudioSource)) {
        try {
          resolvedAudioSource = await this.resolveAudioUrl(resolvedAudioSource, blobUrl => {
            if (generation === this.playbackGeneration) this.currentBlobUrl = blobUrl;
            else URL.revokeObjectURL(blobUrl);
          });
          if (generation !== this.playbackGeneration) return;
        } catch (err) {
          console.warn('Failed to resolve audio URL, using original source:', err);
        }
      }
    }

    if (!this.audio) {
      this.audio = new Audio();
      this.setAudioCrossOrigin(this.audio, resolvedAudioSource);
      this.audio.preload = 'auto';
      this.audio.src = resolvedAudioSource;
      this.audio.addEventListener('ratechange', this.handleAudioRateChange);
    } else {
      if (!preloadedAudio) {
        this.setAudioCrossOrigin(this.audio, resolvedAudioSource);
        this.audio.preload = 'auto';
        this.audio.src = resolvedAudioSource;
      }
    }

    this.audioCorsFallbackRetriedSources.delete(this.audio.src);
    this.playbackRate.set(this.audio.playbackRate);
    this.audio.addEventListener('ratechange', this.handleAudioRateChange);
    this.audio.addEventListener('ended', this.handleMediaEnded);
    this.audio.addEventListener('timeupdate', this.handleTimeUpdate);
    this.audio.addEventListener('loadedmetadata', this.handleLoadedMetadata);
    this.audio.addEventListener('error', this.handleAudioError);

    // A preloaded track can have fired loadedmetadata before listeners were attached.
    if (preloadedAudio && this.audio.readyState >= HTMLMediaElement.HAVE_METADATA) {
      this.handleLoadedMetadata();
    }

    try {
      await this.audio.play();
    } catch (error) {
      if (generation !== this.playbackGeneration) return;
      this._isPaused.set(true);
      throw error;
    }
    if (generation === this.playbackGeneration) this._isPaused.set(false);
  }

  private async fallbackFromNativeAndroidAudio(): Promise<void> {
    const currentItem = this.current();
    const nativeSource = this.nativeAndroidAudioSource;
    if (!currentItem || !nativeSource || this.videoMode()) {
      return;
    }

    try {
      const generation = this.playbackGeneration;
      this.nativeAndroidAudioActive = false;
      await this.nativeMediaSession.stopAudio();
      if (generation !== this.playbackGeneration) return;
      await this.startHtmlAudioPlayback(currentItem, nativeSource, false);
      if (generation !== this.playbackGeneration) return;
      this.syncNativeMediaState();
    } catch (error) {
      console.error('Failed to fall back from native Android audio playback:', error);
    }
  }

  /**
   * Initialize Media Session API handlers
   * 
   * This method is called lazily when playback starts (not during service construction)
   * to avoid crashes during Angular bootstrap in environments where the Media Session API
   * is not available (e.g., embedded Android WebViews like Keychat).
   * 
   * The Media Session API allows integration with system media controls (play/pause buttons,
   * lock screen controls, etc.), but is not universally supported. This method:
   * - Checks if the API is supported before attempting to use it
   * - Sets up action handlers for play, pause, seek, and track navigation
   * - Only initializes once (tracked by mediaSessionInitialized flag)
   * - Catches and logs any initialization errors without crashing the app
   * 
   * @see isMediaSessionSupported for feature detection logic
   */
  private initializeMediaSession(): void {
    // Skip if already initialized or not supported
    if (this.mediaSessionInitialized || !this.isMediaSessionSupported) {
      return;
    }

    try {
      navigator.mediaSession.setActionHandler('play', async () => {
        // Use the centralized resume method
        await this.resume();
      });

      navigator.mediaSession.setActionHandler('pause', () => {
        // Use the centralized pause method
        this.pause();
      });

      navigator.mediaSession.setActionHandler('seekbackward', () => {
        this.rewind(10);
      });

      navigator.mediaSession.setActionHandler('seekforward', () => {
        this.forward(10);
      });

      navigator.mediaSession.setActionHandler('previoustrack', () => {
        if (this.canPrevious()) {
          this.previous();
        }
      });

      navigator.mediaSession.setActionHandler('nexttrack', () => {
        if (this.canNext()) {
          this.next();
        }
      });

      this.mediaSessionInitialized = true;
    } catch (error) {
      console.warn('Failed to initialize Media Session API handlers:', error);
    }
  }

  private async handleNativeMediaAction(event: NativeMediaActionEvent): Promise<void> {
    switch (event.action) {
      case 'play':
        if (this.current()) {
          await this.resume();
        } else if (this.hasQueue()) {
          await this.start();
        }
        break;
      case 'toggle':
        if (this.paused) {
          if (this.current()) {
            await this.resume();
          } else if (this.hasQueue()) {
            await this.start();
          }
        } else {
          this.pause();
        }
        break;
      case 'pause':
      case 'stop':
        this.pause();
        break;
      case 'next':
        if (this.canNext()) {
          this.next();
        }
        break;
      case 'previous':
        if (this.canPrevious()) {
          this.previous();
        }
        break;
      case 'seek':
        if (typeof event.seekPosition === 'number') {
          this.seekToPosition(event.seekPosition);
        }
        break;
    }
  }

  private getCurrentPlaybackPosition(): number | undefined {
    if (this.videoMode() && this.videoElement && Number.isFinite(this.videoElement.currentTime)) {
      return this.videoElement.currentTime;
    }

    if (!this.nativeAndroidAudioActive && this.audio && Number.isFinite(this.audio.currentTime)) {
      return this.audio.currentTime;
    }

    const position = this.currentTimeSig();
    return Number.isFinite(position) ? position : undefined;
  }

  private getCurrentPlaybackDuration(): number | undefined {
    if (this.videoMode() && this.videoElement && Number.isFinite(this.videoElement.duration) && this.videoElement.duration > 0) {
      return this.videoElement.duration;
    }

    if (!this.nativeAndroidAudioActive && this.audio && Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
      return this.audio.duration;
    }

    const duration = this.durationSig();
    return Number.isFinite(duration) && duration > 0 ? duration : undefined;
  }

  private canSeekCurrentItem(item: MediaItem | undefined): boolean {
    if (!item || item.isLiveStream) {
      return false;
    }

    return item.type !== 'YouTube' && item.type !== 'LiveKit' && item.type !== 'External';
  }

  private syncNativeMediaState(): void {
    const currentItem = this.current();
    if (!currentItem) {
      void this.nativeMediaSession.clear();
      return;
    }

    void this.nativeMediaSession.updateState({
      title: currentItem.title,
      artist: currentItem.artist,
      album: 'Nostria',
      artworkUrl: currentItem.artwork,
      duration: this.getCurrentPlaybackDuration(),
      position: this.getCurrentPlaybackPosition(),
      playbackSpeed: this.playbackRate(),
      isPlaying: !this.paused,
      canPrev: this.canPrevious(),
      canNext: this.canNext(),
      canSeek: this.canSeekCurrentItem(currentItem),
    });
  }

  private syncNativeTimeline(force = false): void {
    const currentItem = this.current();
    if (!currentItem || !this.canSeekCurrentItem(currentItem)) {
      return;
    }

    const now = Date.now();
    if (!force && now - this.lastNativeTimelineSync < this.NATIVE_TIMELINE_SYNC_INTERVAL) {
      return;
    }

    this.lastNativeTimelineSync = now;

    void this.nativeMediaSession.updateTimeline({
      position: this.getCurrentPlaybackPosition(),
      duration: this.getCurrentPlaybackDuration(),
      playbackSpeed: this.playbackRate(),
    });
  }

  private seekToPosition(position: number): void {
    if (!Number.isFinite(position)) return;
    const duration = this.getCurrentPlaybackDuration();
    const clamped = Math.max(0, Math.min(position, duration ?? Infinity));

    if (this.videoMode() && this.videoElement) {
      this.videoElement.currentTime = clamped;
    } else if (this.nativeAndroidAudioActive) {
      void this.nativeMediaSession.seekAudio(clamped);
    } else if (this.audio) {
      this.audio.currentTime = clamped;
    } else {
      return;
    }
    this.currentTimeSig.set(clamped);
    this.syncNativeTimeline(true);
  }

  initialize(): void {
    const pubkey = this.accountState.pubkey();

    // Load media queue
    const mediaQueueJson = this.localStorage.getItem(this.MEDIA_STORAGE_KEY);
    if (mediaQueueJson && mediaQueueJson !== '' && mediaQueueJson !== 'undefined') {
      try {
        const parsed = JSON.parse(mediaQueueJson);

        // Check if it's the old format (array) or new format (Record<pubkey, MediaItem[]>)
        if (Array.isArray(parsed)) {
          // Old format: migrate to new format
          console.log('Migrating media queue from old format to new pubkey-keyed format');
          const allQueues: Record<string, MediaItem[]> = {};
          if (pubkey && parsed.length > 0) {
            allQueues[pubkey] = parsed;
          }
          this.localStorage.setItem(this.MEDIA_STORAGE_KEY, JSON.stringify(allQueues));
          this.media.set(pubkey ? (allQueues[pubkey] || []) : []);
        } else {
          // New format: Record<pubkey, MediaItem[]>
          const allQueues = parsed as Record<string, MediaItem[]>;
          this.media.set(pubkey ? (allQueues[pubkey] || []) : []);
        }
      } catch {
        this.media.set([]);
      }
    }

    // Load podcast positions cache
    const positionsJson = this.localStorage.getItem(this.PODCAST_POSITIONS_KEY);
    if (positionsJson && positionsJson !== 'undefined') {
      try {
        const parsed = JSON.parse(positionsJson);

        // Check if it's the old format (flat Record<url, PodcastProgress>) or new format (Record<pubkey, Record<url, PodcastProgress>>)
        // Old format has string keys that look like URLs, new format has pubkey keys
        const firstKey = Object.keys(parsed)[0];
        const isOldFormat = firstKey && (firstKey.startsWith('http') || firstKey.startsWith('/'));

        if (isOldFormat) {
          // Old format: migrate to new format
          console.log('Migrating podcast positions from old format to new pubkey-keyed format');
          const allPositions: Record<string, Record<string, PodcastProgress>> = {};
          if (pubkey) {
            allPositions[pubkey] = parsed as Record<string, PodcastProgress>;
          }
          this.localStorage.setItem(this.PODCAST_POSITIONS_KEY, JSON.stringify(allPositions));
          this.podcastPositions.set(pubkey ? (allPositions[pubkey] || {}) : {});
        } else {
          // New format: Record<pubkey, Record<url, PodcastProgress>>
          const allPositions = parsed as Record<string, Record<string, PodcastProgress>>;
          this.podcastPositions.set(pubkey ? (allPositions[pubkey] || {}) : {});
        }
      } catch {
        this.podcastPositions.set({});
      }
    }
  }

  async loadYouTubeApi(): Promise<YouTubeApi> {
    if (!this.app.isBrowser()) throw new Error('YouTube playback requires a browser');

    const windowWithYouTube = window as unknown as {
      YT?: YouTubeApi;
      onYouTubeIframeAPIReady?: () => void;
    };

    if (windowWithYouTube.YT?.Player) {
      return windowWithYouTube.YT;
    }

    if (this.youtubeApiLoadingPromise) {
      return this.youtubeApiLoadingPromise;
    }

    this.youtubeApiLoadingPromise = new Promise<YouTubeApi>((resolve, reject) => {
      const existingReadyCallback = windowWithYouTube.onYouTubeIframeAPIReady;

      windowWithYouTube.onYouTubeIframeAPIReady = () => {
        windowWithYouTube.onYouTubeIframeAPIReady = existingReadyCallback;
        this.youtubeApiLoadingPromise = null;
        if (windowWithYouTube.YT?.Player) resolve(windowWithYouTube.YT);
        else reject(new Error('YouTube player unavailable'));
        existingReadyCallback?.();
      };

      const scriptSrc = 'https://www.youtube.com/iframe_api';
      const existingScript = document.querySelector(`script[src="${scriptSrc}"]`) as HTMLScriptElement | null;

      if (existingScript) {
        return;
      }

      const script = document.createElement('script');
      script.src = scriptSrc;
      script.onerror = () => {
        script.remove();
        windowWithYouTube.onYouTubeIframeAPIReady = existingReadyCallback;
        this.youtubeApiLoadingPromise = null;
        reject(new Error('Failed to load YouTube IFrame API'));
      };

      document.head.appendChild(script);
    });

    return this.youtubeApiLoadingPromise;
  }

  private initYouTubePlayer(YT: YouTubeApi): void {
    // If player already exists, just clear the reference (don't destroy - it removes the iframe!)
    // Angular will replace the iframe when the src binding changes
    if (this.youtubePlayer) {
      console.log('Clearing existing YouTube player reference for new iframe');
      this.youtubePlayer = undefined;
    }

    // Poll for iframe to be in DOM with src attribute set (meaning Angular has rendered it)
    let attempts = 0;
    const maxAttempts = 20;
    const pollInterval = 100;

    const checkIframe = () => {
      const iframe = document.getElementById('ytplayer') as HTMLIFrameElement | null;

      if (!iframe) {
        attempts++;
        if (attempts < maxAttempts) {
          setTimeout(checkIframe, pollInterval);
        } else {
          console.warn('YouTube iframe not found after polling');
        }
        return;
      }

      // Check if iframe has a src (meaning Angular has set it)
      if (!iframe.src || iframe.src === 'about:blank') {
        attempts++;
        if (attempts < maxAttempts) {
          setTimeout(checkIframe, pollInterval);
        } else {
          console.warn('YouTube iframe src not set after polling');
        }
        return;
      }

      // Iframe is ready, initialize player
      try {
        this.youtubePlayer = new YT.Player('ytplayer', {
          events: {
            onStateChange: (event: YouTubePlayerEvent) => {
              // YT.PlayerState.ENDED = 0
              if (event.data === 0) {
                console.log('YouTube video ended');
                this.handleMediaEnded();
              }
            },
            onError: (event: { data: number }) => {
              console.warn('YouTube player error:', event.data);
              // Error codes: 2=invalid param, 5=HTML5 error, 100=not found, 101/150=not embeddable
              // Auto-advance to next video on error
              if (this.canNext()) {
                console.log('Skipping failed video, advancing to next');
                this.next();
              }
            },
          },
        });
        console.log('YouTube player initialized');
      } catch (error) {
        console.error('Error initializing YouTube player:', error);
      }
    };

    // Start polling
    checkIframe();
  }

  /**
   * Exit the media player and clean up resources.
   * 
   * Navigation behavior:
   * - Fullscreen mode on stream route: Navigates to /streams
   * - Footer mode (small player): Just closes, no navigation
   * - All other cases: Just closes, no navigation
   */
  exit() {
    console.log('Exiting media player and hiding footer');

    // NIP-38: Clear music status when player is closed
    const exitingItem = this.current();
    if (exitingItem?.type === 'Music' && this.accountState.pubkey() && this.settingsService.settings().publishMusicStatus !== false) {
      this.userStatusService.clearMusicStatus().catch(err => {
        console.warn('[MediaPlayer] Failed to clear music status on exit:', err);
      });
    }

    // Check if we're on a stream route and in fullscreen mode
    const currentUrl = this.router.url;
    const isStreamRoute = currentUrl.startsWith('/stream/');
    const isFullscreen = this.layout.fullscreenMediaPlayer();

    // Use the centralized cleanup method
    this.cleanupCurrentMedia();

    // Clean up audio completely
    if (this.audio) {
      this.audio.removeEventListener('ratechange', this.handleAudioRateChange);
      this.audio.removeEventListener('ended', this.handleMediaEnded);
      this.audio.pause();
      this.audio.src = '';
      this.audio = undefined;
    }
    this.clearGaplessPreload();

    // Clean up video element
    if (this.videoElement) {
      this.videoElement.removeEventListener('ended', this.handleMediaEnded);
      this.setVideoElement(undefined);
    }

    // Destroy YouTube player completely on exit
    if (this.youtubePlayer && typeof (this.youtubePlayer as { destroy?: () => void }).destroy === 'function') {
      try {
        (this.youtubePlayer as { destroy: () => void }).destroy();
        this.youtubePlayer = undefined;
      } catch (error) {
        console.error('Error destroying YouTube player:', error);
      }
    }

    // Reset all state
    this.index = -1;
    this.current.set(undefined);
    this.videoMode.set(false);
    this.youtubeUrl.set(undefined);
    this.videoUrl.set(undefined);
    this.pausedYouTubeUrl.set(undefined);
    this._isFullscreen.set(false);
    this._isPaused.set(true);

    // Clear media queue
    // this.media.set([]);

    // Hide the media player footer and exit fullscreen mode
    this.layout.showMediaPlayer.set(false);
    this.layout.fullscreenMediaPlayer.set(false);
    this.layout.mediaPlayerInSidebar.set(false);
    this.layout.mediaPlayerInToolbar.set(false);

    // On mobile, flip the cube back to the nav face
    if (this.layout.isHandset()) {
      this.layout.setCubePlayerFace(false);
    }

    // Clear saved queue from localStorage
    // this.localStorage.removeItem(this.MEDIA_STORAGE_KEY);

    // Update media session
    if (this.isMediaSessionSupported) {
      navigator.mediaSession.playbackState = 'none';
    }

    console.log('Media player completely exited and hidden');

    // Only navigate to /streams if we were in fullscreen mode on a stream route
    // In footer mode (small player), just close without navigation
    if (isStreamRoute && isFullscreen) {
      console.log('[MediaPlayer] Navigating to /streams from fullscreen stream view');
      this.router.navigate(['/streams']);
    }
  }

  playPlaylist(playlist: Playlist): void {
    console.log('Playing playlist:', playlist.title);

    if (playlist.tracks.length === 0) {
      console.warn('No tracks in playlist');
      return;
    }

    // Clear current queue
    this.clearQueue();

    // Convert playlist tracks to MediaItems
    const mediaItems: MediaItem[] = playlist.tracks.map((track, index) => ({
      source: track.url,
      title: track.title || `Track ${index + 1}`,
      artist: track.artist || 'Unknown Artist',
      artwork: track.artwork || '/icons/icon-192x192.png',
      type: this.getMediaType(track.url),
    }));

    // Play first track and add rest to queue
    if (mediaItems.length > 0) {
      this.play(mediaItems[0]);

      // Add remaining tracks to queue
      for (let i = 1; i < mediaItems.length; i++) {
        this.enque(mediaItems[i]);
      }
    }
  }

  addPlaylistToQueue(playlist: Playlist): void {
    console.log('Adding playlist to queue:', playlist.title);

    if (playlist.tracks.length === 0) {
      console.warn('No tracks in playlist');
      return;
    }

    // Convert playlist tracks to MediaItems and add to queue
    const mediaItems: MediaItem[] = playlist.tracks.map((track, index) => ({
      source: track.url,
      title: track.title || `Track ${index + 1}`,
      artist: track.artist || 'Unknown Artist',
      artwork: track.artwork || '/icons/icon-192x192.png',
      type: this.getMediaType(track.url),
    }));

    // Add all tracks to queue
    mediaItems.forEach(item => {
      this.enque(item);
    });
  }

  private getMediaType(url: string): 'Music' | 'Podcast' | 'YouTube' | 'Video' | 'HLS' | 'LiveKit' | 'External' {
    if (!url) return 'Music';

    // Check for YouTube URLs
    if (url.includes('youtube.com') || url.includes('youtu.be')) {
      return 'YouTube';
    }

    // Check for CornyChat/External streams
    if (url.toLowerCase().includes('cornychat')) {
      return 'External';
    }

    // Check for LiveKit streams
    if (url.toLowerCase().startsWith('wss+livekit')) {
      return 'LiveKit';
    }

    // Check for HLS streams (.m3u8)
    if (url.toLowerCase().includes('.m3u8')) {
      return 'HLS';
    }

    // Check for video file extensions
    const videoExtensions = ['.mp4', '.webm', '.ogg', '.avi', '.mov', '.wmv', '.flv', '.mkv', '.qt'];
    const lowercaseUrl = url.toLowerCase();
    if (videoExtensions.some(ext => lowercaseUrl.includes(ext))) {
      return 'Video';
    }

    // Default to Music for music playlists
    return 'Music';
  }

  private shouldAutoExpandForVideo(file: MediaItem): boolean {
    return ['YouTube', 'Video', 'HLS', 'LiveKit', 'External'].includes(file.type);
  }

  private hasMusicVideo(file: MediaItem): boolean {
    return file.type === 'Music' && !!file.video?.trim();
  }

  private resolveExpandedPlayerState(nextFile: MediaItem, previousFile?: MediaItem, wasExpanded = this.layout.expandedMediaPlayer()): boolean {
    if (this.shouldAutoExpandForVideo(nextFile)) {
      return true;
    }

    if (this.hasMusicVideo(nextFile)) {
      return wasExpanded;
    }

    if (nextFile.type === 'Music') {
      return wasExpanded;
    }

    return false;
  }

  play(file: MediaItem) {
    const previousFile = this.current();
    this.layout.showMediaPlayer.set(true);
    this.layout.expandedMediaPlayer.set(this.resolveExpandedPlayerState(file, previousFile));

    // Add the file to the queue
    this.media.update(files => [...files, file]);

    // Set index to the newly added item (last in queue)
    this.index = this.media().length - 1;

    // Save the queue so it persists across app reloads
    this.save();

    this.start();
  }

  replaceQueue(files: MediaItem[], startIndex = 0) {
    if (files.length === 0) {
      return;
    }

    const safeStartIndex = Math.min(Math.max(startIndex, 0), files.length - 1);
    const previousFile = this.current();
    const wasExpanded = this.layout.expandedMediaPlayer();

    this.clearQueue();

    this.layout.showMediaPlayer.set(true);
    this.layout.expandedMediaPlayer.set(this.resolveExpandedPlayerState(files[safeStartIndex], previousFile, wasExpanded));

    this.media.set([...files]);
    this.index = safeStartIndex;

    void this.save();
    this.start();
  }

  enque(file: MediaItem) {
    // TODO: Clean the file.source URL!
    // this.layout.showMediaPlayer.set(true);
    this.media.update(files => [...files, file]);
    this.save();
    this.syncNativeMediaState();
    this.scheduleGaplessPreload();
  }

  dequeue(file: MediaItem) {
    this.media.update(files => {
      const index = files.findIndex(e => e === file);
      if (index === -1) {
        return files;
      }
      return files.filter((_, i) => i !== index);
    });
    this.save();
    this.syncNativeMediaState();
    this.scheduleGaplessPreload();
  }

  async save() {
    const pubkey = this.accountState.pubkey();
    if (!pubkey) return;

    // Load existing data for all accounts
    let allQueues: Record<string, MediaItem[]> = {};
    const stored = this.localStorage.getItem(this.MEDIA_STORAGE_KEY);
    if (stored && stored !== '' && stored !== 'undefined') {
      try {
        const parsed = JSON.parse(stored);
        // Handle old format (array) - just replace with new format
        if (!Array.isArray(parsed)) {
          allQueues = parsed as Record<string, MediaItem[]>;
        }
      } catch {
        allQueues = {};
      }
    }

    // Update current user's queue
    if (this.media().length === 0) {
      delete allQueues[pubkey];
    } else {
      allQueues[pubkey] = this.media();
    }

    // Save or remove if empty
    if (Object.keys(allQueues).length === 0) {
      this.localStorage.removeItem(this.MEDIA_STORAGE_KEY);
    } else {
      this.localStorage.setItem(this.MEDIA_STORAGE_KEY, JSON.stringify(allQueues));
    }
  }

  /**
   * Get current timestamp in Nostr format (seconds since epoch)
   */
  private getCurrentNostrTimestamp(): number {
    return Math.floor(Date.now() / 1000);
  }

  /**
   * Resolve an audio URL by following redirects and creating a blob URL with proper MIME type.
   * This fixes issues where servers redirect to URLs with generic extensions like .bin,
   * which browsers can't identify as audio files.
   * @param url The original audio URL
   * @returns A blob URL with proper MIME type, or the original URL if resolution fails
   */
  private async resolveAudioUrl(
    url: string,
    trackBlobUrl: (blobUrl: string) => void
  ): Promise<string> {
    try {
      const response = await fetch(url);
      if (!response.ok) {
        console.warn(`Failed to fetch audio: ${response.status} ${response.statusText}`);
        return url;
      }

      // Get the content-type from headers
      const contentType = response.headers.get('content-type');
      console.log(`Resolved audio URL, content-type: ${contentType}, final URL: ${response.url}`);

      // If we have a valid audio content-type, create a blob URL
      if (contentType && (contentType.startsWith('audio/') || contentType === 'application/ogg')) {
        const blob = await response.blob();
        const blobUrl = URL.createObjectURL(blob);
        trackBlobUrl(blobUrl);
        console.log(`Created blob URL for audio with MIME type: ${blob.type}`);
        return blobUrl;
      }

      // If content-type is generic (like application/octet-stream) but URL suggests audio,
      // try to infer the type from the original URL extension
      const originalExt = url.split('?')[0].split('.').pop()?.toLowerCase();
      const mimeTypes: Record<string, string> = {
        'mp3': 'audio/mpeg',
        'ogg': 'audio/ogg',
        'oga': 'audio/ogg',
        'opus': 'audio/opus',
        'wav': 'audio/wav',
        'flac': 'audio/flac',
        'm4a': 'audio/mp4',
        'aac': 'audio/aac',
        'webm': 'audio/webm',
      };

      if (originalExt && mimeTypes[originalExt]) {
        const blob = await response.blob();
        // Create a new blob with the correct MIME type
        const typedBlob = new Blob([blob], { type: mimeTypes[originalExt] });
        const blobUrl = URL.createObjectURL(typedBlob);
        trackBlobUrl(blobUrl);
        console.log(`Created blob URL with inferred MIME type: ${mimeTypes[originalExt]}`);
        return blobUrl;
      }

      // Fallback: return the final URL after redirects
      return response.url;
    } catch (error) {
      console.error('Error resolving audio URL:', error);
      return url;
    }
  }

  /**
   * Save the current playback position for a podcast
   * @param url The media file URL used as unique identifier
   * @param position The current playback position in seconds
   * @param duration Optional total duration in seconds
   */
  savePodcastPosition(url: string, position: number, duration?: number): void {
    // Validate inputs
    if (typeof url !== 'string' || url.trim() === '' || typeof position !== 'number' || position < 0 || !isFinite(position)) {
      return;
    }

    const pubkey = this.accountState.pubkey();
    if (!pubkey) return;

    try {
      const positions = { ...this.podcastPositions() };

      // Get existing progress or create new
      const existing = positions[url] || { position: 0, lastListenedAt: 0, completed: false };

      // Update progress
      positions[url] = {
        position,
        duration: duration || existing.duration,
        lastListenedAt: this.getCurrentNostrTimestamp(),
        completed: existing.completed, // Preserve completed status
      };

      // Update the signal cache
      this.podcastPositions.set(positions);

      // Load existing data for all accounts and save
      let allPositions: Record<string, Record<string, PodcastProgress>> = {};
      const stored = this.localStorage.getItem(this.PODCAST_POSITIONS_KEY);
      if (stored && stored !== 'undefined') {
        try {
          const parsed = JSON.parse(stored);
          // Handle old format - just replace with new format
          const firstKey = Object.keys(parsed)[0];
          const isOldFormat = firstKey && (firstKey.startsWith('http') || firstKey.startsWith('/'));
          if (!isOldFormat) {
            allPositions = parsed as Record<string, Record<string, PodcastProgress>>;
          }
        } catch {
          allPositions = {};
        }
      }

      allPositions[pubkey] = positions;
      this.localStorage.setItem(this.PODCAST_POSITIONS_KEY, JSON.stringify(allPositions));
    } catch (error) {
      console.error('Error saving podcast position:', error);
    }
  }

  /**
   * Restore the playback position for a podcast
   * @param url The media file URL used as unique identifier
   * @returns The saved position in seconds, or 0 if not found
   */
  restorePodcastPosition(url: string): number {
    const progress = this.podcastPositions()[url];
    return progress?.position || 0;
  }

  /**
   * Get full podcast progress data
   * @param url The media file URL used as unique identifier
   * @returns The podcast progress data or null if not found
   */
  getPodcastProgress(url: string): PodcastProgress | null {
    return this.podcastPositions()[url] || null;
  }

  /**
   * Mark a podcast as completed/listened
   * @param url The media file URL used as unique identifier
   * @param completed Whether the podcast is completed
   */
  setPodcastCompleted(url: string, completed: boolean): void {
    const pubkey = this.accountState.pubkey();
    if (!pubkey) return;

    try {
      const positions = { ...this.podcastPositions() };

      // Get existing progress or create new
      const existing = positions[url] || {
        position: 0,
        lastListenedAt: this.getCurrentNostrTimestamp(),
        completed: false
      };

      // Update completed status
      positions[url] = {
        ...existing,
        completed,
        lastListenedAt: this.getCurrentNostrTimestamp(),
      };

      // Update the signal cache
      this.podcastPositions.set(positions);

      // Load existing data for all accounts and save
      let allPositions: Record<string, Record<string, PodcastProgress>> = {};
      const stored = this.localStorage.getItem(this.PODCAST_POSITIONS_KEY);
      if (stored && stored !== 'undefined') {
        try {
          const parsed = JSON.parse(stored);
          const firstKey = Object.keys(parsed)[0];
          const isOldFormat = firstKey && (firstKey.startsWith('http') || firstKey.startsWith('/'));
          if (!isOldFormat) {
            allPositions = parsed as Record<string, Record<string, PodcastProgress>>;
          }
        } catch {
          allPositions = {};
        }
      }

      allPositions[pubkey] = positions;
      this.localStorage.setItem(this.PODCAST_POSITIONS_KEY, JSON.stringify(allPositions));
    } catch (error) {
      console.error('Error setting podcast completed status:', error);
    }
  }

  /**
   * Reset podcast progress (clear position and completed status)
   * @param url The media file URL used as unique identifier
   */
  resetPodcastProgress(url: string): void {
    const pubkey = this.accountState.pubkey();
    if (!pubkey) return;

    try {
      const positions = { ...this.podcastPositions() };
      delete positions[url];

      // Update the signal cache
      this.podcastPositions.set(positions);

      // Load existing data for all accounts and save
      let allPositions: Record<string, Record<string, PodcastProgress>> = {};
      const stored = this.localStorage.getItem(this.PODCAST_POSITIONS_KEY);
      if (stored && stored !== 'undefined') {
        try {
          const parsed = JSON.parse(stored);
          const firstKey = Object.keys(parsed)[0];
          const isOldFormat = firstKey && (firstKey.startsWith('http') || firstKey.startsWith('/'));
          if (!isOldFormat) {
            allPositions = parsed as Record<string, Record<string, PodcastProgress>>;
          }
        } catch {
          allPositions = {};
        }
      }

      allPositions[pubkey] = positions;
      this.localStorage.setItem(this.PODCAST_POSITIONS_KEY, JSON.stringify(allPositions));
    } catch (error) {
      console.error('Error resetting podcast progress:', error);
    }
  }

  setVideoElement(videoElement: HTMLVideoElement | undefined) {
    console.log('setVideoElement called with:', videoElement);
    const previousVideoElement = this.videoElement;
    const elementChanged = previousVideoElement !== videoElement;

    if (!elementChanged) {
      return;
    }

    // Remove event listeners from previous video element
    if (previousVideoElement) {
      previousVideoElement.removeEventListener('ended', this.handleMediaEnded);
      previousVideoElement.removeEventListener('play', this.handleVideoPlay);
      previousVideoElement.removeEventListener('pause', this.handleVideoPause);
      previousVideoElement.removeEventListener('timeupdate', this.handleVideoTimeUpdate);
      previousVideoElement.removeEventListener('loadedmetadata', this.handleVideoLoadedMetadata);
      previousVideoElement.removeEventListener('volumechange', this.handleVolumeChange);
    }

    this.videoElement = videoElement;

    // Add event listeners to new video element
    if (videoElement) {
      videoElement.addEventListener('ended', this.handleMediaEnded);
      videoElement.addEventListener('play', this.handleVideoPlay);
      videoElement.addEventListener('pause', this.handleVideoPause);
      videoElement.addEventListener('timeupdate', this.handleVideoTimeUpdate);
      videoElement.addEventListener('loadedmetadata', this.handleVideoLoadedMetadata);

      // Restore saved volume settings
      this.restoreVolumeSettings(videoElement);

      // Listen for volume/mute changes to persist them
      videoElement.addEventListener('volumechange', this.handleVolumeChange);

      console.log('Video element registered for current video');

      // If we have a current video/HLS item that's waiting for the video element, set it up now
      const currentItem = this.current();
      if (currentItem && (currentItem.type === 'Video' || currentItem.type === 'HLS')) {
        this.videoPlaybackInitialized = false;
        console.log('Setting up deferred video/HLS playback');
        this.setupVideoPlayback(currentItem);
      }
    }
  }

  private handleVideoPlay = () => {
    this._isPaused.set(false);
    console.log('[MediaPlayer] Video playing, enabling wake lock');
    this.wakeLockService.enable();
    this.syncNativeMediaState();
  };

  private handleVideoPause = () => {
    this._isPaused.set(true);
    console.log('[MediaPlayer] Video paused, disabling wake lock');
    this.wakeLockService.disable();
    this.syncNativeMediaState();
  };

  private handleVideoTimeUpdate = () => {
    if (this.videoElement) {
      this.currentTimeSig.set(this.videoElement.currentTime);
      this.syncNativeTimeline();
    }
  };

  private handleVideoLoadedMetadata = () => {
    if (this.videoElement) {
      this.durationSig.set(this.videoElement.duration);
      this.syncNativeMediaState();
    }
  };

  private handleVolumeChange = () => {
    if (this.videoElement) {
      this.saveVolumeSettings(this.videoElement.volume, this.videoElement.muted);
    }
  };

  private saveVolumeSettings(volume: number, muted: boolean): void {
    const pubkey = this.accountState.pubkey();
    if (!pubkey) return;

    this.accountLocalState.setMediaPlayerVolumeLevel(pubkey, volume);
    this.accountLocalState.setMediaPlayerMuted(pubkey, muted);
  }

  private restoreVolumeSettings(videoElement: HTMLVideoElement): void {
    const pubkey = this.accountState.pubkey();
    if (!pubkey) return;

    const volume = this.accountLocalState.getMediaPlayerVolumeLevel(pubkey);
    const muted = this.accountLocalState.getMediaPlayerMuted(pubkey);

    videoElement.volume = Math.max(0, Math.min(1, volume));
    videoElement.muted = muted;
    console.log('[MediaPlayer] Restored volume settings:', { volume, muted });
  }

  /**
   * Publish NIP-38 music status for the given item.
   * Respects the publishMusicStatus setting.
   * @param item The currently playing MediaItem
   * @param durationOverride Optional duration override (e.g. remaining time on resume)
   */
  private publishMusicStatusForItem(item: MediaItem, durationOverride?: number): void {
    if (!this.accountState.pubkey()) return;
    if (this.settingsService.settings().publishMusicStatus === false) return;

    const duration = durationOverride || this.durationSig() || 180; // fallback 3 minutes
    const statusText = item.artist ? `${item.title} - ${item.artist}` : item.title;

    // Build track info for a/r tags if event metadata is available
    const trackInfo = item.eventPubkey && item.eventIdentifier
      ? {
        eventPubkey: item.eventPubkey,
        eventIdentifier: item.eventIdentifier,
        eventKind: item.eventKind,
      }
      : undefined;

    this.userStatusService.setMusicStatus(statusText, duration, trackInfo).catch(err => {
      console.warn('[MediaPlayer] Failed to publish music status:', err);
    });
  }

  private handleMediaEnded = () => {
    console.log('Media ended, checking for next item');

    // NIP-38: Clear music status when track ends (if not advancing to next)
    const endedItem = this.current();
    if (endedItem?.type === 'Music' && this.accountState.pubkey() && !this.canNext()) {
      if (this.settingsService.settings().publishMusicStatus !== false) {
        this.userStatusService.clearMusicStatus().catch(err => {
          console.warn('[MediaPlayer] Failed to clear music status:', err);
        });
      }
    }

    // Mark podcast as completed if applicable
    const currentItem = this.current();
    if (currentItem?.type === 'Podcast') {
      this.setPodcastCompleted(currentItem.source, true);
    }

    // Handle repeat modes
    if (this.repeat() === 'one') {
      // Repeat current track
      console.log('Repeat one mode - replaying current track');
      this.start();
      return;
    }

    if (this.canNext()) {
      console.log('Auto-advancing to next media item');
      this.next();
    } else if (this.repeat() === 'all' && this.media().length > 0) {
      // Wrap to beginning of queue
      console.log('Repeat all mode - wrapping to beginning');
      this.index = 0;
      this.start();
    } else {
      console.log('No next media item available, stopping playback');
      if (this.isMediaSessionSupported) {
        navigator.mediaSession.playbackState = 'none';
      }
      this.syncNativeMediaState();
    }
  };

  private shouldUseAnonymousCorsForAudio(source: string): boolean {
    if (!source) return false;

    const normalizedSource = source.toLowerCase();

    if (
      normalizedSource.startsWith('blob:')
      || normalizedSource.startsWith('data:')
      || normalizedSource.startsWith('file:')
    ) {
      return false;
    }

    if (!(normalizedSource.startsWith('http://') || normalizedSource.startsWith('https://') || normalizedSource.startsWith('/'))) {
      return false;
    }

    if (!this.app.isBrowser()) {
      return false;
    }

    try {
      const resolved = new URL(source, window.location.origin);
      return resolved.origin === window.location.origin;
    } catch {
      return false;
    }
  }

  private setAudioCrossOrigin(audioElement: HTMLAudioElement, source: string, preferAnonymousCors = true): void {
    if (preferAnonymousCors && this.shouldUseAnonymousCorsForAudio(source)) {
      audioElement.crossOrigin = 'anonymous';
      return;
    }

    audioElement.crossOrigin = null;
  }

  private shouldResolveAudioUrlViaFetch(source: string): boolean {
    if (!source || !this.app.isBrowser()) {
      return false;
    }

    const normalizedSource = source.toLowerCase();
    if (
      normalizedSource.startsWith('blob:')
      || normalizedSource.startsWith('data:')
      || normalizedSource.startsWith('file:')
    ) {
      return false;
    }

    try {
      const resolved = new URL(source, window.location.origin);
      // Stream known formats with byte ranges. Fetching the whole file delays
      // playback and WebKit can reject the resulting blob even for valid audio.
      return resolved.origin === window.location.origin &&
        !/\.(?:mp3|ogg|oga|opus|wav|flac|m4a|aac|webm)$/i.test(resolved.pathname);
    } catch {
      return false;
    }
  }

  /**
   * Background playback transitions need to hand the next source to the media
   * element immediately so lock-screen autoplay is not blocked by async work.
   */
  private shouldPrioritizeImmediatePlaybackStart(): boolean {
    return this.app.isBrowser() && typeof document !== 'undefined' && document.hidden;
  }

  private isGaplessAudioCandidate(file: MediaItem | undefined): file is MediaItem {
    return !!file
      && file.type === 'Music'
      && !file.isLiveStream
      && !file.video?.trim()
      && !!file.source;
  }

  private getNextSequentialAudioIndex(): number | null {
    const queue = this.media();
    if (queue.length === 0 || this.shuffle() || this.repeat() === 'one') {
      return null;
    }

    if (this.index < queue.length - 1) {
      return this.index + 1;
    }

    if (this.repeat() === 'all') {
      return 0;
    }

    return null;
  }

  private shouldPreferHtmlGaplessAudio(file: MediaItem): boolean {
    const nextIndex = this.getNextSequentialAudioIndex();
    if (nextIndex === null) {
      return false;
    }

    return this.isGaplessAudioCandidate(file) && this.isGaplessAudioCandidate(this.media()[nextIndex]);
  }

  private hasPreloadedAudioForIndex(index: number, file: MediaItem): boolean {
    return !!this.preloadedAudio
      && this.preloadedAudioIndex === index
      && this.preloadedAudioOriginalSource === file.source
      && this.isGaplessAudioCandidate(file);
  }

  private consumePreloadedAudioForCurrentItem(file: MediaItem): { audio: HTMLAudioElement; source: string } | null {
    if (!this.hasPreloadedAudioForIndex(this.index, file) || !this.preloadedAudio || !this.preloadedAudioSource) {
      return null;
    }

    const audio = this.preloadedAudio;
    const source = this.preloadedAudioSource;
    if (this.preloadedBlobUrl) {
      this.currentBlobUrl = this.preloadedBlobUrl;
    }
    this.preloadedAudio = undefined;
    this.preloadedAudioIndex = -1;
    this.preloadedAudioOriginalSource = undefined;
    this.preloadedAudioSource = undefined;
    this.preloadedBlobUrl = undefined;

    return { audio, source };
  }

  private copyAudioSettings(from: HTMLAudioElement | undefined, to: HTMLAudioElement): void {
    if (!from) {
      to.playbackRate = this.playbackRate();
      return;
    }

    to.volume = from.volume;
    to.muted = from.muted;
    to.playbackRate = from.playbackRate;
  }

  syncGaplessPreloadedAudioSettings(): void {
    if (!this.audio || !this.preloadedAudio) {
      return;
    }

    this.copyAudioSettings(this.audio, this.preloadedAudio);
  }

  private clearGaplessPreload(): void {
    this.gaplessPreloadToken++;

    if (this.preloadedAudio) {
      this.preloadedAudio.pause();
      this.preloadedAudio.removeAttribute('src');
      this.preloadedAudio.load();
    }

    if (this.preloadedBlobUrl) {
      URL.revokeObjectURL(this.preloadedBlobUrl);
    }

    this.preloadedAudio = undefined;
    this.preloadedAudioIndex = -1;
    this.preloadedAudioOriginalSource = undefined;
    this.preloadedAudioSource = undefined;
    this.preloadedBlobUrl = undefined;
  }

  private scheduleGaplessPreload(): void {
    const currentItem = this.current();
    const nextIndex = this.getNextSequentialAudioIndex();
    const nextItem = nextIndex === null ? undefined : this.media()[nextIndex];

    if (nextIndex === null || !this.app.isBrowser() || this.videoMode() || this.nativeAndroidAudioActive || !this.isGaplessAudioCandidate(currentItem) || !this.isGaplessAudioCandidate(nextItem)) {
      this.clearGaplessPreload();
      return;
    }

    const resolvedNextIndex = nextIndex;
    if (this.hasPreloadedAudioForIndex(nextIndex, nextItem)) {
      this.syncGaplessPreloadedAudioSettings();
      return;
    }

    const preloadToken = ++this.gaplessPreloadToken;
    this.clearGaplessPreload();
    this.gaplessPreloadToken = preloadToken;

    void this.prepareGaplessAudio(nextItem, resolvedNextIndex, preloadToken);
  }

  private async prepareGaplessAudio(file: MediaItem, index: number, preloadToken: number): Promise<void> {
    let audioSource = file.source;
    let blobUrl: string | undefined;

    try {
      if (!this.shouldPrioritizeImmediatePlaybackStart()) {
        audioSource = await this.offlineMusicService.getCachedAudioUrl(file.source);
        if (audioSource.startsWith('blob:')) {
          blobUrl = audioSource;
        }

        if (this.shouldResolveAudioUrlViaFetch(audioSource)) {
          audioSource = await this.resolveAudioUrl(audioSource, resolvedBlobUrl => {
            blobUrl = resolvedBlobUrl;
          });
        }
      }
    } catch (error) {
      console.warn('Failed to prepare cached audio for gapless preload, using original source:', error);
      audioSource = file.source;
      blobUrl = undefined;
    }

    if (preloadToken !== this.gaplessPreloadToken || this.media()[index]?.source !== file.source) {
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
      }
      return;
    }

    const preloadedAudio = new Audio();
    preloadedAudio.preload = 'auto';
    this.setAudioCrossOrigin(preloadedAudio, audioSource);
    this.copyAudioSettings(this.audio, preloadedAudio);
    preloadedAudio.src = audioSource;
    preloadedAudio.load();

    if (preloadToken !== this.gaplessPreloadToken) {
      preloadedAudio.removeAttribute('src');
      preloadedAudio.load();
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
      }
      return;
    }

    this.preloadedAudio = preloadedAudio;
    this.preloadedAudioIndex = index;
    this.preloadedAudioOriginalSource = file.source;
    this.preloadedAudioSource = audioSource;
    this.preloadedBlobUrl = blobUrl;
  }

  private handleAudioError = async (event: Event): Promise<void> => {
    if (!this.audio) {
      return;
    }

    const currentSource = this.audio.src;

    console.error('Audio playback error:', event);
    console.error('Audio error code:', this.audio.error?.code);
    console.error('Audio error message:', this.audio.error?.message);
    console.error('Audio source:', currentSource);

    const canRetryWithoutCors = this.audio.crossOrigin === 'anonymous'
      && this.shouldUseAnonymousCorsForAudio(currentSource)
      && !this.audioCorsFallbackRetriedSources.has(currentSource);

    if (!canRetryWithoutCors) {
      return;
    }

    this.audioCorsFallbackRetriedSources.add(currentSource);
    console.warn('Retrying audio playback without CORS mode for source:', currentSource);

    try {
      this.audio.pause();
      this.setAudioCrossOrigin(this.audio, currentSource, false);
      this.audio.src = '';
      this.audio.src = currentSource;
      this.audio.load();
      await this.audio.play();
      this._isPaused.set(false);
    } catch (retryError) {
      console.error('Audio retry without CORS mode failed:', retryError);
    }
  };

  private handleTimeUpdate = () => {
    if (this.audio) {
      this.currentTimeSig.set(this.audio.currentTime);
      this.syncNativeTimeline();

      // Save podcast position periodically (only for podcasts), throttled to every 2 seconds
      const currentItem = this.current();
      if (currentItem?.type === 'Podcast') {
        const now = Date.now();
        if (now - this.lastPodcastPositionSave >= this.PODCAST_SAVE_INTERVAL) {
          this.savePodcastPosition(currentItem.source, this.audio.currentTime, this.audio.duration);
          this.lastPodcastPositionSave = now;
        }
      }
    }
  };

  private handleLoadedMetadata = () => {
    if (this.audio) {
      this.durationSig.set(this.audio.duration);

      // Restore saved position for podcasts
      const currentItem = this.current();
      if (currentItem?.type === 'Podcast') {
        const savedPosition = this.restorePodcastPosition(currentItem.source);
        // Ensure duration is valid and position is within safe bounds
        const duration = this.audio.duration;
        if (!isNaN(duration) && isFinite(duration) && savedPosition < duration - this.POSITION_SAFETY_MARGIN_SECONDS) {
          this.audio.currentTime = savedPosition;
          console.log(`Restored podcast position: ${savedPosition}s for ${currentItem.source}`);
        }
      }

      // NIP-38: Publish music status once metadata (and thus accurate duration) is available
      if (currentItem?.type === 'Music') {
        this.publishMusicStatusForItem(currentItem);
      }

      this.syncNativeMediaState();
    }
  };

  getYouTubeEmbedUrl = computed(() => {
    // Return a function that caches YouTube embed URLs
    return (url: string, query?: string): SafeResourceUrl => {
      // Create cache key including query parameter
      const cacheKey = query ? `${url}?${query}` : url;

      // Check if we already have this URL cached
      if (this._youtubeUrlCache.has(cacheKey)) {
        return this._youtubeUrlCache.get(cacheKey)!;
      }

      const videoId = getYouTubeVideoId(url);

      let embedUrl: SafeResourceUrl;

      // Consider &controls=0 in the future, but needs tracker.
      if (videoId) {
        const baseEmbedUrl = `https://www.youtube.com/embed/${videoId}?enablejsapi=1&rel=0&iv_load_policy=3&modestbranding=1`;
        const playerUrl = new URL(query ? `${baseEmbedUrl}&${query}` : baseEmbedUrl);
        if (this.app.isBrowser() && /^https?:$/.test(window.location.protocol)) {
          playerUrl.searchParams.set('origin', window.location.origin);
        }
        embedUrl = this.sanitizer.bypassSecurityTrustResourceUrl(playerUrl.href);
      } else {
        embedUrl = this.sanitizer.bypassSecurityTrustResourceUrl('');
      }

      // Cache the result (bounded)
      this.putLimited(this._youtubeUrlCache, cacheKey, embedUrl);

      return embedUrl;
    };
  });

  private _tidalUrlCache = new Map<string, SafeResourceUrl>();
  private _spotifyUrlCache = new Map<string, SafeResourceUrl>();

  getTidalEmbedUrl = computed(() => {
    return (embedUrl: string): SafeResourceUrl | undefined => {
      if (!isMusicEmbedUrl(embedUrl)) return undefined;
      if (this._tidalUrlCache.has(embedUrl)) {
        return this._tidalUrlCache.get(embedUrl)!;
      }

      const safeUrl = this.sanitizer.bypassSecurityTrustResourceUrl(embedUrl);
      this.putLimited(this._tidalUrlCache, embedUrl, safeUrl);
      return safeUrl;
    };
  });

  getSpotifyEmbedUrl = computed(() => {
    return (embedUrl: string): SafeResourceUrl | undefined => {
      if (!isMusicEmbedUrl(embedUrl)) return undefined;
      if (this._spotifyUrlCache.has(embedUrl)) {
        return this._spotifyUrlCache.get(embedUrl)!;
      }

      const safeUrl = this.sanitizer.bypassSecurityTrustResourceUrl(embedUrl);
      this.putLimited(this._spotifyUrlCache, embedUrl, safeUrl);
      return safeUrl;
    };
  });

  async start() {
    console.log('[media-session] start() invoked index=', this.index, 'queueLen=', this.media().length);
    import('@tauri-apps/api/core').then(({ invoke, isTauri }) => {
      if (isTauri()) invoke('log_js', { message: `[media-session] start() index=${this.index} queueLen=${this.media().length}` }).catch(() => { });
    }).catch(() => { });
    if (this.index === -1) {
      this.index = 0;
    }

    const file = this.media()[this.index];

    if (!file) {
      return;
    }

    if (this.nativeAndroidAudioActive) {
      const previousGeneration = this.playbackGeneration;
      this.nativeAndroidAudioActive = false;
      try {
        await this.nativeMediaSession.stopAudio();
      } catch (error) {
        console.warn('Failed to stop previous native Android audio before starting next item:', error);
      }
      if (previousGeneration !== this.playbackGeneration) return;
    }

    // Clean up previous media before starting new one
    this.cleanupCurrentMedia();
    const generation = this.playbackGeneration;

    const hasReadyGaplessAudio = this.hasPreloadedAudioForIndex(this.index, file);
    const prioritizeImmediateStart = this.shouldPrioritizeImmediatePlaybackStart() || hasReadyGaplessAudio;
    if (!hasReadyGaplessAudio) {
      this.clearGaplessPreload();
    }

    const resolvedArtwork = prioritizeImmediateStart ? file.artwork : await this.resolveArtworkUrl(file);
    if (generation !== this.playbackGeneration) {
      if (resolvedArtwork !== file.artwork && resolvedArtwork?.startsWith('blob:')) URL.revokeObjectURL(resolvedArtwork);
      return;
    }
    if (resolvedArtwork !== file.artwork && resolvedArtwork?.startsWith('blob:')) {
      this.currentArtworkBlobUrl = resolvedArtwork;
    }
    const currentFile = resolvedArtwork !== file.artwork
      ? { ...file, artwork: resolvedArtwork }
      : file;

    const previousFile = this.current();
    this.current.set(currentFile);

    // Reset video playback initialization flag for new media
    this.videoPlaybackInitialized = false;

    this.layout.showMediaPlayer.set(true);
    this.layout.expandedMediaPlayer.set(this.resolveExpandedPlayerState(file, previousFile));

    const musicVideoSource = file.type === 'Music' ? file.video?.trim() : undefined;

    if (file.type === 'YouTube') {
      this.videoMode.set(true);
      this.videoUrl.set(undefined);
      const youTubeUrl = this.getYouTubeEmbedUrl()(file.source, 'autoplay=1');
      this.youtubeUrl.set(youTubeUrl);
      this._isPaused.set(false); // YouTube autoplays

      // Lazily load YouTube API and initialize player only when needed.
      this.loadYouTubeApi()
        .then(api => {
          // Use small initial delay, then poll for iframe readiness
          setTimeout(() => {
            this.initYouTubePlayer(api);
          }, 200);
        })
        .catch(error => {
          console.warn('Failed to initialize YouTube API:', error);
        });
    } else if (file.type === 'Video' || file.type === 'HLS' || !!musicVideoSource) {
      const videoPlaybackItem: MediaItem = musicVideoSource
        ? {
          ...file,
          source: musicVideoSource,
          type: 'Video',
        }
        : file;

      this.videoMode.set(true);
      this.youtubeUrl.set(undefined);

      console.log('Starting video/HLS, videoElement available:', !!this.videoElement);

      // If video element is available, handle playback immediately
      if (this.videoElement) {
        this.setupVideoPlayback(videoPlaybackItem);
      } else {
        // Video element not available yet - it will be set up when registerVideoElement is called
        console.log('Video element will be set up when it becomes available');

        // For regular video, set the URL so the video element can load it
        if (videoPlaybackItem.type === 'Video') {
          this.videoUrl.set(this.utilities.sanitizeUrlAndBypassFrame(videoPlaybackItem.source));
        }
      }
    } else {
      this.videoMode.set(false);
      this.youtubeUrl.set(undefined);
      this.videoUrl.set(undefined);
      this.nativeAndroidAudioActive = false;

      // Remove event listeners from previous audio element
      if (this.audio) {
        this.audio.removeEventListener('ended', this.handleMediaEnded);
        this.audio.removeEventListener('error', this.handleAudioError);
      }

      // Check if this track is available offline and use cached URL if so
      let audioSource = file.source;
      if (!prioritizeImmediateStart && file.type === 'Music') {
        try {
          audioSource = await this.offlineMusicService.getCachedAudioUrl(file.source);
          if (generation !== this.playbackGeneration) {
            if (audioSource !== file.source && audioSource.startsWith('blob:')) URL.revokeObjectURL(audioSource);
            return;
          }
          if (audioSource.startsWith('blob:')) {
            this.currentBlobUrl = audioSource;
          }
          if (audioSource !== file.source) {
            console.log('Using cached audio for offline playback');
          }
        } catch (err) {
          console.warn('Failed to get cached audio, using original source:', err);
        }
      }

      if (generation !== this.playbackGeneration) return;
      const podcastPosition = file.type === 'Podcast'
        ? this.restorePodcastPosition(file.source)
        : 0;

      if (this.canUseNativeAndroidAudio(audioSource, file) && !this.shouldPreferHtmlGaplessAudio(file)) {
        this.nativeAndroidAudioSource = audioSource;
        this.nativeAndroidAudioFallbackAttempted = false;
        try {
          await this.nativeMediaSession.playAudio({
            source: this.normalizeNativeAudioSource(audioSource),
            title: currentFile.title,
            artist: currentFile.artist,
            album: 'Nostria',
            artworkUrl: currentFile.artwork,
            position: podcastPosition,
            playbackSpeed: this.playbackRate(),
            canPrev: this.canPrevious(),
            canNext: this.canNext(),
            canSeek: this.canSeekCurrentItem(file),
          });

          if (generation !== this.playbackGeneration) return;
          this.nativeAndroidAudioActive = true;
          this.currentTimeSig.set(podcastPosition);
          this.durationSig.set(0);
          this._isPaused.set(false);
          this.audio = undefined;
        } catch (error) {
          if (generation !== this.playbackGeneration) return;
          console.warn('Native Android audio playback failed, falling back to HTML audio:', error);
          this.nativeAndroidAudioSource = undefined;
          this.nativeAndroidAudioFallbackAttempted = true;
          await this.startHtmlAudioPlayback(file, audioSource, prioritizeImmediateStart);
        }
      } else {
        this.nativeAndroidAudioSource = undefined;
        this.nativeAndroidAudioFallbackAttempted = false;
        await this.startHtmlAudioPlayback(file, audioSource, prioritizeImmediateStart);
      }

      if (generation !== this.playbackGeneration) return;
      this.scheduleGaplessPreload();
    }

    // Initialize media session handlers lazily on first playback
    this.initializeMediaSession();

    if (this.isMediaSessionSupported) {
      const metadataFile = this.current() ?? currentFile;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: metadataFile.title,
        artist: metadataFile.artist,
        album: 'Nostria',
        artwork: [{ src: metadataFile.artwork }],
      });

      navigator.mediaSession.playbackState = 'playing';
    }

    // NIP-38: Publish music status for video-based music tracks
    // (Audio tracks publish in handleLoadedMetadata for accurate duration)
    if (file.type === 'Music' && file.video?.trim()) {
      this.publishMusicStatusForItem(file);
    }

    this.syncNativeMediaState();
  }

  private async resolveArtworkUrl(file: MediaItem): Promise<string> {
    if (file.type !== 'Music' || !file.artwork) {
      return file.artwork;
    }

    try {
      return await this.offlineMusicService.getCachedImageUrl(file.artwork);
    } catch (error) {
      console.warn('Failed to resolve cached artwork, using original artwork:', error);
      return file.artwork;
    }
  }

  private setupVideoPlayback(file: MediaItem) {
    if (!this.videoElement) {
      console.warn('Cannot set up video playback: video element not available');
      return;
    }

    // Prevent re-initialization if already set up for this item
    if (this.videoPlaybackInitialized) {
      console.log('Video playback already initialized for current item, skipping');
      return;
    }

    console.log('Initializing video playback for:', file.type);
    this.videoPlaybackInitialized = true;

    try {
      // Add ended event listener
      this.videoElement.addEventListener('ended', this.handleMediaEnded);

      if (file.type === 'HLS') {
        // Handle HLS streaming
        this.setupHLS(file.source, this.videoElement);
      } else {
        // Set the new video URL for regular video
        this.videoUrl.set(this.utilities.sanitizeUrlAndBypassFrame(file.source));

        // Add event listeners for when video is ready
        const handleCanPlay = async () => {
          if (this.videoElement) {
            try {
              await this.videoElement.play();
              this._isPaused.set(false);
              console.log('Video started playing');
            } catch (error) {
              console.error('Error playing video:', error);
            }
          }
          this.videoElement?.removeEventListener('canplay', handleCanPlay);
        };

        this.videoElement.addEventListener('canplay', handleCanPlay, {
          once: true,
        });
      }
    } catch (error) {
      console.error('Error setting up video:', error);
    }
  }

  private async setupHLS(url: string, videoElement: HTMLVideoElement) {
    console.log('Setting up HLS for:', url);

    // Reset quality levels
    this.hlsQualityLevels.set([]);
    this.hlsCurrentQuality.set(-1);

    // Dynamically import HLS.js
    try {
      const Hls = (await import('hls.js')).default;

      if (Hls.isSupported()) {
        // Destroy previous HLS instance if it exists
        if (this.hlsInstance) {
          this.hlsInstance.destroy();
        }

        this.hlsInstance = new Hls({
          enableWorker: true,
          lowLatencyMode: true,
        });

        this.hlsInstance.loadSource(url);
        this.hlsInstance.attachMedia(videoElement);

        this.hlsInstance.on(Hls.Events.MANIFEST_PARSED, async (_event: unknown, data: { levels: { height?: number; bitrate?: number }[] }) => {
          console.log('HLS manifest parsed, starting playback');

          // Extract quality levels
          const levels = data.levels.map((level: { height?: number; bitrate?: number }, index: number) => {
            let label = 'Auto';
            if (level.height) {
              label = `${level.height}p`;
            } else if (level.bitrate) {
              label = `${Math.round(level.bitrate / 1000)}kbps`;
            }
            return {
              index,
              label,
              height: level.height,
              bitrate: level.bitrate,
            };
          });

          // Sort by height/quality descending
          levels.sort((a, b) => (b.height || 0) - (a.height || 0));
          this.hlsQualityLevels.set(levels);
          console.log('HLS quality levels:', levels);

          try {
            await videoElement.play();
            this._isPaused.set(false);
            console.log('HLS stream started playing');
          } catch (error) {
            console.error('Error playing HLS stream:', error);
          }
        });

        // Track quality level changes
        this.hlsInstance.on(Hls.Events.LEVEL_SWITCHED, (_event: unknown, data: { level: number }) => {
          this.hlsCurrentQuality.set(data.level);
          console.log('HLS quality switched to level:', data.level);
        });

        this.hlsInstance.on(Hls.Events.ERROR, (_event: any, data: any) => {
          console.error('HLS error:', data);
          if (data.fatal) {
            switch (data.type) {
              case Hls.ErrorTypes.NETWORK_ERROR:
                console.error('Fatal network error, trying to recover');
                this.hlsInstance?.startLoad();
                break;
              case Hls.ErrorTypes.MEDIA_ERROR:
                console.error('Fatal media error, trying to recover');
                this.hlsInstance?.recoverMediaError();
                break;
              default:
                console.error('Fatal error, cannot recover');
                this.hlsInstance?.destroy();
                break;
            }
          }
        });
      } else if (videoElement.canPlayType('application/vnd.apple.mpegurl')) {
        // Native HLS support (Safari)
        console.log('Using native HLS support');
        videoElement.src = url;
        try {
          await videoElement.play();
          this._isPaused.set(false);
          console.log('HLS stream started playing (native)');
        } catch (error) {
          console.error('Error playing HLS stream:', error);
        }
      } else {
        console.error('HLS is not supported in this browser');
      }
    } catch (error) {
      console.error('Error loading HLS.js:', error);
    }
  }

  private cleanupCurrentMedia() {
    this.playbackGeneration++;
    // Save podcast position before cleanup
    const currentItem = this.current();
    if (currentItem?.type === 'Podcast') {
      if (this.nativeAndroidAudioActive) {
        this.savePodcastPosition(currentItem.source, this.currentTimeSig(), this.durationSig());
      } else if (this.audio) {
        this.savePodcastPosition(currentItem.source, this.audio.currentTime, this.audio.duration);
      }
    }

    this.currentTimeSig.set(0);
    this.durationSig.set(0);
    this.videoPlaybackInitialized = false;

    // Cleanup blob URL to prevent memory leaks
    if (this.currentBlobUrl) {
      URL.revokeObjectURL(this.currentBlobUrl);
      this.currentBlobUrl = undefined;
    }

    // Cleanup artwork blob URL to prevent memory leaks
    if (this.currentArtworkBlobUrl) {
      URL.revokeObjectURL(this.currentArtworkBlobUrl);
      this.currentArtworkBlobUrl = undefined;
    }

    // Stop and cleanup audio
    if (this.audio) {
      this.audio.pause();
      this.audio.currentTime = 0;
      // Remove event listeners
      this.audio.removeEventListener('ratechange', this.handleAudioRateChange);
      this.audio.removeEventListener('ended', this.handleMediaEnded);
      this.audio.removeEventListener('timeupdate', this.handleTimeUpdate);
      this.audio.removeEventListener('loadedmetadata', this.handleLoadedMetadata);
      this.audio.removeEventListener('error', this.handleAudioError);
    }

    if (this.nativeAndroidAudioActive) {
      void this.nativeMediaSession.stopAudio();
      this.nativeAndroidAudioActive = false;
    }
    this.nativeAndroidAudioSource = undefined;
    this.nativeAndroidAudioFallbackAttempted = false;

    // Cleanup HLS instance
    if (this.hlsInstance) {
      try {
        this.hlsInstance.destroy();
        this.hlsInstance = undefined;
        console.log('HLS instance destroyed');
      } catch (error) {
        console.error('Error destroying HLS instance:', error);
      }
    }

    // Stop and cleanup video
    if (this.videoElement) {
      this.videoElement.pause();
      this.videoElement.currentTime = 0;
      // Remove event listeners
      this.videoElement.removeEventListener('ended', this.handleMediaEnded);
      this.videoElement.removeEventListener('play', this.handleVideoPlay);
      this.videoElement.removeEventListener('pause', this.handleVideoPause);
      this.videoElement.removeEventListener('timeupdate', this.handleVideoTimeUpdate);
      this.videoElement.removeEventListener('loadedmetadata', this.handleVideoLoadedMetadata);
      this.videoElement.removeEventListener('volumechange', this.handleVolumeChange);
    }

    // Stop YouTube player (it will be destroyed and recreated for next video)
    if (this.youtubePlayer && typeof (this.youtubePlayer as { stopVideo?: () => void }).stopVideo === 'function') {
      try {
        (this.youtubePlayer as { stopVideo: () => void }).stopVideo();
      } catch (error) {
        console.error('Error stopping YouTube player:', error);
      }
    }

    // Clear video URLs to stop any playing videos
    if (this.videoMode()) {
      this.pausedYouTubeUrl.set(undefined);
    }

    this.lastNativeTimelineSync = 0;
  }

  /**
   * Recreate the audio element to disconnect it from a Web Audio API graph.
   * Once createMediaElementSource() is called on an HTMLAudioElement, audio
   * only flows through the Web Audio graph — this is irreversible on that element.
   * This method creates a fresh Audio element, transfers all playback state
   * (src, currentTime, volume, playbackRate, muted), re-attaches event listeners,
   * and resumes playback if it was playing.
   */
  async recreateAudioElement(): Promise<void> {
    if (!this.audio) return;

    const wasPlaying = !this._isPaused();
    const oldSrc = this.audio.src;
    const oldTime = this.audio.currentTime;
    const oldVolume = this.audio.volume;
    const oldMuted = this.audio.muted;
    const oldRate = this.audio.playbackRate;

    // Remove listeners from old element and stop it
    this.audio.removeEventListener('ratechange', this.handleAudioRateChange);
    this.audio.removeEventListener('ended', this.handleMediaEnded);
    this.audio.removeEventListener('timeupdate', this.handleTimeUpdate);
    this.audio.removeEventListener('loadedmetadata', this.handleLoadedMetadata);
    this.audio.removeEventListener('error', this.handleAudioError);
    this.audio.pause();
    this.audio.src = '';

    // Create fresh audio element
    this.audio = new Audio();
    this.setAudioCrossOrigin(this.audio, oldSrc);
    this.audio.src = oldSrc;
    this.audio.volume = oldVolume;
    this.audio.muted = oldMuted;
    this.audio.playbackRate = oldRate;

    this.audio.addEventListener('ratechange', this.handleAudioRateChange);

    // Wait for enough data to seek
    await new Promise<void>((resolve) => {
      const onCanPlay = () => {
        this.audio?.removeEventListener('canplay', onCanPlay);
        resolve();
      };
      this.audio!.addEventListener('canplay', onCanPlay);
      this.audio!.load();
      // Timeout fallback in case canplay never fires
      setTimeout(() => {
        this.audio?.removeEventListener('canplay', onCanPlay);
        resolve();
      }, 3000);
    });

    // Restore position
    if (oldTime > 0 && this.audio.duration && oldTime < this.audio.duration) {
      this.audio.currentTime = oldTime;
    }

    // Re-attach event listeners
    this.audio.addEventListener('ended', this.handleMediaEnded);
    this.audio.addEventListener('timeupdate', this.handleTimeUpdate);
    this.audio.addEventListener('loadedmetadata', this.handleLoadedMetadata);
    this.audio.addEventListener('error', this.handleAudioError);

    // Resume if was playing
    if (wasPlaying) {
      try {
        await this.audio.play();
        this._isPaused.set(false);
        this.syncNativeMediaState();
      } catch (err) {
        console.error('Error resuming after audio element recreation:', err);
      }
    }

    console.log('Audio element recreated to disconnect Web Audio API');
  }

  async resume() {
    // For live streams, restart instead of resuming
    const currentItem = this.current();
    if (currentItem?.isLiveStream) {
      this.start();
      return;
    }

    // Normal resume behavior for non-live content
    if (this.videoMode()) {
      if (this.videoElement && currentItem?.type !== 'YouTube') {
        try {
          await this.videoElement.play();
          this._isPaused.set(false);
        } catch (err) {
          console.error('Error resuming video:', err);
        }
      } else {
        this.youtubeUrl.set(this.pausedYouTubeUrl());
        this.pausedYouTubeUrl.set(undefined);
        this._isPaused.set(false);
      }
    } else {
      if (this.nativeAndroidAudioActive) {
        try {
          await this.nativeMediaSession.resumeAudio();
          this._isPaused.set(false);
        } catch (err) {
          console.error('Error resuming native Android audio:', err);
        }
      } else {
        if (!this.audio) {
          this.start();
          return;
        }

        console.log('RESUME!');
        try {
          await this.audio.play();
          this._isPaused.set(false);
        } catch (err) {
          console.error(err);
        }
      }
    }

    if (this.isMediaSessionSupported) {
      navigator.mediaSession.playbackState = 'playing';
    }

    // NIP-38: Re-publish music status when resuming
    if (currentItem?.type === 'Music' && this.accountState.pubkey()) {
      const remainingTime = this.durationSig() - this.currentTimeSig();
      if (remainingTime > 5) {
        this.publishMusicStatusForItem(currentItem, remainingTime);
      }
    }

    this.syncNativeMediaState();
  }

  pause() {
    // For live streams, stop playback instead of pausing
    const currentItem = this.current();
    if (currentItem?.isLiveStream) {
      if (this.videoMode()) {
        if (currentItem.type === 'Video' || currentItem.type === 'HLS') {
          if (this.videoElement) {
            this.videoElement.pause();
            this.videoElement.currentTime = 0;
          }
          // Destroy HLS instance for live streams
          if (this.hlsInstance) {
            try {
              this.hlsInstance.destroy();
              this.hlsInstance = undefined;
            } catch (error) {
              console.error('Error destroying HLS instance:', error);
            }
          }
        }
      }
      this._isPaused.set(true);
      if (this.isMediaSessionSupported) {
        navigator.mediaSession.playbackState = 'none';
      }
      this.syncNativeMediaState();
      return;
    }

    // Normal pause behavior for non-live content
    if (this.videoMode()) {
      if (this.videoElement && currentItem?.type !== 'YouTube') {
        this.videoElement.pause();
      } else {
        this.pausedYouTubeUrl.set(this.youtubeUrl());
        this.youtubeUrl.set(undefined);
      }
    } else {
      if (this.nativeAndroidAudioActive) {
        void this.nativeMediaSession.pauseAudio();
      } else {
        if (!this.audio) {
          return;
        }

        this.audio.pause();
      }
    }

    this._isPaused.set(true);
    if (this.isMediaSessionSupported) {
      navigator.mediaSession.playbackState = 'paused';
    }

    // NIP-38: Clear music status when paused
    if (currentItem?.type === 'Music' && this.accountState.pubkey() && this.settingsService.settings().publishMusicStatus !== false) {
      this.userStatusService.clearMusicStatus().catch(err => {
        console.warn('[MediaPlayer] Failed to clear music status on pause:', err);
      });
    }

    this.syncNativeMediaState();
  }

  async pictureInPicture(): Promise<void> {
    try {
      // Find the current video element
      const videoElement = this.getCurrentVideoElement();

      if (!videoElement) {
        console.warn('No video element found for Picture-in-Picture');
        return;
      }

      // Check if Picture-in-Picture is supported
      if (!document.pictureInPictureEnabled) {
        console.warn('Picture-in-Picture is not supported in this browser');
        return;
      }

      // Check if video supports Picture-in-Picture
      if (videoElement.disablePictureInPicture) {
        console.warn('Picture-in-Picture is disabled for this video');
        return;
      }

      // Toggle Picture-in-Picture mode
      if (document.pictureInPictureElement) {
        // Exit Picture-in-Picture if currently active
        await document.exitPictureInPicture();
        console.debug('Exited Picture-in-Picture mode');
      } else {
        // Enter Picture-in-Picture mode
        await videoElement.requestPictureInPicture();
        console.debug('Entered Picture-in-Picture mode');
      }
    } catch (error) {
      console.error('Picture-in-Picture error:', error);
    }
  }

  fullscreen(): void {
    this._isFullscreen.set(true);
  }

  exitFullscreen(): void {
    this._isFullscreen.set(false);
  }

  private getCurrentVideoElement(): HTMLVideoElement | null {
    // Return the video element reference if available
    if (this.videoElement) {
      return this.videoElement;
    }

    // Try to find video element in the footer media player
    const footerVideo = document.querySelector('.media-player-footer video') as HTMLVideoElement;
    if (footerVideo) {
      return footerVideo;
    }

    // Try to find any video element on the page
    const anyVideo = document.querySelector('video') as HTMLVideoElement;
    if (anyVideo) {
      return anyVideo;
    }

    return null;
  }

  next() {
    const mediaLength = this.media().length;
    if (mediaLength === 0) {
      return;
    }

    if (this.shuffle()) {
      // Pick a random index different from current
      if (mediaLength > 1) {
        let newIndex = this.index;
        while (newIndex === this.index) {
          newIndex = Math.floor(Math.random() * mediaLength);
        }
        this.index = newIndex;
      }
    } else if (this.index < mediaLength - 1) {
      this.index++;
    } else if (this.repeat() === 'all') {
      this.index = 0;
    } else {
      this.index = Math.max(0, mediaLength - 1);
    }
    this.start();
  }

  previous() {
    const mediaLength = this.media().length;
    if (mediaLength === 0) {
      return;
    }

    if (this.shuffle()) {
      if (mediaLength > 1) {
        let newIndex = this.index;
        while (newIndex === this.index) {
          newIndex = Math.floor(Math.random() * mediaLength);
        }
        this.index = newIndex;
      }
    } else if (this.index > 0) {
      this.index--;
    } else if (this.repeat() === 'all') {
      this.index = mediaLength - 1;
    }

    this.start();
  }

  toggleShuffle(): void {
    this.shuffle.update(v => !v);
    this.syncNativeMediaState();
    this.scheduleGaplessPreload();
  }

  toggleRepeat(): void {
    this.repeat.update(v => {
      if (v === 'off') return 'all';
      if (v === 'all') return 'one';
      return 'off';
    });
    this.syncNativeMediaState();
    this.scheduleGaplessPreload();
  }

  get error() {
    return this.audio?.error;
  }

  get paused() {
    // Use the signal for reactive updates
    return this._isPaused();
  }

  get muted() {
    if (this.videoMode() && this.videoElement) {
      return this.videoElement.muted;
    }

    if (!this.audio) {
      return false;
    }

    return this.audio.muted;
  }

  get time() {
    return Math.floor(this.getCurrentPlaybackPosition() ?? 0);
  }

  set time(value: number) {
    this.seekToPosition(value);
  }

  get duration() {
    return Math.floor(this.getCurrentPlaybackDuration() ?? 0);
  }

  mute() {
    if (this.videoMode() && this.videoElement) {
      this.videoElement.muted = !this.videoElement.muted;
    }

    if (this.audio) {
      this.audio.muted = !this.audio.muted;
    }
  }

  forward(value: number) {
    this.seekToPosition((this.getCurrentPlaybackPosition() ?? 0) + value);
  }

  rewind(value: number) {
    this.seekToPosition((this.getCurrentPlaybackPosition() ?? 0) - value);
  }

  rate() {
    if (this.nativeAndroidAudioActive) {
      if (this.playbackRate() === 2.0) {
        this.setPlaybackRate(1.0);
      } else {
        this.setPlaybackRate(2.0);
      }
      return;
    }

    if (!this.audio) {
      return;
    }

    console.log(this.audio.playbackRate);

    if (this.audio.playbackRate == 2.0) {
      this.setPlaybackRate(1.0);
    } else {
      this.setPlaybackRate(2.0);
    }
  }

  setPlaybackRate(speed: number) {
    if (this.nativeAndroidAudioActive) {
      this.playbackRate.set(speed);
      void this.nativeMediaSession.setAudioRate(speed);
    }

    if (this.audio) {
      this.audio.playbackRate = speed;
      this.playbackRate.set(speed);
    }

    if (this.videoMode() && this.videoElement) {
      this.videoElement.playbackRate = speed;
      this.playbackRate.set(speed);
    }

    this.syncNativeMediaState();
  }

  /**
   * Set the HLS quality level
   * @param levelIndex The quality level index, or -1 for auto
   */
  setHlsQuality(levelIndex: number): void {
    if (this.hlsInstance) {
      this.hlsInstance.currentLevel = levelIndex;
      this.hlsCurrentQuality.set(levelIndex);
      console.log('HLS quality set to level:', levelIndex);
    }
  }

  clearQueue() {
    console.log('Clearing entire media queue');

    // Stop current playback
    this.cleanupCurrentMedia();
    this.clearGaplessPreload();

    // Reset audio
    if (this.audio) {
      this.audio.removeEventListener('ratechange', this.handleAudioRateChange);
      this.audio.removeEventListener('ended', this.handleMediaEnded);
      this.audio.removeEventListener('error', this.handleAudioError);
      this.audio.pause();
      this.audio.src = '';
      this.audio = undefined;
    }

    // Reset video element
    if (this.videoElement) {
      this.videoElement.removeEventListener('ended', this.handleMediaEnded);
      this.setVideoElement(undefined);
    }

    // Reset all state
    this.index = -1;
    this.current.set(undefined);
    this.videoMode.set(false);
    this.youtubeUrl.set(undefined);
    this.videoUrl.set(undefined);
    this.pausedYouTubeUrl.set(undefined);
    this._isFullscreen.set(false);

    // Also turn off fullscreen media player mode so it doesn't auto-open next time
    this.layout.fullscreenMediaPlayer.set(false);
    this.layout.expandedMediaPlayer.set(false);

    // Clear media queue
    this.media.set([]);

    // Hide the media player
    this.layout.showMediaPlayer.set(false);

    // Queues share a storage key across accounts. Only remove this account's entry.
    this._isPaused.set(true);
    void this.save();

    // Update media session
    if (this.isMediaSessionSupported) {
      navigator.mediaSession.playbackState = 'none';
    }

    void this.nativeMediaSession.clear();

    console.log('Media queue completely cleared');
  }

  /**
   * Clear the YouTube URL cache (useful for memory management)
   */
  clearYouTubeUrlCache(): void {
    this._youtubeUrlCache.clear();
    console.log('YouTube URL cache cleared');
  }
}
