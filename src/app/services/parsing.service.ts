import { inject, OnDestroy, Service } from '@angular/core';
import { DataService } from './data.service';
import { nip19 } from 'nostr-tools';
import type { ProfilePointer } from 'nostr-tools/nip19';
import { NostrService } from './nostr.service';
import type { NostrRecord } from '../interfaces';
import { UtilitiesService } from './utilities.service';
import { LoggerService } from './logger.service';
import type { SafeResourceUrl } from '@angular/platform-browser';
import { MediaPlayerService } from './media-player.service';
import { getTokenMetadata } from '@cashu/cashu-ts';
import { EmojiSetService } from './emoji-set.service';
import { getCappedHashtags, MAX_EVENT_HASHTAGS, type HashtagSource } from '../utils/hashtags';

export interface NostrData {
  type: string;
  // Narrow known shapes; keep flexible with index signature for unseen fields
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [k: string]: any;
  displayName: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

export interface ContentToken {
  id: number;
  type:
  | 'text'
  | 'url'
  | 'youtube'
  | 'image'
  | 'audio'
  | 'video'
  | 'pdf'
  | 'linebreak'
  | 'nostr-mention'
  | 'emoji'
  | 'base64-image'
  | 'base64-audio'
  | 'base64-video'
  | 'cashu'
  | 'hashtag'
  | 'rss-feed'
  | 'bolt11'
  | 'bolt12'
  | 'tidal'
  | 'spotify';
  content: string;
  nostrData?: NostrData;
  emoji?: string;
  customEmoji?: string; // NIP-30: URL to custom emoji image
  emojiSetAddress?: string; // NIP-30: optional kind:pubkey:d-tag address to emoji set
  processedUrl?: SafeResourceUrl; // For YouTube/Tidal/Spotify embed URLs that are pre-processed
  waveform?: number[];
  duration?: number;
  // Media metadata from imeta tags
  blurhash?: string;
  thumbhash?: string;
  thumbnail?: string;
  dimensions?: { width: number; height: number };
  cashuData?: {
    token: string;
    mint?: string;
    amount?: number;
    unit?: string;
  };
  bolt11Data?: {
    invoice: string;
  };
  bolt12Data?: {
    offer: string;
    type: 'offer' | 'invoice';
  };
  isYouTubeShort?: boolean; // True if the YouTube URL is a Short (9:16 aspect ratio)
  previewTitle?: string;
  previewSiteName?: string;
  previewLoading?: boolean;
  previewError?: boolean;
}

interface ParsedDimensions {
  width: number;
  height: number;
}

/**
 * Represents a pending resolution for a nostr mention that timed out during initial parsing.
 * The promise resolves with the NostrData once the profile is loaded.
 */
export interface PendingMentionResolution {
  tokenId: number;
  promise: Promise<NostrData | null>;
}

/**
 * Result of parsing content, including tokens and any pending mention resolutions.
 */
export interface ParseContentResult {
  tokens: ContentToken[];
  pendingMentions: PendingMentionResolution[];
}

@Service()
export class ParsingService implements OnDestroy {
  private readonly ignoredBareLinkDomains = new Set([
    'andrzej.btc',
    'necessary.so',
  ]);

  data = inject(DataService);
  nostr = inject(NostrService);
  utilities = inject(UtilitiesService);
  logger = inject(LoggerService);
  readonly media = inject(MediaPlayerService);
  private emojiSetService = inject(EmojiSetService);

  // Cache for parsed nostr URIs to prevent repeated parsing
  private nostrUriCache = new Map<
    string,
    { type: string; data: any; displayName: string } | null
  >();

  // Map to track pending nostr URI parsing to prevent race conditions
  private pendingNostrUriRequests = new Map<
    string,
    Promise<{ type: string; data: any; displayName: string } | null>
  >();

  // Store interval handle for cleanup
  private cacheCleanupIntervalHandle: ReturnType<typeof setInterval> | null = null;

  constructor() {
    // Clean up cache periodically to prevent memory leaks
    this.cacheCleanupIntervalHandle = setInterval(() => {
      if (this.nostrUriCache.size > 500) {
        this.logger.debug(
          `Parsing service cache size: ${this.nostrUriCache.size}. Consider clearing if too large.`
        );
        // Optionally clear cache if it gets too large
        if (this.nostrUriCache.size > 1000) {
          this.clearNostrUriCache();
          this.logger.info('Cleared nostr URI cache due to size limit');
        }
      }
    }, 60000); // Check every minute
  }

  ngOnDestroy(): void {
    if (this.cacheCleanupIntervalHandle) {
      clearInterval(this.cacheCleanupIntervalHandle);
      this.cacheCleanupIntervalHandle = null;
    }
  }

  private parseDimValue(dimValue: string): ParsedDimensions | undefined {
    const dimMatch = dimValue.match(/^(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)$/);
    if (!dimMatch) {
      return undefined;
    }

    const width = Math.round(Number(dimMatch[1]));
    const height = Math.round(Number(dimMatch[2]));

    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return undefined;
    }

    return { width, height };
  }

  async parseNostrUri(
    uri: string
  ): Promise<{ type: string; data: any; displayName: string } | null> {
    // Check cache first
    if (this.nostrUriCache.has(uri)) {
      return this.nostrUriCache.get(uri)!;
    }

    // Check if there's already a pending request for this URI
    if (this.pendingNostrUriRequests.has(uri)) {
      return this.pendingNostrUriRequests.get(uri)!;
    }

    // Create and store the promise to prevent race conditions
    const parsePromise = this.parseNostrUriInternal(uri);
    this.pendingNostrUriRequests.set(uri, parsePromise);

    try {
      const result = await parsePromise;
      // Cache the result
      this.nostrUriCache.set(uri, result);
      return result;
    } finally {
      // Always clean up the pending request
      this.pendingNostrUriRequests.delete(uri);
    }
  }

