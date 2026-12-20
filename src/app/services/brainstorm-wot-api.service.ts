import { inject, Service } from '@angular/core';
import { NostrService } from './nostr.service';

interface ApiEnvelope<T> {
  code?: number;
  message?: string | null;
  data: T;
}

interface ChallengeResponse {
  challenge: string;
}

interface AuthTokenResponse {
  token: string;
}

export type BrainstormConfigTag = [string, string, string];

export interface BrainstormSetup {
  configTags: BrainstormConfigTag[];
  publisherPubkey: string | null;
}

export interface BrainstormRequestInstance {
  private_id: number;
  status: string;
  ta_status: string | null;
  internal_publication_status: string | null;
  result: string | null;
  count_values: string | null;
  password: string;
  algorithm: string;
  parameters: string;
  how_many_others_with_priority: number;
  pubkey: string | null;
  created_at: string;
  updated_at: string;
}

interface ConfigTagObject {
  tag?: unknown;
}

type RawConfigTag = [unknown, unknown, unknown, ...unknown[]];

@Service()
export class BrainstormWotApiService {
  private readonly nostr = inject(NostrService);
  private readonly baseUrl = 'https://api.brainstorm.world';
  private session?: { pubkey: string; token: Promise<string> };

  async authenticate(pubkey: string): Promise<void> {
    await this.ensureAuthToken(pubkey);
  }

  getLatestGraperank(pubkey: string): Promise<BrainstormRequestInstance | null> {
    return this.requestGraperank(pubkey, 'graperankResult', 'GET');
  }

  startGraperank(pubkey: string): Promise<BrainstormRequestInstance | null> {
    return this.requestGraperank(pubkey, 'graperank', 'POST');
  }

  private async requestGraperank(
    pubkey: string,
    endpoint: string,
    method: 'GET' | 'POST',
  ): Promise<BrainstormRequestInstance | null> {
    const request = async () => {
      const token = this.ensureAuthToken(pubkey);
      const response = await fetch(`${this.baseUrl}/user/${endpoint}`, {
        method,
        headers: { Authorization: `Bearer ${await token}` },
      });
      if (response.status === 401 && this.session?.token === token) {
        this.session = undefined;
      }
      return response;
    };

    const response = await request();
    const result = await this.readJson<ApiEnvelope<BrainstormRequestInstance | null>>(
      response.status === 401 ? await request() : response,
    );
    return result.data;
  }

  async getSetup(customerPubkey: string): Promise<BrainstormSetup> {
    const payload = await this.fetchJson<unknown>(`${this.baseUrl}/setup/${customerPubkey}`);
    const configTags = this.normalizeConfigTags(payload);

    return {
      configTags,
      publisherPubkey: configTags[0]?.[1] ?? null,
    };
  }

  private ensureAuthToken(pubkey: string): Promise<string> {
    if (this.session?.pubkey === pubkey) {
      return this.session.token;
    }

    const token = this.login(pubkey).catch(error => {
      if (this.session?.token === token) {
        this.session = undefined;
      }
      throw error;
    });
    this.session = { pubkey, token };
    return token;
  }

  private async login(pubkey: string): Promise<string> {
    const challengeResponse = await this.fetchJson<ApiEnvelope<ChallengeResponse>>(
      `${this.baseUrl}/authChallenge/${pubkey}`,
    );

    const verificationUrl = `${this.baseUrl}/authChallenge/${pubkey}/verify`;
    const challenge = challengeResponse.data.challenge;
    if (typeof challenge !== 'string' || !challenge) {
      throw new Error('Missing Brainstorm login challenge');
    }
    // Brainstorm session login uses a NIP-42 kind, distinct from per-request NIP-98.
    const unsignedEvent = this.nostr.createEvent(22242, '', [
      ['t', 'brainstorm_login'],
      ['challenge', challenge],
    ]);
    if (unsignedEvent.pubkey !== pubkey) {
      throw new Error('Brainstorm account changed during login');
    }
    const signedEvent = await this.nostr.signEvent(unsignedEvent);

    const verificationResponse = await this.fetchJson<ApiEnvelope<AuthTokenResponse>>(
      verificationUrl,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          signed_event: signedEvent,
        }),
      },
    );

    const token = verificationResponse.data.token;
    if (typeof token !== 'string' || !token) {
      throw new Error('Missing Brainstorm session token');
    }
    return token;
  }

  private async fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    return this.readJson<T>(await fetch(url, init));
  }

  private async readJson<T>(response: Response): Promise<T> {
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Request failed (${response.status}): ${body || 'Unknown error'}`);
    }

    return await response.json() as T;
  }

  private normalizeConfigTags(payload: unknown): BrainstormConfigTag[] {
    if (!Array.isArray(payload)) {
      return [];
    }

    const directTags = payload
      .filter(item => this.isRawConfigTag(item))
      .map(item => [String(item[0]), String(item[1]), String(item[2])] as BrainstormConfigTag);

    if (directTags.length > 0) {
      return directTags;
    }

    const objectTags = payload
      .filter(item => this.isConfigTagObject(item))
      .map(item => item.tag)
      .filter(tag => this.isRawConfigTag(tag))
      .map(tag => [String(tag[0]), String(tag[1]), String(tag[2])] as BrainstormConfigTag);

    return objectTags;
  }

  private isConfigTagObject(value: unknown): value is ConfigTagObject {
    return typeof value === 'object' && value !== null && 'tag' in value;
  }

  private isRawConfigTag(value: unknown): value is RawConfigTag {
    return Array.isArray(value) && value.length >= 3;
  }
}
