import { DOCUMENT } from '@angular/common';
import { inject, Service } from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { getYouTubeVideoId, isXStatusUrl, normalizePreviewUrl } from '../utils/url-cleaner';

export interface OpenGraphData {
  url: string;
  title?: string;
  description?: string;
  image?: string;
  imageWidth?: number;
  imageHeight?: number;
  siteName?: string;
  type?: string;
  providerName?: string;
  authorName?: string;
  authorUrl?: string;
  embedHtml?: string;
  previewType?: 'generic' | 'x-post' | 'blocked';
  loading: boolean;
  error: boolean;
  errorMessage?: string;
}

@Service()
export class OpenGraphService {
  private document = inject(DOCUMENT);
  private sanitizer = inject(DomSanitizer);
  // Cache the request itself so duplicate cards share work even during the first render.
  private readonly cache = new Map<string, Promise<OpenGraphData>>();
  private readonly MAX_CACHE_SIZE = 500;

  async getOpenGraphData(url: string): Promise<OpenGraphData> {
    const normalizedUrl = normalizePreviewUrl(url);
    if (this.shouldSkipPreview(normalizedUrl)) {
      return this.createBlockedPreview(normalizedUrl);
    }

    const key = this.getCacheKey(normalizedUrl);
    const cached = this.cache.get(key);
    if (cached) return cached;

    if (this.cache.size >= this.MAX_CACHE_SIZE) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }

    const request = this.fetchPreview(normalizedUrl);
    this.cache.set(key, request);
    const result = await request;
    if (result.error && this.cache.get(key) === request) {
      this.cache.delete(key);
    }
    return result;
  }

  private async fetchPreview(normalizedUrl: string): Promise<OpenGraphData> {
    try {
      if (isXStatusUrl(normalizedUrl)) {
        try {
          const xPostEmbed = await this.getXPostEmbedData(normalizedUrl);

          if (xPostEmbed) {
            return xPostEmbed;
          }
        } catch (error) {
          console.warn(`Failed to fetch X oEmbed for ${normalizedUrl}:`, error);
        }
      }

      const proxyUrl = `https://metadata.nostria.app/og?url=${encodeURIComponent(normalizedUrl)}`;

      const response = await fetch(proxyUrl, {
        signal: AbortSignal.timeout(10_000),
        headers: {
          Accept: 'application/json',
        },
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch URL: ${response.status} ${response.statusText}`);
      }

      // Parse JSON response instead of HTML
      const jsonData = await response.json();

      // Map the JSON response to our OpenGraphData interface
      const metadata: OpenGraphData = {
        url: normalizedUrl,
        title: jsonData.title,
        description: jsonData.description,
        image: this.resolveImage(jsonData.image, normalizedUrl),
        imageWidth: jsonData.imageWidth ? parseInt(jsonData.imageWidth, 10) : undefined,
        imageHeight: jsonData.imageHeight ? parseInt(jsonData.imageHeight, 10) : undefined,
        siteName: jsonData.siteName || jsonData.site_name,
        type: jsonData.type,
        providerName: jsonData.providerName || jsonData.provider_name,
        previewType: 'generic',
        loading: false,
        error: false,
      };

      return this.enrichYouTubePreview(metadata, normalizedUrl);
    } catch (error) {
      console.error(`Error fetching OpenGraph data for ${normalizedUrl}:`, error);

      const youtubeFallback = this.createYouTubeFallbackPreview(normalizedUrl);
      if (youtubeFallback) {
        return youtubeFallback;
      }

      return {
        url: normalizedUrl,
        loading: false,
        error: true,
        errorMessage: error instanceof Error ? error.message : 'Failed to fetch metadata',
      };
    }
  }

  private enrichYouTubePreview(metadata: OpenGraphData, normalizedUrl: string): OpenGraphData {
    const youtubeId = getYouTubeVideoId(normalizedUrl);
    if (!youtubeId) {
      return metadata;
    }

    return {
      ...metadata,
      image: metadata.image || this.getYouTubeThumbnailUrl(youtubeId),
      siteName: metadata.siteName || 'YouTube',
      providerName: metadata.providerName || 'YouTube',
      title: metadata.title || 'YouTube video',
      description: metadata.description || 'Watch on YouTube',
    };
  }

  private createYouTubeFallbackPreview(url: string): OpenGraphData | null {
    const youtubeId = getYouTubeVideoId(url);
    if (!youtubeId) {
      return null;
    }

    return {
      url,
      title: 'YouTube video',
      description: 'Watch on YouTube',
      image: this.getYouTubeThumbnailUrl(youtubeId),
      siteName: 'YouTube',
      providerName: 'YouTube',
      previewType: 'generic',
      loading: false,
      error: false,
    };
  }

  private shouldSkipPreview(url: string): boolean {
    try {
      const hostname = new URL(url).hostname.toLowerCase();
      return hostname === 'reddit.com' || hostname.endsWith('.reddit.com');
    } catch {
      return false;
    }
  }

  private createBlockedPreview(url: string): OpenGraphData {
    let title = 'Link preview unavailable';
    let siteName: string | undefined;

    try {
      const parsedUrl = new URL(url);
      siteName = parsedUrl.hostname.replace(/^www\./, '');
      title = siteName === 'reddit.com' ? 'Reddit link' : siteName;
    } catch {
      // Keep the generic fallback title when URL parsing fails.
    }

    return {
      url,
      title,
      description: 'Open the link to view it directly.',
      siteName,
      previewType: 'blocked',
      loading: false,
      error: false,
    };
  }

  private getYouTubeThumbnailUrl(videoId: string): string {
    return `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`;
  }

  private getCacheKey(url: string): string {
    if (!isXStatusUrl(url)) {
      return url;
    }

    const theme = this.getXEmbedTheme() || 'light';
    return `${url}::theme:${theme}`;
  }

  private async getXPostEmbedData(url: string): Promise<OpenGraphData | null> {
    const endpoint = new URL('https://publish.twitter.com/oembed');
    endpoint.searchParams.set('url', url);
    endpoint.searchParams.set('omit_script', 'true');
    endpoint.searchParams.set('dnt', 'true');

    const theme = this.getXEmbedTheme();
    if (theme) {
      endpoint.searchParams.set('theme', theme);
    }

    const response = await fetch(endpoint.toString(), {
      signal: AbortSignal.timeout(10_000),
      headers: {
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch X oEmbed: ${response.status} ${response.statusText}`);
    }

    const jsonData = await response.json();
    const embedHtml = this.stripScripts(typeof jsonData.html === 'string' ? jsonData.html : '');

    if (!embedHtml) {
      return null;
    }

    return {
      url,
      title: jsonData.author_name ? `${jsonData.author_name} on X` : 'X Post',
      description: 'Embedded X post',
      providerName: jsonData.provider_name || 'X',
      authorName: jsonData.author_name,
      authorUrl: jsonData.author_url,
      embedHtml,
      previewType: 'x-post',
      type: typeof jsonData.type === 'string' ? jsonData.type : 'rich',
      loading: false,
      error: false,
    };
  }

  private getXEmbedTheme(): 'dark' | 'light' | null {
    const rootElement = this.document?.documentElement;
    const bodyElement = this.document?.body;
    const isDarkMode = rootElement?.classList.contains('dark') || bodyElement?.classList.contains('dark');

    if (isDarkMode) {
      return 'dark';
    }

    if (rootElement || bodyElement) {
      return 'light';
    }

    return null;
  }

  private stripScripts(html: string): string {
    return html.replace(/<script[\s\S]*?<\/script>/gi, '').trim();
  }

  private resolveImage(value: unknown, pageUrl: string): string | undefined {
    if (typeof value !== 'string' || !value.trim()) return undefined;
    try {
      const image = new URL(value, pageUrl);
      if (image.username || image.password) return undefined;
      // Some HTTPS pages, including Fountain episodes, advertise HTTP artwork.
      if (image.protocol === 'http:') image.protocol = 'https:';
      return image.protocol === 'https:' ? image.href : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Clears the cache for a specific URL or all URLs if no URL is provided
   */
  clearCache(url?: string): void {
    if (url) {
      const normalizedUrl = normalizePreviewUrl(url);

      if (isXStatusUrl(normalizedUrl)) {
        const keysToDelete = [...this.cache.keys()].filter(key => key.startsWith(`${normalizedUrl}::theme:`));
        for (const key of keysToDelete) {
          this.cache.delete(key);
        }
        return;
      }

      this.cache.delete(normalizedUrl);
    } else {
      this.cache.clear();
    }
  }

  /**
   * Creates a safe resource URL for iframes or other embedded content
   */
  getSafeUrl(url: string): SafeResourceUrl {
    return this.sanitizer.bypassSecurityTrustResourceUrl(url);
  }

  /**
   * Gets OpenGraph data for multiple URLs
   */
  async getMultipleOpenGraphData(urls: string[]): Promise<OpenGraphData[]> {
    const promises = urls.map(url => this.getOpenGraphData(url));
    return await Promise.all(promises);
  }
}