  private async parseNostrUriInternal(
    uri: string
  ): Promise<{ type: string; data: any; displayName: string } | null> {
    try {
      const normalizedUri = uri.startsWith('nostr:') ? uri : `nostr:${uri}`;
      // Use the proper nip19 function for decoding nostr URIs
      const decoded = nip19.decodeNostrURI(normalizedUri);

      if (!decoded) {
        this.logger.debug(`Failed to decode nostr URI: ${uri}`);
        return null;
      }

      let displayName = '';
      let pubkey = '';
      let metadata: NostrRecord | undefined;

      // Handle both npub and nprofile types
      if (decoded.type === 'nprofile') {
        pubkey = (decoded.data as ProfilePointer).pubkey;
      } else if (decoded.type === 'npub') {
        pubkey = decoded.data;
      }

      if (pubkey) {
        // Fetch profile metadata to get display name
        metadata = await this.data.getProfile(pubkey);

        if (metadata) {
          displayName =
            metadata.data.display_name ||
            metadata.data.name ||
            this.utilities.getTruncatedNpub(pubkey);
          this.logger.debug(`Found profile for ${pubkey.substring(0, 8)}...: ${displayName}`);
        } else {
          // Fallback to truncated pubkey if no metadata found
          displayName = this.utilities.getTruncatedNpub(pubkey);
          this.logger.debug(`No profile found for ${pubkey.substring(0, 8)}..., using truncated npub: ${displayName}`);
        }
      } else {
        displayName = this.getDisplayNameFromNostrUri(decoded.type, decoded.data);
      }

      return {
        type: decoded.type,
        data: decoded.data,
        displayName: displayName,
      };
    } catch (error) {
      this.logger.warn(`Failed to parse nostr URI: ${uri}`, error);
      return null;
    }
  }

  private getDisplayNameFromNostrUri(type: string, data: any): string {
    switch (type) {
      case 'npub':
        return this.utilities.getTruncatedNpub(data);
      case 'nprofile':
        return this.utilities.getTruncatedNpub(data.pubkey);
      case 'note':
        return `note${data.substring(0, 8)}...`;
      case 'nevent':
        return `event${data.id.substring(0, 8)}...`;
      case 'naddr':
        return `${data.kind}:${data.identifier?.substring(0, 8) || 'addr'}...`;
      default:
        return type;
    }
  }

  isNostrUri(text: string): boolean {
    return /^(?:nostr:)?(?:npub|nprofile|note|nevent|naddr)1[a-zA-Z0-9]+$/.test(text);
  }

  extractNostrUriIdentifier(uri: string): string {
    return uri.replace(/^nostr:/, '');
  }

  /**
   * Clear the nostr URI cache to free memory
   */
  clearNostrUriCache(): void {
    this.nostrUriCache.clear();
    this.pendingNostrUriRequests.clear();
  }

  /**
   * Get cache size for debugging
   */
  getNostrUriCacheSize(): number {
    return this.nostrUriCache.size;
  }

  private emojiMap: Record<string, string> = {
    ':badge:': '🏅',
    ':heart:': '❤️',
    ':fire:': '🔥',
    ':thumbs_up:': '👍',
    ':thumbs_down:': '👎',
    ':smile:': '😊',
    ':laugh:': '😂',
    ':cry:': '😢',
    ':angry:': '😠',
    ':confused:': '😕',
    ':surprised:': '😮',
    ':wink:': '😉',
    ':cool:': '😎',
    ':kiss:': '😘',
    ':heart_eyes:': '😍',
    ':thinking:': '🤔',
    ':clap:': '👏',
    ':pray:': '🙏',
    ':muscle:': '💪',
    ':ok_hand:': '👌',
    ':wave:': '👋',
    ':point_right:': '👉',
    ':point_left:': '👈',
    ':point_up:': '👆',
    ':point_down:': '👇',
    ':rocket:': '🚀',
    ':star:': '⭐',
    ':lightning:': '⚡',
    ':sun:': '☀️',
    ':moon:': '🌙',
    ':rainbow:': '🌈',
    ':coffee:': '☕',
    ':beer:': '🍺',
    ':wine:': '🍷',
    ':pizza:': '🍕',
    ':burger:': '🍔',
    ':cake:': '🎂',
    ':party:': '🎉',
    ':gift:': '🎁',
    ':music:': '🎵',
    ':note:': '🎶',
    ':phone:': '📱',
    ':computer:': '💻',
    ':email:': '📧',
    ':lock:': '🔒',
    ':unlock:': '🔓',
    ':key:': '🔑',
    ':money:': '💰',
    ':dollar:': '💵',
    ':euro:': '💶',
    ':yen:': '💴',
    ':pound:': '💷',
    ':gem:': '💎',
    ':crown:': '👑',
    ':trophy:': '🏆',
    ':medal:': '🏅',
    ':first_place:': '🥇',
    ':second_place:': '🥈',
    ':third_place:': '🥉',
    ':checkmark:': '✅',
    ':cross:': '❌',
    ':warning:': '⚠️',
    ':stop:': '🛑',
    ':green_circle:': '🟢',
    ':red_circle:': '🔴',
    ':yellow_circle:': '🟡',
    ':blue_circle:': '🔵',
    ':purple_circle:': '🟣',
    ':orange_circle:': '🟠',
    ':white_circle:': '⚪',
    ':black_circle:': '⚫',
  };

