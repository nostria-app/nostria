import { DOCUMENT } from '@angular/common';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { emit } from '@tauri-apps/api/event';
import { ExternalLinkService } from './external-link.service';
import { PlatformService } from './platform.service';

describe('ExternalLinkService in WebView2', () => {
  const originalOpen = window.open;

  afterEach(() => {
    window.open = originalOpen;
    vi.unstubAllGlobals();
    clearMocks();
  });

  it('uses WebView2 for the player sign-in link and the browser for modified or ordinary links', async () => {
    const doc = document.implementation.createHTMLDocument();
    const invoke = vi.fn();
    vi.stubGlobal('isTauri', true);
    mockIPC(invoke, { shouldMockEvents: true });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: DOCUMENT, useValue: doc },
        { provide: PlatformService, useValue: { isWindows: signal(true) } satisfies Pick<PlatformService, 'isWindows'> },
      ],
    });
    TestBed.inject(ExternalLinkService).initialize();

    const link = doc.createElement('a');
    link.href = 'https://www.youtube.com/signin?next=%2Fwatch%3Fv%3DdQw4w9WgXcQ';
    link.target = '_blank';
    doc.body.append(link);
    link.className = 'youtube-sign-in';
    const normalClick = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(normalClick);
    expect(normalClick.defaultPrevented).toBe(false);
    expect(invoke).not.toHaveBeenCalled();

    const closed = vi.fn();
    link.addEventListener('youtubeSignInClosed', closed);
    const active = vi.spyOn(doc, 'activeElement', 'get').mockReturnValue(link);
    await emit('youtube-sign-in-window', true);
    active.mockReturnValue(doc.body);
    await emit('youtube-sign-in-window', false);
    expect(closed).toHaveBeenCalledOnce();
    active.mockRestore();

    for (const modifiers of [{ ctrlKey: true }, { shiftKey: true }, {}]) {
      if (!modifiers.ctrlKey && !modifiers.shiftKey) link.className = '';
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, ...modifiers });
      link.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
    }
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', expect.objectContaining({ url: link.href }));
  });
});
