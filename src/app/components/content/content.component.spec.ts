import { beforeEach, describe, expect, it, vi, type MockedObject } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ContentComponent } from './content.component';
import { provideRouter } from '@angular/router';
import { SettingsService } from '../../services/settings.service';
import { ParsingService } from '../../services/parsing.service';
import { LayoutService } from '../../services/layout.service';
import { OpenGraphService } from '../../services/opengraph.service';
import { signal } from '@angular/core';
import type { ContentToken } from '../../services/parsing.service';

describe('ContentComponent', () => {
  let component: ContentComponent;
  let fixture: ComponentFixture<ContentComponent>;
  let mockSettingsService: MockedObject<SettingsService> & {
    settings: ReturnType<typeof signal>;
  };
  let mockParsingService: MockedObject<ParsingService>;
  let mockLayoutService: MockedObject<LayoutService>;
  let mockOpenGraphService: MockedObject<OpenGraphService>;

  beforeEach(async () => {
    mockParsingService = {
      parseContent: vi.fn().mockName("ParsingService.parseContent"),
      clearNostrUriCache: vi.fn().mockName("ParsingService.clearNostrUriCache"),
      extractNostrUriIdentifier: vi.fn().mockName("ParsingService.extractNostrUriIdentifier")
    } as unknown as MockedObject<ParsingService>;
    mockParsingService.parseContent.mockResolvedValue({
      tokens: [],
      pendingMentions: [],
    });

    mockLayoutService = {
      openProfile: vi.fn().mockName("LayoutService.openProfile"),
      openGenericEvent: vi.fn().mockName("LayoutService.openGenericEvent"),
      openArticle: vi.fn().mockName("LayoutService.openArticle")
    } as unknown as MockedObject<LayoutService>;

    mockOpenGraphService = {
      getOpenGraphData: vi.fn().mockName('OpenGraphService.getOpenGraphData')
    } as unknown as MockedObject<OpenGraphService>;
    mockOpenGraphService.getOpenGraphData.mockImplementation(async url => ({ url, loading: false, error: false }));

    mockSettingsService = {
      settings: signal({ socialSharingPreview: false }),
    } as unknown as MockedObject<SettingsService> & {
      settings: ReturnType<typeof signal>;
    };

    await TestBed.configureTestingModule({
      imports: [ContentComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: SettingsService, useValue: mockSettingsService },
        { provide: ParsingService, useValue: mockParsingService },
        { provide: LayoutService, useValue: mockLayoutService },
        { provide: OpenGraphService, useValue: mockOpenGraphService },
        provideRouter([]),
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(ContentComponent);
    component = fixture.componentInstance;
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('should have empty content by default', () => {
    expect(component.content()).toBe('');
  });

  it('should accept content via signal input', () => {
    fixture.componentRef.setInput('content', 'Hello world');
    fixture.detectChanges();
    expect(component.content()).toBe('Hello world');
  });

  it('should accept undefined content', () => {
    fixture.componentRef.setInput('content', undefined);
    fixture.detectChanges();
    expect(component.content()).toBeUndefined();
  });

  it('should not show content tokens before visibility', () => {
    fixture.componentRef.setInput('content', 'Test content');
    fixture.detectChanges();
    // Content tokens should be empty when not yet visible
    expect(component.contentTokens()).toEqual([]);
  });

  it('should treat feed content as visible when preloaded', () => {
    fixture.componentRef.setInput('inFeedsPanel', true);
    fixture.componentRef.setInput('content', 'Test content');

    const contentElement = fixture.nativeElement.querySelector('.content-container') as HTMLDivElement;
    vi.spyOn(contentElement, 'getBoundingClientRect').mockReturnValue({
      top: 1500,
      bottom: 1600,
      left: 0,
      right: 300,
      width: 300,
      height: 100,
      x: 0,
      y: 1500,
      toJSON: () => ({}),
    } as DOMRect);

    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(900);
    fixture.detectChanges();

    expect(component.shouldShowContent()).toBe(true);
  });

  it('should accept event input', () => {
    expect(component.event()).toBeNull();
  });

  it('should default hideTaggedReferences to false', () => {
    expect(component.hideTaggedReferences()).toBe(false);
  });

  it('should accept hideTaggedReferences input', () => {
    fixture.componentRef.setInput('hideTaggedReferences', true);
    fixture.detectChanges();
    expect(component.hideTaggedReferences()).toBe(true);
  });

  it('should default disableExpansion to false', () => {
    expect(component.disableExpansion()).toBe(false);
  });

  it('should default hideSocialPreviews to false', () => {
    expect(component.hideSocialPreviews()).toBe(false);
  });

  it('should default hideInlineMediaAndLinks to false', () => {
    expect(component.hideInlineMediaAndLinks()).toBe(false);
  });

  it('keeps links readable in collapsed notes when previews are disabled', async () => {
    mockParsingService.parseContent.mockResolvedValue({
      tokens: [
        { id: 1, type: 'text', content: 'hello ' },
        { id: 2, type: 'url', content: 'https://example.com' },
        { id: 3, type: 'image', content: 'https://example.com/a.jpg' },
        { id: 4, type: 'video', content: 'https://example.com/a.mp4' },
      ],
      pendingMentions: [],
    });
    fixture.componentRef.setInput('content', 'hello https://example.com');
    fixture.componentRef.setInput('hideInlineMediaAndLinks', true);
    fixture.componentRef.setInput('hideSocialPreviews', true);
    fixture.detectChanges();

    const types = () => component.displayContentTokens().map(token => token.type);
    await vi.waitFor(() => expect(types()).toEqual(['text', 'url']));
    mockSettingsService.settings.set({ socialSharingPreview: true });
    fixture.detectChanges();
    expect(types()).toEqual(['text']);
    expect(mockOpenGraphService.getOpenGraphData).not.toHaveBeenCalled();
  });

  it('reuses previews when the ordered destinations have not changed', async () => {
    mockSettingsService.settings.set({ socialSharingPreview: true });
    mockParsingService.parseContent.mockResolvedValue({
      tokens: [
        { id: 1, type: 'url', content: 'https://example.com/read' },
        { id: 2, type: 'url', content: 'https://example.com/read?utm_source=test' },
      ],
      pendingMentions: [],
    });
    fixture.componentRef.setInput('content', 'https://example.com/read https://example.com/read?utm_source=test');
    fixture.detectChanges();
    await vi.waitFor(() => expect(component.socialPreviews()[0]?.loading).toBe(false));
    mockSettingsService.settings.set({ socialSharingPreview: true });
    fixture.detectChanges();
    expect(mockOpenGraphService.getOpenGraphData).toHaveBeenCalledExactlyOnceWith('https://example.com/read');
  });

  it('should preserve linebreaks when hiding media tokens', () => {
    (component as unknown as {
      _hasBeenVisible: {
        set: (value: boolean) => void;
      };
      _cachedTokens: {
        set: (value: {
          id: number;
          type: string;
          content: string;
        }[]) => void;
      };
    })._hasBeenVisible.set(true);

    (component as unknown as {
      _cachedTokens: {
        set: (value: {
          id: number;
          type: string;
          content: string;
        }[]) => void;
      };
    })._cachedTokens.set([
      { id: 1, type: 'text', content: 'Top text' },
      { id: 2, type: 'linebreak', content: '\n' },
      { id: 3, type: 'video', content: 'https://example.com/a.mp4' },
      { id: 4, type: 'linebreak', content: '\n' },
      { id: 5, type: 'text', content: 'Bottom text' },
    ]);

    fixture.componentRef.setInput('hideInlineMediaAndLinks', true);
    fixture.detectChanges();

    const displayed = component.displayContentTokens();
    expect(displayed.map(token => token.type)).toEqual(['text', 'linebreak', 'linebreak', 'text']);
  });

  it('should compute proxyWebUrl as null when no event', () => {
    expect(component.proxyWebUrl()).toBeNull();
  });

  it('should compute proxyWebUrl from event proxy tag', () => {
    const mockEvent = {
      id: 'test',
      pubkey: 'abc',
      created_at: 1000,
      kind: 1,
      tags: [['proxy', 'https://mastodon.social/@user/123', 'web']],
      content: 'test',
      sig: 'sig',
    };
    fixture.componentRef.setInput('event', mockEvent);
    fixture.detectChanges();
    expect(component.proxyWebUrl()).toBe('https://mastodon.social/@user/123');
  });

  it('should return null proxyWebUrl when proxy tag has wrong type', () => {
    const mockEvent = {
      id: 'test',
      pubkey: 'abc',
      created_at: 1000,
      kind: 1,
      tags: [['proxy', 'https://mastodon.social/@user/123', 'activitypub']],
      content: 'test',
      sig: 'sig',
    };
    fixture.componentRef.setInput('event', mockEvent);
    fixture.detectChanges();
    expect(component.proxyWebUrl()).toBeNull();
  });

  it('should update content when input changes', () => {
    fixture.componentRef.setInput('content', 'First');
    fixture.detectChanges();
    expect(component.content()).toBe('First');

    fixture.componentRef.setInput('content', 'Second');
    fixture.detectChanges();
    expect(component.content()).toBe('Second');
  });

  it('does not evict URI lookups belonging to other notes when destroyed', () => {
    fixture.componentRef.setInput('content', 'test');
    fixture.detectChanges();
    fixture.destroy();
    expect(mockParsingService.clearNostrUriCache).not.toHaveBeenCalled();
  });

  it('renders the latest content when an earlier parse finishes late', async () => {
    type Parsed = Awaited<ReturnType<ParsingService['parseContent']>>;
    let resolveFirst!: (result: Parsed) => void;
    const first = new Promise<Parsed>(resolve => { resolveFirst = resolve; });
    mockParsingService.parseContent.mockReturnValueOnce(first);
    fixture.componentRef.setInput('content', 'First');
    fixture.detectChanges();
    await vi.waitFor(() => expect(mockParsingService.parseContent).toHaveBeenCalledTimes(1));

    mockParsingService.parseContent.mockResolvedValueOnce({
      tokens: [{ type: 'text', id: 0, content: 'Second' }], pendingMentions: [],
    });
    fixture.componentRef.setInput('content', 'Second');
    fixture.detectChanges();
    await vi.waitFor(() => expect(component.contentTokens()[0]?.content).toBe('Second'));
    resolveFirst({ tokens: [{ type: 'text', id: 0, content: 'First' }], pendingMentions: [] });
    await first;
    expect(component.contentTokens()[0]?.content).toBe('Second');
  });

  it('should replace previewed URLs with inline preview token metadata', () => {
    mockSettingsService.settings.set({ socialSharingPreview: true });

    (component as unknown as {
      _hasBeenVisible: { set: (value: boolean) => void };
      _cachedTokens: { set: (value: ContentToken[]) => void };
    })._hasBeenVisible.set(true);

    (component as unknown as {
      _cachedTokens: { set: (value: ContentToken[]) => void };
    })._cachedTokens.set([
      { id: 1, type: 'text', content: 'Before ' } as ContentToken,
      { id: 2, type: 'url', content: 'https://x.com/user/status/1234567890' } as ContentToken,
      { id: 3, type: 'text', content: ' after' } as ContentToken,
      { id: 4, type: 'url', content: 'https://example.com' } as ContentToken,
    ]);

    component.socialPreviews.set([
      {
        url: 'https://x.com/user/status/1234567890',
        loading: false,
        error: false,
      },
    ]);

    const previewToken = component.displayContentTokens().find(token => token.id === 2);

    expect(previewToken).toMatchObject({
      type: 'url',
      content: 'https://x.com/user/status/1234567890',
      previewLoading: false,
      previewError: false,
    });
  });

  it('should use preview title metadata for generic URLs when available', () => {
    mockSettingsService.settings.set({ socialSharingPreview: true });

    (component as unknown as {
      _hasBeenVisible: { set: (value: boolean) => void };
      _cachedTokens: { set: (value: ContentToken[]) => void };
    })._hasBeenVisible.set(true);

    (component as unknown as {
      _cachedTokens: { set: (value: ContentToken[]) => void };
    })._cachedTokens.set([
      { id: 1, type: 'text', content: 'Song link\n' } as ContentToken,
      { id: 2, type: 'url', content: 'https://lnbeats.com/album/123?utm_source=test' } as ContentToken,
      { id: 3, type: 'linebreak', content: '\n' } as ContentToken,
      { id: 4, type: 'text', content: 'More text' } as ContentToken,
    ]);

    component.socialPreviews.set([
      {
        url: 'https://lnbeats.com/album/123',
        title: 'LN Beats Album',
        siteName: 'LN Beats',
        loading: false,
        error: false,
      },
    ]);

    const previewToken = component.displayContentTokens().find(token => token.id === 2);

    expect(previewToken).toMatchObject({
      type: 'url',
      content: 'https://lnbeats.com/album/123?utm_source=test',
      previewTitle: 'LN Beats Album',
      previewSiteName: 'LN Beats',
      previewLoading: false,
      previewError: false,
    });
  });

  it('should hide a single previewed url when it is the last note content', () => {
    mockSettingsService.settings.set({ socialSharingPreview: true });

    (component as unknown as {
      _hasBeenVisible: { set: (value: boolean) => void };
      _cachedTokens: { set: (value: ContentToken[]) => void };
    })._hasBeenVisible.set(true);

    (component as unknown as {
      _cachedTokens: { set: (value: ContentToken[]) => void };
    })._cachedTokens.set([
      { id: 1, type: 'text', content: 'Check this out' } as ContentToken,
      { id: 2, type: 'linebreak', content: '\n' } as ContentToken,
      { id: 3, type: 'url', content: 'https://nostria.app/settings' } as ContentToken,
    ]);

    component.socialPreviews.set([
      {
        url: 'https://nostria.app/settings',
        title: 'Nostria Settings',
        loading: false,
        error: false,
      },
    ]);

    fixture.detectChanges();

    expect(component.displayContentTokens()).toEqual([
      { id: 1, type: 'text', content: 'Check this out' },
    ]);
  });

  it('should keep inline preview link when text follows the previewed url', () => {
    mockSettingsService.settings.set({ socialSharingPreview: true });

    (component as unknown as {
      _hasBeenVisible: { set: (value: boolean) => void };
      _cachedTokens: { set: (value: ContentToken[]) => void };
    })._hasBeenVisible.set(true);

    (component as unknown as {
      _cachedTokens: { set: (value: ContentToken[]) => void };
    })._cachedTokens.set([
      { id: 1, type: 'text', content: 'My website is ' } as ContentToken,
      { id: 2, type: 'url', content: 'https://nostria.app/settings' } as ContentToken,
      { id: 3, type: 'text', content: ', please check it out.' } as ContentToken,
    ]);

    component.socialPreviews.set([
      {
        url: 'https://nostria.app/settings',
        title: 'Nostria Settings',
        loading: false,
        error: false,
      },
    ]);

    const previewToken = component.displayContentTokens().find(token => token.id === 2);

    expect(previewToken).toMatchObject({
      type: 'url',
      content: 'https://nostria.app/settings',
      previewTitle: 'Nostria Settings',
      previewLoading: false,
      previewError: false,
    });
  });

  it('should preserve linebreaks after block media before following hashtags', () => {
    (component as unknown as {
      _hasBeenVisible: { set: (value: boolean) => void };
      _cachedTokens: { set: (value: ContentToken[]) => void };
    })._hasBeenVisible.set(true);

    (component as unknown as {
      _cachedTokens: { set: (value: ContentToken[]) => void };
    })._cachedTokens.set([
      { id: 1, type: 'text', content: 'How to get started, create your account and publish your first post.' } as ContentToken,
      { id: 2, type: 'linebreak', content: '\n' } as ContentToken,
      { id: 3, type: 'video', content: 'https://mibo.nostria.app/demo.mp4' } as ContentToken,
      { id: 4, type: 'linebreak', content: '\n' } as ContentToken,
      { id: 5, type: 'hashtag', content: 'nostria' } as ContentToken,
      { id: 6, type: 'text', content: ' ' } as ContentToken,
      { id: 7, type: 'hashtag', content: 'nostriasupport' } as ContentToken,
    ]);

    expect(component.displayContentTokens()).toEqual([
      { id: 1, type: 'text', content: 'How to get started, create your account and publish your first post.' },
      { id: 2, type: 'linebreak', content: '\n' },
      { id: 3, type: 'video', content: 'https://mibo.nostria.app/demo.mp4' },
      { id: 4, type: 'linebreak', content: '\n' },
      { id: 5, type: 'hashtag', content: 'nostria' },
      { id: 6, type: 'text', content: ' ' },
      { id: 7, type: 'hashtag', content: 'nostriasupport' },
    ]);
  });

  it('should keep inline X status URLs when social previews are disabled', () => {
    mockSettingsService.settings.set({ socialSharingPreview: false });

    (component as unknown as {
      _hasBeenVisible: { set: (value: boolean) => void };
      _cachedTokens: { set: (value: ContentToken[]) => void };
    })._hasBeenVisible.set(true);

    (component as unknown as {
      _cachedTokens: { set: (value: ContentToken[]) => void };
    })._cachedTokens.set([
      { id: 1, type: 'url', content: 'https://x.com/user/status/1234567890' } as ContentToken,
    ]);

    fixture.detectChanges();

    expect(component.displayContentTokens().map(token => token.content)).toEqual([
      'https://x.com/user/status/1234567890',
    ]);
  });
});