  async parseContent(content: unknown, tags?: HashtagSource, authorPubkey?: string): Promise<ParseContentResult> {
    const normalizedContent = this.normalizeContent(content);
    if (!normalizedContent) return { tokens: [], pendingMentions: [] };

    // Replace line breaks with placeholders
    const processedContent = normalizedContent.replace(/\n/g, '##LINEBREAK##');

    // Regex for different types of content - updated to avoid capturing trailing LINEBREAK placeholders
    // URL regex: matches http/https URLs, allows #, :, ., and () in the URL path
    // Parentheses are allowed to support URL-encoded text fragments and Wikipedia-style URLs
    // Trailing punctuation (including unbalanced parens) is handled by post-processing cleanup
    // Stops at whitespace, LINEBREAK markers, quotes, or common trailing punctuation
    // Case-insensitive to match Https://, HTTP://, etc.
    const urlRegex = /(https?:\/\/[^\s}\]>"]+?)(?=\s|##LINEBREAK##|$|[,;!?]\s|[,;!?]$|")/gi;
    // Bare-domain URL regex (no protocol), e.g. app.social, mywebsite.com/path
    // Captures a leading boundary in group 1 and the domain/path in group 2
    // to avoid matching inside words and to preserve correct token start index.
    const bareDomainUrlRegex =
      /(^|[\s(>])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?:\/[^\s##"<>]*)?)(?=\s|##LINEBREAK##|$|[),;!?])/gim;
    // YouTube regex: matches standard, shortened, Shorts, and Live YouTube URLs with optional query parameters
    // Supports YouTube subdomains too (e.g., music.youtube.com)
    // Supports: youtube.com/watch?v=ID, youtu.be/ID, youtube.com/shorts/ID, youtube.com/live/ID
    // Captures the video ID and allows additional parameters like &list=, &t=, &si=, etc.
    const youtubeRegex =
      /(https?:\/\/)?(?:[a-zA-Z0-9-]+\.)?(youtube\.com\/watch\?v=|youtube\.com\/shorts\/|youtube\.com\/live\/|youtu\.be\/)([a-zA-Z0-9_-]{11})([&?][^\s##]*)?(?=\s|##LINEBREAK##|$)/g;
    // Tidal regex: matches tidal.com URLs for tracks, albums, videos, and playlists
    // Supports: tidal.com/track/ID, tidal.com/browse/track/ID, listen.tidal.com/track/ID
    // Captures the resource type (track, album, video, playlist) and ID
    // Allows optional trailing /u or other path segments
    const tidalRegex =
      /(https?:\/\/)?(?:listen\.)?tidal\.com\/(?:browse\/)?(track|album|video|playlist)\/([a-zA-Z0-9-]+)(?:\/[^\s##]*)?(?=\s|##LINEBREAK##|$)/g;
    // Spotify regex: matches open.spotify.com URLs for tracks, albums, playlists, artists, shows, and episodes
    const spotifyRegex =
      /(https?:\/\/)?open\.spotify\.com\/(track|album|playlist|artist|show|episode)\/([a-zA-Z0-9]+)(?:\?[^\s##]*)?(?=\s|##LINEBREAK##|$)/g;
    // Media regexes: lookahead also matches uppercase letter (start of new word without space)
    // This handles cases like "...file.mp4Curious about..." where text follows without whitespace
    const imageRegex =
      /(https?:\/\/[^\s##]+\.(jpg|jpeg|png|gif|webp|avif)(\?[^\s##]*)?(?=\s|##LINEBREAK##|$|[A-Z]))/gi;
    const audioRegex = /(https?:\/\/[^\s##]+\.(mp3|mpga|mp2|wav|ogg|oga|opus|m4a|aac|flac|weba)(\?[^\s##]*)?(?=\s|##LINEBREAK##|$|[A-Z]))/gi;
    // The case-insensitive [A-Z] lookahead also accepts the final "f" in .avif.
    const videoRegex =
      /(https?:\/\/[^\s##]+\.(mp4|webm|mov|avi(?!f)|wmv|flv|mkv|qt)(\?[^\s##]*)?(?=\s|##LINEBREAK##|$|[A-Z]))/gi;
    const pdfRegex = /(https?:\/\/[^\s##]+\.pdf(\?[^\s##]*)?(?=\s|##LINEBREAK##|$|[A-Z]))/gi;
    const blobImageRegex = /(blob:[^\s##]+#nostria-image)(?=\s|##LINEBREAK##|$)/g;
    const blobAudioRegex = /(blob:[^\s##]+#nostria-audio)(?=\s|##LINEBREAK##|$)/g;
    const blobVideoRegex = /(blob:[^\s##]+#nostria-video)(?=\s|##LINEBREAK##|$)/g;
    // Nostr URI regex: matches nostr: URIs and raw bech32 identifiers (with optional @ prefix)
    // Uses the exact bech32 character set (qpzry9x8gf2tvdw0s3jn54khce6mua7l) to properly
    // terminate the match when followed by non-bech32 characters (like 'is' in 'nprofile...is an')
    // This prevents greedily capturing trailing text that would cause decode failures
    // Supports: nostr:npub1..., npub1..., @npub1..., and same for nprofile, note, nevent, naddr
    // IMPORTANT: Must NOT match npub1 inside URLs (e.g., https://npub1...blossom.band/...)
    // We'll filter out URL-embedded matches after finding them
    const nostrRegex =
      /@?(nostr:)?(?:npub|nprofile|note|nevent|naddr)1(?:(?!(?:npub|nprofile|note|nevent|naddr)1)[qpzry9x8gf2tvdw0s3jn54khce6mua7lQPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L])+/gi;
    // NIP-30 shortcodes in the ecosystem commonly include hyphens in addition to word characters.
    const emojiRegex = /(:[a-zA-Z0-9_-]+:)/g;
    // Cashu regex: matches cashuA or cashuB tokens, which can span multiple lines
    // Must handle tokens that may be split across linebreaks or continue on same line
    const cashuRegex = /(cashu[AB][a-zA-Z0-9+/=_-]+)/g;
    // Hashtag regex: matches hashtags starting with # followed by word characters
    // Must handle hashtags at start of string, after whitespace, or after linebreak markers
    const hashtagRegex = /(?:^|[\s]|##LINEBREAK##)#([\w\u0080-\uFFFF]+)/g;

    // Base64 data URL regex - matches data URLs for images, audio, and video
    const base64ImageRegex = /(data:image\/[a-zA-Z]+;base64,[A-Za-z0-9+/=]+)(?=\s|##LINEBREAK##|$)/g;
    const base64AudioRegex = /(data:audio\/[a-zA-Z0-9]+;base64,[A-Za-z0-9+/=]+)(?=\s|##LINEBREAK##|$)/g;
    const base64VideoRegex = /(data:video\/[a-zA-Z0-9]+;base64,[A-Za-z0-9+/=]+)(?=\s|##LINEBREAK##|$)/g;

    // RSS feed URL regex - matches URLs containing rss.xml, .rss, feed.xml, /feed/, or /rss/
    // Supports both with and without https:// prefix (e.g., podcast.example.com/rss.xml)
    const rssFeedRegex = /((?:https?:\/\/)?[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)+(?:\/[^\s##"<>]*)?(?:rss\.xml|\.rss|feed\.xml|\/feed(?:\/|$)|\/rss(?:\/|$)|atom\.xml|\.atom))(?=\s|##LINEBREAK##|$|[),;!?])/gi;

    // BOLT11 regex - matches lightning invoices (lnbc, lntb, lnbcrt, etc.)
    // BOLT11 invoices start with "ln" followed by network prefix (bc, tb, bcrt)
    // They use bech32 encoding with only lowercase letters and digits (no 1, b, i, o)
    const bolt11Regex = /(lnbc[a-z0-9]+|lntb[a-z0-9]+|lnbcrt[a-z0-9]+)(?=\s|##LINEBREAK##|$|[),;!?])/gi;

    // BOLT12 regex - matches lightning offers (lno1...) and invoices (lni1...)
    // BOLT12 offers start with "lno1" and invoices start with "lni1"
    // They use bech32 encoding with only lowercase letters and digits (no 1, b, i, o)
    const bolt12Regex = /(ln[oi]1[ac-hj-np-z02-9]+)(?=\s|##LINEBREAK##|$|[),;!?])/gi;

    // Split content and generate tokens
    const tokens: ContentToken[] = [];
    let lastIndex = 0;
    const eventTags = Array.isArray(tags) ? tags : tags?.tags;

    // Extract custom emojis from tags according to NIP-30
    // Format: ["emoji", <shortcode>, <image-url>, <emoji-set-address>]
    const customEmojiMap = new Map<string, { url: string; emojiSetAddress?: string }>();
    if (eventTags) {
      for (const tag of eventTags) {
        if (tag[0] === 'emoji' && tag[1] && tag[2]) {
          // Store as :shortcode: -> {url, emojiSetAddress}
          customEmojiMap.set(`:${tag[1]}:`, { url: tag[2], emojiSetAddress: tag[3] || undefined });
        }
      }
    }

    // Check if we need to fetch author's emoji sets
    // This is needed when the event uses custom emojis but doesn't include inline emoji tags
    // We'll fetch lazily only if we find unresolved emoji shortcodes
    let authorEmojiSets: Map<string, string> | null = null;

    // Pre-scan for emoji shortcodes that aren't in event tags or built-in map
    // to determine if we need to fetch author's emoji sets
    const potentialCustomEmojis: string[] = [];
    const emojiPreScanRegex = /(:[a-zA-Z0-9_-]+:)/g;
    let preScanMatch: RegExpExecArray | null;
    while ((preScanMatch = emojiPreScanRegex.exec(processedContent)) !== null) {
      const emojiCode = preScanMatch[0];
      // Not in event tags and not a built-in emoji
      if (!customEmojiMap.has(emojiCode) && !this.emojiMap[emojiCode]) {
        potentialCustomEmojis.push(emojiCode);
      }
    }

    // If we have unresolved emojis and an author pubkey, fetch their emoji sets
    if (potentialCustomEmojis.length > 0 && authorPubkey) {
      try {
        authorEmojiSets = await this.emojiSetService.getUserEmojiSets(authorPubkey);
        // Merge author's emoji sets into customEmojiMap for lookup
        if (authorEmojiSets.size > 0) {
          for (const [shortcode, url] of authorEmojiSets) {
            // Don't override inline emoji tags from the event
            const shortcodeWithColons = `:${shortcode}:`;
            if (!customEmojiMap.has(shortcodeWithColons)) {
              customEmojiMap.set(shortcodeWithColons, { url });
            }
          }
        }
      } catch (error) {
        this.logger.warn('Failed to fetch author emoji sets:', error);
      }
    }

    // Find all matches and their positions
    const matches: {
      start: number;
      end: number;
      content: string;
      type: ContentToken['type'];
      nostrData?: NostrData;
      emoji?: string;
      customEmoji?: string; // NIP-30: URL to custom emoji image
      emojiSetAddress?: string; // NIP-30: optional emoji set address
      processedUrl?: SafeResourceUrl;
      waveform?: number[];
      duration?: number;
      blurhash?: string;
      thumbhash?: string;
      thumbnail?: string;
      dimensions?: { width: number; height: number };
      cashuData?: {
        token: string;
        mint?: string;
        amount?: number;
        unit?: string;
      };
      bolt11Data?: {
        invoice: string;
      };
      bolt12Data?: {
        offer: string;
        type: 'offer' | 'invoice';
      };
      isYouTubeShort?: boolean;
    }[] = [];

    // Find emoji codes first (highest priority after nostr)
    // Updated regex to match NIP-30: alphanumeric characters and underscores only
    let match: RegExpExecArray | null;
    while ((match = emojiRegex.exec(processedContent)) !== null) {
      const emojiCode = match[0];
      // Check custom emoji from tags first (NIP-30)
      const customEmojiData = customEmojiMap.get(emojiCode);
      // Fallback to built-in emoji map
      const emoji = this.emojiMap[emojiCode];
      if (customEmojiData || emoji) {
        matches.push({
          start: match.index,
          end: match.index + match[0].length,
          content: emojiCode,
          type: 'emoji',
          emoji: emoji, // Unicode emoji (if available)
          customEmoji: customEmojiData?.url, // Custom emoji URL (NIP-30)
          emojiSetAddress: customEmojiData?.emojiSetAddress, // NIP-30: emoji set address
        });
      }
    }

    // Find Nostr URIs (highest priority) - collect first, then batch process
    // Filter out matches that are embedded in URLs (e.g., https://npub1...blossom.band/...)
    const nostrMatches: {
      match: RegExpExecArray;
      index: number;
      length: number;
    }[] = [];
    while ((match = nostrRegex.exec(processedContent)) !== null) {
      const matchIndex = match.index;

      // Check if this match is inside a URL by looking at preceding characters
      // URLs containing npub1 in the hostname will have characters like :// or / before the npub1
      // We need to check if there's a URL pattern before this match
      let isInsideUrl = false;

      // Look backwards from the match to see if we're inside a URL
      if (matchIndex > 0) {
        // Find the start of the potential URL (look for http:// or https://)
        const textBefore = processedContent.substring(Math.max(0, matchIndex - 100), matchIndex);

        // Check if there's an unclosed URL before this match
        // Look for https:// or http:// without whitespace/linebreak after it
        // Must also treat ##LINEBREAK## markers as boundaries (they replace \n during preprocessing)
        const urlStartMatch = textBefore.match(/https?:\/\/(?:(?!##LINEBREAK##)[^\s])*$/i);
        if (urlStartMatch) {
          // There's a URL that extends to this match position - we're inside a URL
          isInsideUrl = true;
        }
      }

      if (!isInsideUrl) {
        nostrMatches.push({
          match,
          index: matchIndex,
          length: match[0].length,
        });
      }
    }

    // Track pending mention resolutions for profiles that time out
    const pendingMentions: PendingMentionResolution[] = [];

    // Batch process nostr URIs with a short timeout to balance speed and completeness
    const nostrDataPromises = nostrMatches.map(async nostrMatch => {
      try {
        // Add timeout protection (800ms per URI) for quick loading
        let timedOut = false;
        const timeoutPromise = new Promise<null>((resolve) =>
          setTimeout(() => { timedOut = true; resolve(null); }, 800)
        );

        // Normalize the match: strip @ prefix and add nostr: prefix if needed
        let identifier = nostrMatch.match[0];
        if (identifier.startsWith('@')) {
          identifier = identifier.slice(1);
        }
        if (!identifier.startsWith('nostr:')) {
          identifier = 'nostr:' + identifier;
        }

        const nostrDataPromise = this.parseNostrUri(identifier);
        const nostrData = await Promise.race([nostrDataPromise, timeoutPromise]);

        return {
          ...nostrMatch,
          nostrData,
          timedOut: timedOut && !nostrData,
          identifier,
          backgroundPromise: timedOut && !nostrData ? nostrDataPromise : null,
        };
      } catch (error) {
        console.warn('Error parsing nostr URI:', nostrMatch.match[0], error);
        return {
          ...nostrMatch,
          nostrData: null,
          timedOut: false,
          identifier: nostrMatch.match[0],
          backgroundPromise: null,
        };
      }
    });

    // Wait for all nostr URIs to complete (each has its own timeout)
    const processedNostrMatches = await Promise.all(nostrDataPromises);

    // Add all nostr matches to the matches array (with or without resolved data)
    for (const { match, index, length, nostrData, timedOut, backgroundPromise } of processedNostrMatches) {
      // Generate the token ID now so we can reference it in pending resolutions
      const tokenId = this.generateStableTokenId(index, match[0], 'nostr-mention');

      matches.push({
        start: index,
        end: index + length,
        content: match[0],
        type: 'nostr-mention',
        nostrData: nostrData || undefined,
      });

      // If this mention timed out, track the background promise for late resolution
      if (timedOut && backgroundPromise) {
        pendingMentions.push({
          tokenId,
          promise: backgroundPromise as Promise<NostrData | null>,
        });
      }
    }

    // Find Cashu tokens (ecash)
    cashuRegex.lastIndex = 0;
    while ((match = cashuRegex.exec(processedContent)) !== null) {
      try {
        const tokenString = match[0];
        const decoded = getTokenMetadata(tokenString);
        const totalAmount = decoded.amount.toNumber();

        matches.push({
          start: match.index,
          end: match.index + match[0].length,
          content: tokenString,
          type: 'cashu',
          cashuData: {
            token: tokenString,
            mint: decoded.mint,
            amount: totalAmount,
            unit: decoded.unit || 'sat',
          },
        });
      } catch (error) {
        console.warn('Error parsing cashu token:', match[0], error);
        // If parsing fails, treat it as regular text
      }
    }

    // Find BOLT11 invoices
    bolt11Regex.lastIndex = 0;
    while ((match = bolt11Regex.exec(processedContent)) !== null) {
      const bolt11String = match[0].toLowerCase();

      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: bolt11String,
        type: 'bolt11',
        bolt11Data: {
          invoice: bolt11String,
        },
      });
    }

    // Find BOLT12 offers and invoices
    bolt12Regex.lastIndex = 0;
    while ((match = bolt12Regex.exec(processedContent)) !== null) {
      const bolt12String = match[0].toLowerCase();
      // Determine if it's an offer (lno1) or invoice (lni1)
      const bolt12Type: 'offer' | 'invoice' = bolt12String.startsWith('lno1') ? 'offer' : 'invoice';

      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: bolt12String,
        type: 'bolt12',
        bolt12Data: {
          offer: bolt12String,
          type: bolt12Type,
        },
      });
    }

    // Produce the same capped `t` list used at ingest / render / index.
    getCappedHashtags(tags);

    // Find hashtags. Cap tokens so one DOM node is not mounted per unbounded tag.
    hashtagRegex.lastIndex = 0;
    let hashtagTokens = 0;
    while ((match = hashtagRegex.exec(processedContent)) !== null) {
      if (hashtagTokens >= MAX_EVENT_HASHTAGS) {
        break;
      }
      const fullMatch = match[0];
      const hashtag = match[1]; // The captured group without the #
      // Calculate the actual start position of the hashtag (excluding leading whitespace/linebreak marker)
      // fullMatch could be "#tag", " #tag", or "##LINEBREAK###tag"
      const hashtagWithHash = '#' + hashtag;
      const hashtagStart = match.index + fullMatch.indexOf(hashtagWithHash);
      matches.push({
        start: hashtagStart,
        end: hashtagStart + hashtagWithHash.length,
        content: hashtag, // Store just the tag text without #
        type: 'hashtag',
      });
      hashtagTokens++;
    }

    // Find YouTube URLs
    while ((match = youtubeRegex.exec(processedContent)) !== null) {
      // Pre-process the YouTube URL to avoid repeated calls in template
      const youtubeUrl = match[0];
      const processedUrl = this.media.getYouTubeEmbedUrl()(youtubeUrl);
      // Detect if this is a YouTube Short (9:16 portrait video)
      const isYouTubeShort = /(?:[a-zA-Z0-9-]+\.)?youtube\.com\/shorts\//.test(youtubeUrl);

      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: youtubeUrl,
        type: 'youtube',
        processedUrl: processedUrl,
        isYouTubeShort: isYouTubeShort,
      });
    }

    // Find Tidal URLs
    tidalRegex.lastIndex = 0;
    while ((match = tidalRegex.exec(processedContent)) !== null) {
      const tidalUrl = match[0];
      const resourceType = match[2]; // track, album, video, playlist
      const resourceId = match[3];
      // Tidal embed uses plural form: track -> tracks, album -> albums, etc.
      const embedPath = `${resourceType}s`;
      const processedUrl = this.media.getTidalEmbedUrl()(`https://embed.tidal.com/${embedPath}/${resourceId}`);

      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: tidalUrl,
        type: 'tidal',
        processedUrl: processedUrl,
      });
    }

    // Find Spotify URLs
    spotifyRegex.lastIndex = 0;
    while ((match = spotifyRegex.exec(processedContent)) !== null) {
      const spotifyUrl = match[0];
      const resourceType = match[2];
      const resourceId = match[3];
      const processedUrl = this.media.getSpotifyEmbedUrl()(`https://open.spotify.com/embed/${resourceType}/${resourceId}`);

      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: spotifyUrl,
        type: 'spotify',
        processedUrl,
      });
    }

    // Find image URLs
    imageRegex.lastIndex = 0;
    while ((match = imageRegex.exec(processedContent)) !== null) {
      const url = match[0];
      let blurhash: string | undefined;
      let thumbhash: string | undefined;
      let dimensions: { width: number; height: number } | undefined;

      // Check for imeta tag with matching URL
      if (eventTags) {
        const imeta = eventTags.find(t => t[0] === 'imeta' && t.some(v => v.startsWith('url ') && v.substring(4) === url));
        if (imeta) {
          // Extract blurhash
          const blurhashTag = imeta.find(v => v.startsWith('blurhash '));
          if (blurhashTag) {
            blurhash = blurhashTag.substring(9);
          }
          // Extract thumbhash
          const thumbhashTag = imeta.find(v => v.startsWith('thumbhash '));
          if (thumbhashTag) {
            thumbhash = thumbhashTag.substring(10);
          }
          // Extract dimensions
          const dimTag = imeta.find(v => v.startsWith('dim '));
          if (dimTag) {
            const dimValue = dimTag.substring(4);
            dimensions = this.parseDimValue(dimValue);
          }
        }
      }

      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: url,
        type: 'image',
        blurhash,
        thumbhash,
        dimensions
      });
    }

    // Find base64 images
    base64ImageRegex.lastIndex = 0;
    while ((match = base64ImageRegex.exec(processedContent)) !== null) {
      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: match[0],
        type: 'base64-image',
      });
    }

    // Find preview-only blob images
    blobImageRegex.lastIndex = 0;
    while ((match = blobImageRegex.exec(processedContent)) !== null) {
      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: match[0].replace('#nostria-image', ''),
        type: 'image',
      });
    }

    // Find video URLs
    videoRegex.lastIndex = 0;
    while ((match = videoRegex.exec(processedContent)) !== null) {
      const url = match[0];
      let type: 'video' | 'audio' = 'video';
      let waveform: number[] | undefined;
      let duration: number | undefined;
      let blurhash: string | undefined;
      let thumbhash: string | undefined;
      let thumbnail: string | undefined;
      let dimensions: { width: number; height: number } | undefined;

      if (eventTags) {
        const imeta = eventTags.find(t => t[0] === 'imeta' && t.some(v => v.startsWith('url ') && v.substring(4) === url));
        if (imeta) {
          const waveformTag = imeta.find(v => v.startsWith('waveform '));
          if (waveformTag) {
            waveform = waveformTag.substring(9).split(' ').map(Number);
            type = 'audio'; // Treat as audio if waveform is present
          }
          const durationTag = imeta.find(v => v.startsWith('duration '));
          if (durationTag) {
            duration = Number(durationTag.substring(9));
          }
          // Extract blurhash
          const blurhashTag = imeta.find(v => v.startsWith('blurhash '));
          if (blurhashTag) {
            blurhash = blurhashTag.substring(9);
          }
          // Extract thumbhash
          const thumbhashTag = imeta.find(v => v.startsWith('thumbhash '));
          if (thumbhashTag) {
            thumbhash = thumbhashTag.substring(10);
          }
          // Extract thumbnail image URL
          const imageTag = imeta.find(v => v.startsWith('image '));
          if (imageTag) {
            thumbnail = imageTag.substring(6);
          }
          // Extract dimensions
          const dimTag = imeta.find(v => v.startsWith('dim '));
          if (dimTag) {
            const dimValue = dimTag.substring(4);
            dimensions = this.parseDimValue(dimValue);
          }
        }
      }

      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: url,
        type: type,
        waveform,
        duration,
        blurhash,
        thumbhash,
        thumbnail,
        dimensions
      });
    }

    // Find base64 videos
    base64VideoRegex.lastIndex = 0;
    while ((match = base64VideoRegex.exec(processedContent)) !== null) {
      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: match[0],
        type: 'base64-video',
      });
    }

    // Find preview-only blob videos
    blobVideoRegex.lastIndex = 0;
    while ((match = blobVideoRegex.exec(processedContent)) !== null) {
      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: match[0].replace('#nostria-video', ''),
        type: 'video',
      });
    }

    // Find audio URLs
    audioRegex.lastIndex = 0;
    while ((match = audioRegex.exec(processedContent)) !== null) {
      const url = match[0];
      let waveform: number[] | undefined;
      let duration: number | undefined;

      if (eventTags) {
        // Look for imeta tag matching this URL
        // imeta tag format: ["imeta", "url <url>", "waveform <values>", "duration <seconds>"]
        const imeta = eventTags.find(t => t[0] === 'imeta' && t.some(v => v.startsWith('url ') && v.substring(4) === url));
        if (imeta) {
          const waveformTag = imeta.find(v => v.startsWith('waveform '));
          if (waveformTag) {
            waveform = waveformTag.substring(9).split(' ').map(Number);
          }
          const durationTag = imeta.find(v => v.startsWith('duration '));
          if (durationTag) {
            duration = Number(durationTag.substring(9));
          }
        }
      }

      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: url,
        type: 'audio',
        waveform,
        duration
      });
    }

    // Find PDF URLs
    pdfRegex.lastIndex = 0;
    while ((match = pdfRegex.exec(processedContent)) !== null) {
      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: match[0],
        type: 'pdf',
      });
    }

    // Find preview-only blob audio
    blobAudioRegex.lastIndex = 0;
    while ((match = blobAudioRegex.exec(processedContent)) !== null) {
      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: match[0].replace('#nostria-audio', ''),
        type: 'audio',
      });
    }

    // Find base64 audio
    base64AudioRegex.lastIndex = 0;
    while ((match = base64AudioRegex.exec(processedContent)) !== null) {
      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        content: match[0],
        type: 'base64-audio',
      });
    }

    // Find RSS feed URLs (before general URL matching)
    rssFeedRegex.lastIndex = 0;
    while ((match = rssFeedRegex.exec(processedContent)) !== null) {
      let rssUrl = match[0];
      const start = match.index;

      // Trim trailing punctuation
      const trailingPattern = /[)\],;!?.]+$/;
      while (trailingPattern.test(rssUrl)) {
        const lastChar = rssUrl.slice(-1);
        if (lastChar === '/' || lastChar === '#') break;
        rssUrl = rssUrl.slice(0, -1);
      }

      if (!rssUrl) continue;

      // Check if this position is already matched by a higher-priority match
      const isAlreadyMatched = matches.some(m =>
        (start >= m.start && start < m.end) ||
        (start + rssUrl.length > m.start && start + rssUrl.length <= m.end)
      );

      if (!isAlreadyMatched) {
        // Ensure URL has protocol for fetching
        const normalizedUrl = rssUrl.startsWith('http') ? rssUrl : `https://${rssUrl}`;
        matches.push({
          start,
          end: start + rssUrl.length,
          content: normalizedUrl,
          type: 'rss-feed',
        });
      }
    }

    // Find remaining URLs
    urlRegex.lastIndex = 0;
    while ((match = urlRegex.exec(processedContent)) !== null) {
      let rawUrl = match[0];
      const start = match.index;

      // Trim trailing punctuation that is unlikely part of the URL
      const trailingPattern = /[)\],;!?.]+$/;
      while (trailingPattern.test(rawUrl)) {
        const lastChar = rawUrl.slice(-1);
        if (lastChar === '/' || lastChar === '#') break; // keep structural chars
        if (lastChar === ')') {
          const openCount = (rawUrl.match(/\(/g) || []).length;
          const closeCount = (rawUrl.match(/\)/g) || []).length;
          if (closeCount <= openCount) break;
        }
        if (lastChar === ']') {
          const openCount = (rawUrl.match(/\[/g) || []).length;
          const closeCount = (rawUrl.match(/\]/g) || []).length;
          if (closeCount <= openCount) break;
        }
        rawUrl = rawUrl.slice(0, -1);
      }

      if (!rawUrl) continue;

      // Check if this URL overlaps with any existing match (YouTube, image, video, audio, etc.)
      const overlapsWithExisting = matches.some(m =>
        (start >= m.start && start < m.end) ||
        (start + rawUrl.length > m.start && start + rawUrl.length <= m.end) ||
        (start <= m.start && start + rawUrl.length >= m.end)
      );
      if (!overlapsWithExisting) {
        const imeta = eventTags?.find(t => t[0] === 'imeta' && t.some(v => v.startsWith('url ') && v.substring(4) === rawUrl));
        const mimeType = imeta?.find(v => v.startsWith('m '))?.substring(2).toLowerCase();
        matches.push({
          start,
          end: start + rawUrl.length,
          content: rawUrl,
          type: mimeType === 'application/pdf' ? 'pdf' : 'url',
        });
      }
    }

