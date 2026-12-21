import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DomSanitizer } from '@angular/platform-browser';
import { IntersectionObserverService } from '../../services/intersection-observer.service';
import { LazyIframeComponent } from './lazy-iframe.component';

describe('LazyIframeComponent', () => {
  it('allows sandboxed music players only, even for a trusted Angular resource', () => {
    const intersection = {
      observe: vi.fn<IntersectionObserverService['observe']>(),
      unobserve: vi.fn<IntersectionObserverService['unobserve']>(),
    };
    TestBed.configureTestingModule({
      imports: [LazyIframeComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: IntersectionObserverService, useValue: intersection },
      ],
    });
    const fixture = TestBed.createComponent(LazyIframeComponent);
    fixture.componentRef.setInput('src', 'https://open.spotify.com/embed/track/abc123');
    fixture.detectChanges();
    const [target, observe] = intersection.observe.mock.calls[0];
    const rect = target.getBoundingClientRect();
    observe(true, {
      target, isIntersecting: true, time: 0, intersectionRatio: 1,
      boundingClientRect: rect, intersectionRect: rect, rootBounds: null,
    });
    fixture.detectChanges();
    const frame = fixture.nativeElement.querySelector('iframe');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-presentation');

    const other = TestBed.inject(DomSanitizer).bypassSecurityTrustResourceUrl('https://example.org/');
    fixture.componentRef.setInput('src', other);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('iframe')).toBeNull();
  });
});
