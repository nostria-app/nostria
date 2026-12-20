import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AccountStateService } from './account-state.service';
import { DatabaseService } from './database.service';
import { EncryptionService } from './encryption.service';
import { LoggerService } from './logger.service';
import { NostrService } from './nostr.service';
import { BRAINSTORM_TRUST_RELAY, KNOWN_PROVIDERS, TrustProviderService } from './trust-provider.service';

describe('TrustProviderService', () => {
  it('migrates private Brainstorm tags without exposing them or dropping other providers', () => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: LoggerService, useValue: { info: vi.fn() } },
        { provide: AccountStateService, useValue: { pubkey: signal('') } },
        { provide: DatabaseService, useValue: {} },
        { provide: EncryptionService, useValue: {} },
        { provide: NostrService, useValue: {} },
      ],
    });
    const service = TestBed.inject(TrustProviderService);
    const other = { kindTag: '30382:rank', pubkey: 'a'.repeat(64), relayUrl: 'wss://other.test' };
    service.addProvider(other, false);
    const pubkey = 'b'.repeat(64);
    const [legacy, current] = service.parseProviderTags([
      ['30382:rank', pubkey, 'wss://nip85.nosfabrica.com/'],
      ['30382:rank', pubkey, 'wss://scores.brainstorm.world/'],
    ]);
    service.addProvider(legacy, true);
    service.setBrainstormProviders([current]);

    expect(current.relayUrl).toBe(BRAINSTORM_TRUST_RELAY);
    expect(service.hasBrainstormRank()).toBe(true);
    expect(service.publicProviders()).toEqual([other]);
    expect(service.privateProviders()).toEqual([current]);
  });

  describe('KNOWN_PROVIDERS', () => {
    it('should not include nostr.band relay', () => {
      const relayUrls = KNOWN_PROVIDERS.map(p => p.relayUrl);
      expect(relayUrls).not.toContain('wss://nip85.nostr.band');
    });

    it('should not include Nostr Band as a provider name', () => {
      const names = KNOWN_PROVIDERS.map(p => p.name);
      expect(names).not.toContain('Nostr Band');
    });

    it('should include Brainstorm as a known provider', () => {
      const names = KNOWN_PROVIDERS.map(p => p.name);
      expect(names).toContain('Brainstorm');
    });

    it('should have valid metadata for all providers', () => {
      for (const provider of KNOWN_PROVIDERS) {
        expect(provider.name).toBeTruthy();
        expect(provider.description).toBeTruthy();
        expect(provider.relayUrl).toMatch(/^wss:\/\//);
        expect(provider.supportedMetrics.length).toBeGreaterThan(0);
      }
    });

    it('should use the scores relay for Brainstorm', () => {
      const brainstorm = KNOWN_PROVIDERS.find(p => p.name === 'Brainstorm');
      expect(brainstorm?.relayUrl).toBe('wss://scores.brainstorm.world');
    });
  });
});