    // Find bare-domain URLs (without protocol), e.g. app.social or mywebsite.com/path
    bareDomainUrlRegex.lastIndex = 0;
    while ((match = bareDomainUrlRegex.exec(processedContent)) !== null) {
      const boundary = match[1] || '';
      let rawUrl = match[2] || '';
      const start = match.index + boundary.length;

      if (!rawUrl) continue;

      // Skip email addresses (e.g. hello@mywebsite.com)
      const charBefore = start > 0 ? processedContent[start - 1] : '';
      if (charBefore === '@') {
        continue;
      }

      // Trim trailing punctuation that is unlikely part of the URL
      const trailingPattern = /[)\],;!?.]+$/;
      while (trailingPattern.test(rawUrl)) {
        const lastChar = rawUrl.slice(-1);
        if (lastChar === '/' || lastChar === '#') break; // keep structural chars
        if (lastChar === ')') {
          const openCount = (rawUrl.match(/\(/g) || []).length;
          const closeCount = (rawUrl.match(/\)/g) || []).length;
          if (closeCount <= openCount) break;
        }
        if (lastChar === ']') {
          const openCount = (rawUrl.match(/\[/g) || []).length;
          const closeCount = (rawUrl.match(/\]/g) || []).length;
          if (closeCount <= openCount) break;
        }
        rawUrl = rawUrl.slice(0, -1);
      }

      if (!rawUrl) continue;

      if (this.shouldIgnoreBareLinkDomain(rawUrl)) {
        continue;
      }

      // Normalize bare domains to clickable hrefs
      const normalizedUrl = `https://${rawUrl}`;

      // Check overlap against existing matches
      const overlapsWithExisting = matches.some(m =>
        (start >= m.start && start < m.end) ||
        (start + rawUrl.length > m.start && start + rawUrl.length <= m.end) ||
        (start <= m.start && start + rawUrl.length >= m.end)
      );

      if (!overlapsWithExisting) {
        matches.push({
          start,
          end: start + rawUrl.length,
          content: normalizedUrl,
          type: 'url',
        });
      }
    }

    // Sort matches by their starting position
    matches.sort((a, b) => a.start - b.start);

    // Process text segments and matches with deterministic IDs
    for (const match of matches) {
      // Add text segment before the match
      if (match.start > lastIndex) {
        const textSegment = processedContent.substring(lastIndex, match.start);
        this.processTextSegment(textSegment, tokens, lastIndex);
      }

      // Add the match as a token with deterministic ID based on position and content
      const tokenId = this.generateStableTokenId(match.start, match.content, match.type);
      const token: ContentToken = {
        id: tokenId,
        type: match.type,
        content: match.content,
      };

      if (match.nostrData) {
        token.nostrData = match.nostrData;
      }

      if (match.emoji) {
        token.emoji = match.emoji;
      }

      if (match.customEmoji) {
        token.customEmoji = match.customEmoji;
      }

      if (match.emojiSetAddress) {
        token.emojiSetAddress = match.emojiSetAddress;
      }

      if (match.processedUrl) {
        token.processedUrl = match.processedUrl;
      }

      if (match.cashuData) {
        token.cashuData = match.cashuData;
      }

      if (match.bolt11Data) {
        token.bolt11Data = match.bolt11Data;
      }

      if (match.bolt12Data) {
        token.bolt12Data = match.bolt12Data;
      }

      if (match.waveform) {
        token.waveform = match.waveform;
      }

      if (match.duration) {
        token.duration = match.duration;
      }

      if (match.blurhash) {
        token.blurhash = match.blurhash;
      }

      if (match.thumbhash) {
        token.thumbhash = match.thumbhash;
      }

      if (match.thumbnail) {
        token.thumbnail = match.thumbnail;
      }

      if (match.dimensions) {
        token.dimensions = match.dimensions;
      }

      if (match.isYouTubeShort) {
        token.isYouTubeShort = match.isYouTubeShort;
      }

      tokens.push(token);

      lastIndex = match.end;
    }

    // Add remaining text after the last match
    if (lastIndex < processedContent.length) {
      const textSegment = processedContent.substring(lastIndex);
      this.processTextSegment(textSegment, tokens, lastIndex);
    }

    return { tokens, pendingMentions };
  }

  private normalizeContent(content: unknown): string {
    if (typeof content === 'string') {
      return this.utilities.normalizeRenderedEventContent(content);
    }

    if (content == null) {
      return '';
    }

    try {
      return JSON.stringify(content);
    } catch {
      return String(content);
    }
  }
  private processTextSegment(segment: string, tokens: ContentToken[], basePosition: number): void {
    // Process line breaks in text segments
    const parts = segment.split('##LINEBREAK##');

    for (let i = 0; i < parts.length; i++) {
      // Add text token if there's any content (including whitespace between inline elements)
      // Empty strings (from empty lines) are skipped - they're represented by consecutive linebreaks
      if (parts[i].length > 0) {
        const tokenId = this.generateStableTokenId(basePosition + i, parts[i], 'text');
        tokens.push({
          id: tokenId,
          type: 'text',
          content: parts[i],
        });
      }

      // Add a line break token after each part except the last one
      if (i < parts.length - 1) {
        const linebreakId = this.generateStableTokenId(basePosition + i, '', 'linebreak');
        tokens.push({
          id: linebreakId,
          type: 'linebreak',
          content: '',
        });
      }
    }
  }

  private shouldIgnoreBareLinkDomain(rawUrl: string): boolean {
    const domain = rawUrl.split('/')[0]?.toLowerCase();
    return domain ? this.ignoredBareLinkDomains.has(domain) : false;
  }

  /**
   * Generate a stable token ID based on position and content
   */
  private generateStableTokenId(position: number, content: string, type: string): number {
    // Create a simple hash from position, content, and type
    let hash = 0;
    const str = `${position}-${type}-${content}`;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    return Math.abs(hash);
  }
}
