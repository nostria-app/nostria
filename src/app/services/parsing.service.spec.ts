import '@angular/compiler';
import { Injector } from '@angular/core';
import { nip19 } from 'nostr-tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ParsingService } from './parsing.service';
import { DataService } from './data.service';
import { NostrService } from './nostr.service';
import { UtilitiesService } from './utilities.service';
import { LoggerService } from './logger.service';
import { MediaPlayerService } from './media-player.service';
import { EmojiSetService } from './emoji-set.service';
import { getCappedHashtags, MAX_EVENT_HASHTAGS } from '../utils/hashtags';

describe('ParsingService', () => {
  let injector: Injector;
  let service: ParsingService;

  const mockDataService = {
    getProfile: vi.fn().mockName('DataService.getProfile'),
  } as unknown as Pick<DataService, 'getProfile'>;

  const mockNostrService = {} as NostrService;

  const mockUtilitiesService = {
    getTruncatedNpub: vi.fn().mockName('UtilitiesService.getTruncatedNpub'),
    normalizeRenderedEventContent: vi.fn().mockName('UtilitiesService.normalizeRenderedEventContent'),
  } as unknown as Pick<UtilitiesService, 'getTruncatedNpub' | 'normalizeRenderedEventContent'>;

  const mockLoggerService = {
    debug: vi.fn().mockName('LoggerService.debug'),
    info: vi.fn().mockName('LoggerService.info'),
    warn: vi.fn().mockName('LoggerService.warn'),
    error: vi.fn().mockName('LoggerService.error'),
  } as unknown as Pick<LoggerService, 'debug' | 'info' | 'warn' | 'error'>;

  const mockMediaPlayerService = {
    getYouTubeEmbedUrl: vi.fn().mockReturnValue((url: string) => url).mockName('MediaPlayerService.getYouTubeEmbedUrl'),
    getTidalEmbedUrl: vi.fn().mockReturnValue((url: string) => url).mockName('MediaPlayerService.getTidalEmbedUrl'),
    getSpotifyEmbedUrl: vi.fn().mockReturnValue((url: string) => url).mockName('MediaPlayerService.getSpotifyEmbedUrl'),
  } as unknown as Pick<MediaPlayerService, 'getYouTubeEmbedUrl' | 'getTidalEmbedUrl' | 'getSpotifyEmbedUrl'>;

  const mockEmojiSetService = {
    getUserEmojiSets: vi.fn().mockName('EmojiSetService.getUserEmojiSets'),
  } as unknown as Pick<EmojiSetService, 'getUserEmojiSets'>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(mockUtilitiesService.getTruncatedNpub).mockReturnValue('npub1test...');
    vi.mocked(mockUtilitiesService.normalizeRenderedEventContent).mockImplementation(content => content);
    vi.mocked(mockEmojiSetService.getUserEmojiSets).mockResolvedValue(new Map());

    injector = Injector.create({
      providers: [
        { provide: ParsingService, useClass: ParsingService },
        { provide: DataService, useValue: mockDataService },
        { provide: NostrService, useValue: mockNostrService },
        { provide: UtilitiesService, useValue: mockUtilitiesService },
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: MediaPlayerService, useValue: mockMediaPlayerService },
        { provide: EmojiSetService, useValue: mockEmojiSetService },
      ],
    });

    service = injector.get(ParsingService);
  });

  afterEach(() => {
    service?.ngOnDestroy();
  });

  it('renders text before a slow profile resolves and shares the lookup across notes', async () => {
    const npub = nip19.npubEncode('a'.repeat(64));
    let finish!: () => void;
    const lookup = new Promise<undefined>(resolve => { finish = () => resolve(undefined); });
    vi.mocked(mockDataService.getProfile).mockReturnValue(lookup);
    const parse = () => service.parseContent(`Hi nostr:${npub}`, [], undefined, { deferProfiles: true });
    const [first, second] = await Promise.all([parse(), parse()]);
    expect(first.tokens[0].content).toBe('Hi ');
    expect(first.pendingMentions[0].tokenId).toBe(first.tokens[1].id);
    expect(second.pendingMentions).toHaveLength(1);
    expect(mockDataService.getProfile).toHaveBeenCalledTimes(1);
    finish();
    await expect(first.pendingMentions[0].promise).resolves.toMatchObject({ displayName: 'npub1test...' });
  });

  it.each([
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', false],
    ['https://m.youtube.com/watch?feature=share&v=dQw4w9WgXcQ&t=12', false],
    ['https://youtu.be/dQw4w9WgXcQ?si=share', false],
    ['https://youtube.com/live/dQw4w9WgXcQ#t=20', false],
    ['https://youtube.com/embed/dQw4w9WgXcQ', false],
    ['https://youtube.com/shorts/dQw4w9WgXcQ', true],
  ])('renders a single video preview for %s surrounded by punctuation', async (url, short) => {
    const { tokens } = await service.parseContent(`See (${url}).`);
    expect(tokens.map(token => token.type)).toEqual(['text', 'youtube', 'text']);
    expect(tokens[1]).toMatchObject({
      content: url, youtubeId: 'dQw4w9WgXcQ', isYouTubeShort: short, processedUrl: url,
    });
    expect(tokens[2].content).toBe(').');
  });

  it('recognizes bare video links after linebreaks without embedding lookalikes', async () => {
    const { tokens } = await service.parseContent(
      'Watch\nyoutu.be/dQw4w9WgXcQ\nhttps://notyoutube.com/watch?v=dQw4w9WgXcQ ' +
      'https://example.org/?next=https://youtu.be/dQw4w9WgXcQ https://youtu.be/dQw4w9WgXcQx'
    );
    expect(tokens.filter(token => token.type === 'youtube').map(token => token.content))
      .toEqual(['https://youtu.be/dQw4w9WgXcQ']);
    expect(tokens.filter(token => token.type === 'url')).toHaveLength(3);
  });

  it('parses hyphenated custom emoji shortcodes from event tags', async () => {
    const result = await service.parseContent(
      'Hello :wisp-cute: world',
      [['emoji', 'wisp-cute', 'https://i.nostr.build/JMiOdsfo4CwsZo3d.png']]
    );

    expect(result.pendingMentions).toEqual([]);
    expect(result.tokens.map(token => token.type)).toEqual(['text', 'emoji', 'text']);
    expect(result.tokens[1]).toMatchObject({
      type: 'emoji',
      content: ':wisp-cute:',
      customEmoji: 'https://i.nostr.build/JMiOdsfo4CwsZo3d.png',
    });
  });

  it('resolves hyphenated custom emoji shortcodes from author emoji sets', async () => {
    vi.mocked(mockEmojiSetService.getUserEmojiSets).mockResolvedValue(
      new Map([['wisp-master', 'https://i.nostr.build/HSalALZf2ftAUOxP.png']])
    );

    const result = await service.parseContent('Ship it :wisp-master:', [], 'author-pubkey');

    expect(mockEmojiSetService.getUserEmojiSets).toHaveBeenCalledWith('author-pubkey');
    expect(result.tokens.map(token => token.type)).toEqual(['text', 'emoji']);
    expect(result.tokens[1]).toMatchObject({
      type: 'emoji',
      content: ':wisp-master:',
      customEmoji: 'https://i.nostr.build/HSalALZf2ftAUOxP.png',
    });
  });

  it('parses a standalone AVIF photo as one complete image', async () => {
    const url = 'https://mdn.github.io/shared-assets/images/examples/balloons-landscape.avif';

    const { tokens } = await service.parseContent(url);

    expect(tokens).toMatchObject([{ type: 'image', content: url }]);
  });

  it('keeps AVIF and AVI URLs distinct across lines and preserves query strings', async () => {
    const image = 'https://example.com/photo.AVIF?size=large';
    const video = 'https://example.com/clip.avi?download=1';

    const { tokens } = await service.parseContent(`${image}\n${video}`);

    expect(tokens).toMatchObject([
      { type: 'image', content: image },
      { type: 'linebreak' },
      { type: 'video', content: video },
    ]);
  });

  it('does not link ignored bare domains', async () => {
    const result = await service.parseContent('Talk to andrzej.btc about it');

    expect(result.pendingMentions).toEqual([]);
    expect(result.tokens).toHaveLength(1);
    expect(result.tokens[0]).toMatchObject({
      type: 'text',
      content: 'Talk to andrzej.btc about it',
    });
  });

  it('reuses the ingested capped t-list and does not emit unbounded hashtag tokens', async () => {
    const event = {
      tags: Array.from({ length: 2_000 }, (_, index) => ['t', `tag${index}`]),
    };
    const ingested = getCappedHashtags(event);
    const content = Array.from({ length: 80 }, (_, index) => `#tag${index}`).join(' ');

    const result = await service.parseContent(content, event);

    expect(getCappedHashtags(event)).toBe(ingested);
    expect(result.tokens.filter(token => token.type === 'hashtag')).toHaveLength(MAX_EVENT_HASHTAGS);
    expect(result.tokens.some(token => token.type === 'text')).toBe(true);
  });
});
