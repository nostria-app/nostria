import { DOCUMENT } from '@angular/common';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { ExternalLinkService } from './external-link.service';
import { PlatformService } from './platform.service';

describe('ExternalLinkService in WebView2', () => {
  const originalOpen = window.open;

  afterEach(() => {
    window.open = originalOpen;
    vi.unstubAllGlobals();
    clearMocks();
  });

  it('opens YouTube sign-in once per click, including Ctrl and Shift clicks', async () => {
    const doc = document.implementation.createHTMLDocument();
    const invoke = vi.fn();
    vi.stubGlobal('isTauri', true);
    mockIPC(invoke);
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
    for (const modifiers of [{}, { ctrlKey: true }, { shiftKey: true }]) {
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, ...modifiers });
      link.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
    }
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', expect.objectContaining({ url: link.href }));
  });
});
