import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { BrainstormWotApiService } from './brainstorm-wot-api.service';
import { NostrService } from './nostr.service';

describe('BrainstormWotApiService', () => {
  const baseUrl = 'https://api.brainstorm.world';
  const pubkey = 'a'.repeat(64);
  const fetchMock = vi.fn<typeof fetch>();
  const nostr = {
    createEvent: vi.fn<NostrService['createEvent']>(),
    signEvent: vi.fn<NostrService['signEvent']>(),
  } satisfies Pick<NostrService, 'createEvent' | 'signEvent'>;
  let service: BrainstormWotApiService;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    nostr.createEvent.mockImplementation((kind, content, tags) => ({
      pubkey, kind, content, tags, created_at: 123,
    }));
    nostr.signEvent.mockImplementation(async event => ({ ...event, pubkey, id: 'id', sig: 'sig' }));
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), { provide: NostrService, useValue: nostr }],
    });
    service = TestBed.inject(BrainstormWotApiService);
  });

  afterEach(() => vi.unstubAllGlobals());

  function mockLogin(token: string): void {
    fetchMock
      .mockResolvedValueOnce(Response.json({ data: { challenge: 'challenge-123' } }))
      .mockResolvedValueOnce(Response.json({ data: { token } }));
  }

  it('shares one challenge login and sends the signed session event and bearer token', async () => {
    mockLogin('token-abc');
    fetchMock.mockResolvedValueOnce(Response.json({ data: { private_id: 1 } }));
    await Promise.all([service.authenticate(pubkey), service.authenticate(pubkey)]);
    await expect(service.getLatestGraperank(pubkey)).resolves.toEqual({ private_id: 1 });

    expect(nostr.createEvent).toHaveBeenCalledWith(22242, '', [
      ['t', 'brainstorm_login'], ['challenge', 'challenge-123'],
    ]);
    expect(nostr.signEvent).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenNthCalledWith(2, `${baseUrl}/authChallenge/${pubkey}/verify`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ signed_event: await nostr.signEvent.mock.results[0].value }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(3, `${baseUrl}/user/graperankResult`, {
      method: 'GET', headers: { Authorization: 'Bearer token-abc' },
    });
  });

  it('retries an expired session only once and surfaces a second rejection', async () => {
    mockLogin('old');
    fetchMock.mockResolvedValueOnce(new Response('Expired', { status: 401 }));
    mockLogin('new');
    fetchMock.mockResolvedValueOnce(new Response('Denied', { status: 401 }));

    await expect(service.startGraperank(pubkey)).rejects.toThrow('401');
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(fetchMock).toHaveBeenLastCalledWith(`${baseUrl}/user/graperank`, {
      method: 'POST', headers: { Authorization: 'Bearer new' },
    });
  });

  it('does not sign for an account that changed while fetching a challenge', async () => {
    mockLogin('unused');
    await expect(service.authenticate('b'.repeat(64))).rejects.toThrow('account changed');
    expect(nostr.signEvent).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
