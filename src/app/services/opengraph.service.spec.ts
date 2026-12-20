import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { OpenGraphService } from './opengraph.service';

describe('OpenGraphService', () => {
  const episode = 'https://fountain.fm/episode/TNiotHGDAyGDeYoOdkCZ';
  const fetchPreview = vi.fn<typeof fetch>();
  let service: OpenGraphService;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    service = TestBed.inject(OpenGraphService);
    vi.stubGlobal('fetch', fetchPreview.mockReset());
  });

  afterEach(() => vi.unstubAllGlobals());

  it('shares a request between simultaneous cards and upgrades HTTP episode artwork', async () => {
    fetchPreview.mockResolvedValueOnce(Response.json({
      image: 'http://www.thesurvivalpodcast.com/images/site/tsp-large.jpg',
    }));

    const results = await service.getMultipleOpenGraphData([episode, episode]);
    expect(results[0].image).toBe('https://www.thesurvivalpodcast.com/images/site/tsp-large.jpg');
    expect(results[1]).toEqual(results[0]);
    expect(await service.getOpenGraphData(episode)).toEqual(results[0]);
    expect(fetchPreview).toHaveBeenCalledTimes(1);
  });

  it('retries after a failed fetch and resolves relative artwork against the page', async () => {
    fetchPreview.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ image: 'cover.jpg' }));
    expect((await service.getOpenGraphData(episode)).error).toBe(true);
    expect((await service.getOpenGraphData(episode)).image).toBe('https://fountain.fm/episode/cover.jpg');
  });

  it.each(['javascript:alert(1)', 'https://a:b@example.com/image', 42])(
    'keeps the title when invalid image metadata is returned (%s)', async image => {
      fetchPreview.mockResolvedValueOnce(Response.json({ title: 'Episode', image }));
      const result = await service.getOpenGraphData(episode);
      expect(result.title).toBe('Episode');
      expect(result.image).toBeUndefined();
    },
  );
});
