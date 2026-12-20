import { inject, Service } from '@angular/core';
import { type NostrRecord } from '../interfaces';
import { DataService } from './data.service';
import { DatabaseService } from './database.service';
import { RelayPoolService } from './relays/relay-pool';
import { UserRelayService } from './relays/user-relay';

export interface ReferencedEventLookupOptions {
  relayHints?: string[];
  authorPubkey?: string;
  forceRefresh?: boolean;
  // Thread views offer deeper discovery manually after the primary relays miss.
  primaryOnly?: boolean;
}

@Service()
export class ReferencedEventService {
  private readonly data = inject(DataService);
  private readonly database = inject(DatabaseService);
  private readonly relayPool = inject(RelayPoolService);
  private readonly userRelayService = inject(UserRelayService);

  private readonly PRIMARY_LOOKUP_TIMEOUT_MS = 3500;
  private readonly SECONDARY_LOOKUP_TIMEOUT_MS = 5000;

  async getReferencedEvent(
    eventId: string,
    options: ReferencedEventLookupOptions = {},
  ): Promise<NostrRecord | null> {
    const cachedEvent = await this.getCachedEvent(eventId);
    if (cachedEvent) {
      return cachedEvent;
    }

    const primary = await this.lookup(eventId, options, false);
    const result = primary || (options.primaryOnly ? null : await this.lookup(eventId, options, true));

    if (result) {
      // Render as soon as a relay answers, even if IndexedDB is busy or unavailable.
      void this.data.saveEventWithRelayHints(result.event).catch(() => {});
    }
    return result;
  }

  private async lookup(
    eventId: string,
    options: ReferencedEventLookupOptions,
    retry: boolean,
  ): Promise<NostrRecord | null> {
    const { relayHints, authorPubkey, forceRefresh, primaryOnly } = options;
    const timeoutMs = retry || primaryOnly
      ? this.SECONDARY_LOOKUP_TIMEOUT_MS
      : this.PRIMARY_LOOKUP_TIMEOUT_MS;
    const lookups = [
      this.data.getEventById(eventId, { cache: !forceRefresh }, retry),
    ];
    if (relayHints?.length) {
      lookups.push(this.relayPool.getEventById(relayHints, eventId, timeoutMs)
        .then(event => event ? this.data.toRecord(event) : null));
    }
    if (authorPubkey) {
      lookups.push(this.userRelayService.getEventById(authorPubkey, eventId, {
        bypassCache: retry || !!forceRefresh,
      }).then(event => event ? this.data.toRecord(event) : null));
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<NostrRecord | null>(resolve => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        let pending = lookups.length;
        for (const lookup of lookups) {
          lookup.catch(() => null).then(record => {
            if (record?.event.id === eventId) resolve(record);
            if (--pending === 0) resolve(null);
          });
        }
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async getCachedEvent(eventId: string): Promise<NostrRecord | null> {
    try {
      const cachedEvent = await this.database.getEventById(eventId);
      return cachedEvent ? this.data.toRecord(cachedEvent) : null;
    } catch {
      return null;
    }
  }
}
