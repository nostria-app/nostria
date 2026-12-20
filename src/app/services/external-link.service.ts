import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { inject, PLATFORM_ID, Service } from '@angular/core';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isNip29InviteUrl } from '../utils/nip29-invite-url';
import { PlatformService } from './platform.service';

@Service()
export class ExternalLinkService {
  private readonly document = inject(DOCUMENT);
  private readonly platform = inject(PlatformService);
  private readonly platformId = inject(PLATFORM_ID);
  private readonly isBrowser = isPlatformBrowser(this.platformId);
  private initialized = false;
  private originalWindowOpen?: Window['open'];
  private openerModulePromise?: Promise<typeof import('@tauri-apps/plugin-opener')>;

  initialize(): void {
    if (this.initialized || !this.isBrowser || !isTauri()) {
      return;
    }

    this.initialized = true;
    this.originalWindowOpen = window.open.bind(window);
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      if (url !== undefined && this.shouldOpenExternally(url)) {
        void this.openExternally(url.toString());
        return null;
      }

      return this.originalWindowOpen?.(url as string | URL, target, features) ?? null;
    }) as Window['open'];

    this.document.addEventListener('click', this.handleDocumentClick, true);
    if (this.platform.isWindows()) {
      // WebView2 leaves the clicked cross-origin iframe (or our link) focused.
      // Remember that element so closing the window never restarts a different note.
      let source: Element | null = null;
      void listen<boolean>('youtube-sign-in-window', ({ payload: opened }) => {
        if (opened) {
          const active = this.document.activeElement;
          source = active?.matches('a.youtube-sign-in, iframe[appYouTubeEmbed]') ? active : null;
        } else {
          if (source?.isConnected) source.dispatchEvent(new Event('youtubeSignInClosed'));
          source = null;
        }
      }, { target: 'main' }).catch(() => console.warn('YouTube sign-in retry unavailable'));
    }
  }

  private readonly handleDocumentClick = (event: Event): void => {
    if (!(event instanceof MouseEvent) || event.defaultPrevented || event.button !== 0) {
      return;
    }

    // On Windows the opener plugin's automatic click handler is disabled for WebView2.
    if (event.metaKey || event.altKey || ((event.ctrlKey || event.shiftKey) && !this.platform.isWindows())) {
      return;
    }

    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }

    const anchor = target.closest('a[href]');
    if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute('download')) {
      return;
    }

    const href = anchor.getAttribute('href');
    if (!href || isNip29InviteUrl(href, window.location.href) || !this.shouldOpenExternally(href)) {
      return;
    }

    // Let the native popup handler open YouTube using the app's WebView2 profile.
    // Modified clicks retain the external browser option.
    if (this.platform.isWindows() && !event.ctrlKey && !event.shiftKey &&
        anchor.matches('a.youtube-sign-in[target="_blank"]') &&
        anchor.origin === 'https://www.youtube.com' && anchor.pathname === '/signin') {
      anchor.focus({ preventScroll: true });
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    void this.openExternally(href);
  };

  private shouldOpenExternally(url: string | URL): boolean {
    const normalizedUrl = this.toUrl(url);
    if (!normalizedUrl) {
      return false;
    }

    if (normalizedUrl.protocol === 'mailto:' || normalizedUrl.protocol === 'tel:' || normalizedUrl.protocol === 'nostr:') {
      return true;
    }

    if (normalizedUrl.protocol !== 'http:' && normalizedUrl.protocol !== 'https:') {
      return false;
    }

    return normalizedUrl.origin !== window.location.origin;
  }

  private toUrl(url: string | URL): URL | null {
    try {
      return url instanceof URL ? url : new URL(url, window.location.href);
    } catch {
      return null;
    }
  }

  private async openExternally(url: string): Promise<void> {
    const openerModule = await this.getOpenerModule();
    await openerModule.openUrl(url);
  }

  private getOpenerModule(): Promise<typeof import('@tauri-apps/plugin-opener')> {
    this.openerModulePromise ??= import('@tauri-apps/plugin-opener');
    return this.openerModulePromise;
  }
}
