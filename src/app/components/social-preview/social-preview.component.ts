import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal } from '@angular/core';
import DOMPurify from 'dompurify';
import { OpenGraphData, OpenGraphService } from '../../services/opengraph.service';
import { MatCardModule } from '@angular/material/card';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { ThemeService } from '../../services/theme.service';
import { isXStatusUrl } from '../../utils/url-cleaner';

@Component({
  selector: 'app-social-preview',
  imports: [MatCardModule, MatIconModule, MatProgressSpinnerModule],
  templateUrl: './social-preview.component.html',
  styleUrl: './social-preview.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SocialPreviewComponent {
  openGraphService = inject(OpenGraphService);
  private themeService = inject(ThemeService);

  /** When true, renders a smaller preview with thumbnail + title + URL only (no description). */
  compact = input<boolean>(false);
  readonly inStrip = input(false);
  readonly failedImage = signal<string | undefined>(undefined);
  readonly destination = computed(() => {
    const url = this.url();
    try {
      const { hostname, pathname } = new URL(url);
      return { host: hostname.replace(/^www\./i, ''), path: pathname === '/' ? '' : pathname };
    } catch {
      return { host: url, path: '' };
    }
  });
  prominentImage = input<boolean>(false);
  singleLinkLayout = input<boolean>(false);

  url = input<string>('');
  previewData = input<OpenGraphData | null>(null);
  preview = signal<OpenGraphData>({ url: '', loading: false, error: false });
  safeEmbedHtml = signal<string | null>(null);

  constructor() {
    effect(() => {
      const providedPreview = this.previewData();

      if (providedPreview) {
        this.setPreviewData(providedPreview);
        return;
      }

      const url = this.url();
      if (!this.inStrip() && isXStatusUrl(url)) {
        this.themeService.darkMode();
        this.openGraphService.clearCache(url);
      }

      void this.loadSocialPreview(url);
    });
  }

  private setPreviewData(data: OpenGraphData): void {
    this.safeEmbedHtml.set(this.inStrip() ? null : this.buildSafeEmbedHtml(data.embedHtml));
    this.preview.set(data);
  }

  async loadSocialPreview(url: string): Promise<void> {
    if (!url) {
      this.preview.set({ url: '', loading: false, error: false });
      this.safeEmbedHtml.set(null);
      return;
    }

    this.preview.set({ url, loading: true, error: false });

    try {
      const data = await this.openGraphService.getOpenGraphData(url);
      if (this.url() === url && !this.previewData()) this.setPreviewData(data);
    } catch (error) {
      if (this.url() !== url || this.previewData()) return;
      this.safeEmbedHtml.set(null);
      this.preview.update(prev => ({ ...prev, loading: false, error: true }));
      console.error('Failed to load preview:', error);
    }
  }

  private buildSafeEmbedHtml(embedHtml?: string): string | null {
    if (!embedHtml || !DOMPurify.isSupported) return null;

    // Show the quote without running a third-party widget in Nostria's origin.
    return DOMPurify.sanitize(embedHtml, {
      ALLOWED_TAGS: ['blockquote', 'p', 'br', 'a', 'span'],
      ALLOWED_ATTR: ['dir', 'lang', 'href'],
      ALLOWED_URI_REGEXP: /^https:\/\//i,
      ALLOW_DATA_ATTR: false,
    });
  }
}
