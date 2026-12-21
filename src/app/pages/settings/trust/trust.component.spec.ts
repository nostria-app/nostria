import { computed, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AccountStateService } from '../../../services/account-state.service';
import { BrainstormRequestInstance, BrainstormWotApiService } from '../../../services/brainstorm-wot-api.service';
import { PanelActionsService } from '../../../services/panel-actions.service';
import { RightPanelService } from '../../../services/right-panel.service';
import { BRAINSTORM_TRUST_RELAY, KNOWN_PROVIDERS, TrustProvider, TrustProviderService } from '../../../services/trust-provider.service';
import { TrustService } from '../../../services/trust.service';
import { TrustSettingsComponent } from './trust.component';

describe('TrustSettingsComponent', () => {
  describe('known providers fallback', () => {
    it('should not include nostr.band in fallback trust relays', () => {
      const urls = KNOWN_PROVIDERS.map(provider => provider.relayUrl);
      expect(urls).not.toContain('wss://nip85.nostr.band');
    });

    it('should include Brainstorm as a fallback relay', () => {
      const urls = KNOWN_PROVIDERS.map(provider => provider.relayUrl);
      expect(urls).toContain('wss://scores.brainstorm.world');
    });

    it('should have only one fallback relay', () => {
      expect(KNOWN_PROVIDERS.length).toBe(1);
    });
  });

  describe('Brainstorm activation', () => {
    const account = 'a'.repeat(64);
    const publisher = 'b'.repeat(64);
    const follows = ['c'.repeat(64), 'd'.repeat(64)];
    const success: BrainstormRequestInstance = {
      private_id: 1, status: 'success', pubkey: account, ta_status: null,
      internal_publication_status: null, result: null, count_values: null,
      password: '', algorithm: '', parameters: '', how_many_others_with_priority: 0,
      created_at: '', updated_at: '',
    };

    function setup() {
      const state = {
        pubkey: signal(account),
        followingList: signal(follows),
        followingListLoaded: signal(true),
      } satisfies Pick<AccountStateService, 'pubkey' | 'followingList' | 'followingListLoaded'>;
      const api = {
        authenticate: vi.fn<BrainstormWotApiService['authenticate']>().mockResolvedValue(undefined),
        getSetup: vi.fn<BrainstormWotApiService['getSetup']>().mockResolvedValue({
          publisherPubkey: publisher,
          configTags: [
            ['30382:rank', publisher, BRAINSTORM_TRUST_RELAY],
            ['30382:followers', publisher, BRAINSTORM_TRUST_RELAY],
          ],
        }),
        startGraperank: vi.fn<BrainstormWotApiService['startGraperank']>().mockResolvedValue(success),
        getLatestGraperank: vi.fn<BrainstormWotApiService['getLatestGraperank']>().mockResolvedValue(success),
      };
      const allProviders = signal<TrustProvider[]>([]);
      const providers = {
        loaded: signal(true),
        hasEvent: signal(false),
        allProviders,
        hasBrainstormRank: computed(() => allProviders().length > 0),
        isKnownProviderConfigured: () => allProviders().length > 0,
        setBrainstormProviders: allProviders.set,
        publishProviders: vi.fn<TrustProviderService['publishProviders']>().mockResolvedValue({ success: true }),
      } satisfies Partial<TrustProviderService>;
      const trust = {
        isEnabled: signal(true),
        preloadTrustRanks: vi.fn<TrustService['preloadTrustRanks']>().mockResolvedValue(undefined),
      } satisfies Partial<TrustService>;
      TestBed.configureTestingModule({
        imports: [TrustSettingsComponent],
        providers: [
          provideZonelessChangeDetection(),
          { provide: AccountStateService, useValue: state },
          { provide: BrainstormWotApiService, useValue: api },
          { provide: TrustProviderService, useValue: providers },
          { provide: TrustService, useValue: trust },
          { provide: PanelActionsService, useValue: {} },
          { provide: RightPanelService, useValue: { hasContent: () => true } },
        ],
      });
      const fixture = TestBed.createComponent(TrustSettingsComponent);
      fixture.detectChanges();
      return { fixture, component: fixture.componentInstance, state, api, providers, trust };
    }

    afterEach(() => vi.useRealTimers());

    it('force-refreshes every follow once on success, including reactivation via the latest result', async () => {
      const { component, api, trust } = setup();
      api.startGraperank.mockRejectedValueOnce(new Error('Already active'));
      await component.retryBrainstormActivation();
      TestBed.tick();
      expect(trust.preloadTrustRanks).toHaveBeenCalledWith(follows, expect.objectContaining({ forceRefresh: true }));

      await component.checkBrainstormStatus();
      TestBed.tick();
      expect(trust.preloadTrustRanks).toHaveBeenCalledTimes(1);
    });

    it('waits for calculation success and the follow list even after leaving Settings', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const { fixture, component, api, state, trust } = setup();
      api.startGraperank.mockResolvedValueOnce({ ...success, status: 'queued' });
      state.followingListLoaded.set(false);
      await component.activateProvider(KNOWN_PROVIDERS[0]);
      TestBed.tick();
      expect(api.getLatestGraperank).not.toHaveBeenCalled();
      fixture.destroy();
      TestBed.tick();
      await vi.advanceTimersByTimeAsync(15_000);
      TestBed.tick();
      expect(api.getLatestGraperank).toHaveBeenCalledWith(account);
      expect(trust.preloadTrustRanks).not.toHaveBeenCalled();

      state.followingListLoaded.set(true);
      TestBed.tick();
      expect(trust.preloadTrustRanks).toHaveBeenCalledWith(follows, expect.objectContaining({ forceRefresh: true }));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.getLatestGraperank).toHaveBeenCalledTimes(1);
    });

    it('does not refresh an unsuccessful calculation or a later unrelated status check', async () => {
      const { component, api, trust } = setup();
      api.startGraperank.mockResolvedValueOnce({ ...success, status: 'failed' });
      await component.activateProvider(KNOWN_PROVIDERS[0]);
      TestBed.tick();
      await component.checkBrainstormStatus();
      TestBed.tick();
      expect(trust.preloadTrustRanks).not.toHaveBeenCalled();
    });

    it('keeps the publish error visible and skips calculation when activation fails', async () => {
      const { component, providers, api, trust } = setup();
      providers.publishProviders.mockResolvedValueOnce({ success: false, error: 'Publish failed' });
      await component.activateProvider(KNOWN_PROVIDERS[0]);
      TestBed.tick();
      expect(component.brainstormError()).toBe('Publish failed');
      expect(api.startGraperank).not.toHaveBeenCalled();
      expect(trust.preloadTrustRanks).not.toHaveBeenCalled();
    });

    it('reports progress and stops subsequent batches after an account switch', async () => {
      const { component, trust, state } = setup();
      trust.preloadTrustRanks.mockImplementationOnce(async (_, options) => {
        options?.onProgress?.(1, 2);
      });
      await component.activateProvider(KNOWN_PROVIDERS[0]);
      TestBed.tick();
      expect(component.refreshStatus()).toBe('refreshing');
      expect(component.refreshProgress()).toBe(50);
      const options = trust.preloadTrustRanks.mock.calls[0][1];
      expect(options?.shouldAbort?.()).toBe(false);
      state.pubkey.set('e'.repeat(64));
      expect(options?.shouldAbort?.()).toBe(true);
      expect(component.refreshStatus()).toBe('idle');
    });

    it('discards a pending refresh when switching accounts', async () => {
      const { component, state, trust } = setup();
      state.followingListLoaded.set(false);
      await component.activateProvider(KNOWN_PROVIDERS[0]);
      TestBed.tick();
      state.pubkey.set('e'.repeat(64));
      state.followingListLoaded.set(true);
      TestBed.tick();
      expect(trust.preloadTrustRanks).not.toHaveBeenCalled();
    });
  });
});
