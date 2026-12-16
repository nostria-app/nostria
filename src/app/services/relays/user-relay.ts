import { inject, Injector, Service } from '@angular/core';
import { Event, Filter, kinds } from 'nostr-tools';
import { DEFAULT_ACCOUNT_RELAY } from './default-account-relays';
import { DiscoveryRelayService } from './discovery-relay';
import { LoggerService } from '../logger.service';
import { RelaysService } from './relays';
import { RelayPoolService } from './relay-pool';
import { UserRelaysService } from './user-relays';
import { AccountRelayService } from './account-relay';
import { UtilitiesService } from '../utilities.service';

interface LookupOptions {
  bypassCache?: boolean;
  refreshRelays?: boolean;
  useFullRelaySet?: boolean;
}

@Service()
export class UserRelayService {
  private discoveryRelay = inject(DiscoveryRelayService);
  private pool = inject(RelayPoolService);
  private logger = inject(LoggerService);
  private relaysService = inject(RelaysService);
  private userRelaysService = inject(UserRelaysService);
  private accountRelay = inject(AccountRelayService);
  private utilities = inject(UtilitiesService);
  private injector = inject(Injector);

  private useOptimizedRelays = true;
  private readonly LOOKUP_CACHE_TTL_MS = 15_000;
  private readonly PREFERRED_RELAYS_LIMIT = 3;
  private readonly PREFERRED_RELAY_FALLBACK_QUEUE_THRESHOLD = 100;
  private readonly eventByIdCache = new Map<string, { value: Event | null; expiresAt: number }>();
  private readonly taggedEventCache = new Map<string, { value: Event | null; expiresAt: number }>();
  private readonly inflightEventByIdRequests = new Map<string, Promise<Event | null>>();
  private readonly inflightTaggedEventRequests = new Map<string, Promise<Event | null>>();

  private getCachedLookupResult(
    cache: Map<string, { value: Event | null; expiresAt: number }>,
    cacheKey: string,
  ): Event | null | undefined {
    const cached = cache.get(cacheKey);
    if (!cached) {
      return undefined;
    }

    if (Date.now() > cached.expiresAt) {
      cache.delete(cacheKey);
      return undefined;
    }

    return cached.value;
  }

  private setCachedLookupResult(
    cache: Map<string, { value: Event | null; expiresAt: number }>,
    cacheKey: string,
    value: Event | null,
  ): Event | null {
    cache.set(cacheKey, {
      value,
      expiresAt: Date.now() + this.LOOKUP_CACHE_TTL_MS,
    });

    return value;
  }

  private async getOrCreateLookup<T extends Event | null>(
    cache: Map<string, { value: T; expiresAt: number }>,
    inflightRequests: Map<string, Promise<T>>,
    cacheKey: string,
    operation: () => Promise<T>,
    options: LookupOptions = {},
  ): Promise<T> {
    if (!options.bypassCache) {
      const cached = this.getCachedLookupResult(cache as Map<string, { value: Event | null; expiresAt: number }>, cacheKey);
      if (cached !== undefined) {
        return cached as T;
      }

      const existingRequest = inflightRequests.get(cacheKey);
      if (existingRequest) {
        return existingRequest;
      }
    }

    const requestPromise = operation()
      .then(result => this.setCachedLookupResult(cache as Map<string, { value: Event | null; expiresAt: number }>, cacheKey, result as Event | null) as T)
      .finally(() => {
        if (inflightRequests.get(cacheKey) === requestPromise) {
          inflightRequests.delete(cacheKey);
        }
      });

    inflightRequests.set(cacheKey, requestPromise);
    return requestPromise;
  }

  private createEventByIdCacheKey(pubkey: string, id: string): string {
    return `event:${pubkey}:${id}`;
  }

  private createTaggedEventCacheKey(pubkeys: string[], kind: number, tag: { key: string; value: string }): string {
    const normalizedPubkeys = [...pubkeys].sort();
    return `tagged:${normalizedPubkeys.join(',')}:${kind}:${tag.key}:${tag.value}`;
  }

  /**
   * Ensure relay URLs are discovered and cached for a pubkey
   * Delegates to UserRelaysService for efficient caching
   */
  async ensureRelaysForPubkey(pubkey: string): Promise<void> {
    await this.userRelaysService.ensureRelaysForPubkey(pubkey);
  }

  async refreshRelaysForPubkey(pubkey: string): Promise<void> {
    await this.userRelaysService.refreshUserRelays(pubkey);
  }

  /**
   * Ensure DM relays (kind 10050) are loaded and cached for a pubkey.
   * Call this when opening a chat - loads from database instantly,
   * then refreshes from network in the background.
   */
  async ensureDmRelaysForPubkey(pubkey: string): Promise<void> {
    await this.userRelaysService.ensureDmRelaysForPubkey(pubkey);
  }

  /**
   * Get relay URLs for a specific pubkey
   * Uses UserRelaysService cache for high performance
   */
  getRelaysForPubkey(pubkey: string): string[] {
    return this.userRelaysService.getRelaysForPubkey(pubkey);
  }

  /**
   * Current account relays used only when outbox discovery finds nothing.
   * Does not rewrite the target user's declared relay list.
   */
  private getAccountRelayFallbackUrls(): string[] {
    try {
      if (!this.accountRelay.isInitialized()) {
        return [];
      }
      return this.accountRelay.getRelayUrls().filter(url => !!url);
    } catch (error) {
      this.logger.debug('[UserRelayService] Account relay fallback unavailable', error);
      return [];
    }
  }

  /**
   * If outbox/discovery produced no relays, fall back to the logged-in account's
   * relays so poorly-configured profiles still load (timeline, following, etc.).
   */
  private withAccountRelayFallback(relayUrls: string[], context: string): string[] {
    if (relayUrls.length > 0) {
      return relayUrls;
    }

    const accountUrls = this.getAccountRelayFallbackUrls();
    if (accountUrls.length === 0) {
      return [];
    }

    this.logger.info(
      `[UserRelayService] No outbox relays for ${context}; falling back to ${accountUrls.length} account relay(s)`
    );
    return accountUrls;
  }

  private async getRelayUrlsForPubkeys(pubkeys: string[], options: LookupOptions = {}): Promise<string[]> {
    const allRelayUrls = new Set<string>();

    for (const pk of pubkeys) {
      if (options.refreshRelays) {
        await this.userRelaysService.refreshUserRelays(pk);
      } else {
        await this.ensureRelaysForPubkey(pk);
      }

      const relayUrls = this.getRelaysForPubkey(pk);
      relayUrls.forEach(url => allRelayUrls.add(url));
    }

    const context = pubkeys.map(pk => pk.slice(0, 8)).join(',') || 'unknown';
    const resolvedRelayUrls = this.withAccountRelayFallback(Array.from(allRelayUrls), context);

    return options.useFullRelaySet
      ? resolvedRelayUrls
      : this.getEffectiveRelayUrls(resolvedRelayUrls);
  }

  async getUserDmRelaysForPublishing(pubkey: string): Promise<string[]> {
    return this.userRelaysService.getUserDmRelaysForPublishing(pubkey);
  }

  /**
   * Check if relay discovery is currently in progress for a pubkey
   * @param pubkey - The user's public key
   * @returns boolean - Whether relay discovery is loading
   */
  isLoadingRelaysForPubkey(pubkey: string): boolean {
    return this.userRelaysService.isLoadingRelaysForPubkey(pubkey);
  }

  /**
   * Get effective relay URLs with optimization if enabled
   */
  private getEffectiveRelayUrls(relayUrls: string[]): string[] {
    if (this.useOptimizedRelays) {
      return this.relaysService.getOptimalRelays(relayUrls);
    }
    return relayUrls;
  }

  /**
   * Get a single event by ID using discovery relays (no specific pubkey)
   * @deprecated Use getEventById(pubkey, id) when possible
   */
  async getEventByIdGlobal(id: string): Promise<Event | null> {
    const relayUrls = this.getEffectiveRelayUrls(this.discoveryRelay.getRelayUrls());

    if (relayUrls.length === 0) {
      this.logger.warn(`[UserRelayService] No default relays available for getEventByIdGlobal`);
      return null;
    }

    return this.pool.get(relayUrls, { ids: [id] });
  }

  async getEventById(pubkey: string, id: string, options: LookupOptions = {}): Promise<Event | null> {
    const cacheKey = this.createEventByIdCacheKey(pubkey, id);
    const lookupOptions = options.useFullRelaySet || options.refreshRelays
      ? { ...options, bypassCache: true }
      : options;

    return this.getOrCreateLookup(this.eventByIdCache, this.inflightEventByIdRequests, cacheKey, async () => {
      const relayUrls = await this.getRelayUrlsForPubkeys([pubkey], lookupOptions);

      if (relayUrls.length === 0) {
        this.logger.warn(`[UserRelayService] No relays available for pubkey: ${pubkey.slice(0, 16)}...`);
        return null;
      }

      return this.pool.get(relayUrls, { ids: [id] });
    }, lookupOptions);
  }

  /**
   * Get a single event by pubkey and kind
   */
  async getEventByPubkeyAndKind(pubkey: string | string[], kind: number, options: LookupOptions = {}): Promise<Event | null> {
    // For multiple pubkeys, we need to get relays for each one
    const pubkeys = Array.isArray(pubkey) ? pubkey : [pubkey];
    const relayUrls = await this.getRelayUrlsForPubkeys(pubkeys, options);

    if (relayUrls.length === 0) {
      this.logger.warn(`[UserRelayService] No relays available for pubkeys: ${pubkeys.map(pk => pk.slice(0, 16)).join(', ')}...`);
      return null;
    }

    const authors = Array.isArray(pubkey) ? pubkey : [pubkey];
    return this.pool.get(relayUrls, { authors, kinds: [kind] });
  }

  /**
   * Get multiple events by pubkey and kind
   */
  async getEventsByPubkeyAndKind(pubkey: string | string[], kind: number, options: LookupOptions = {}): Promise<Event[]> {
    // For multiple pubkeys, we need to get relays for each one
    const pubkeys = Array.isArray(pubkey) ? pubkey : [pubkey];
    // Filter out any undefined or invalid values
    const validPubkeys = pubkeys.filter(pk => pk && typeof pk === 'string');
    if (validPubkeys.length === 0) {
      this.logger.warn('[UserRelayService] getEventsByPubkeyAndKind called with no valid pubkeys');
      return [];
    }

    const relayUrls = await this.getRelayUrlsForPubkeys(validPubkeys, options);

    if (relayUrls.length === 0) {
      this.logger.warn(`[UserRelayService] No relays available for pubkeys: ${validPubkeys.map(pk => pk.slice(0, 16)).join(', ')}...`);
      return [];
    }

    return this.getEventsWithSubscription(relayUrls, { authors: validPubkeys, kinds: [kind], limit: 500 });
  }

  /**
   * Get events by pubkey and kind with pagination support (until parameter for infinite scroll)
   */
  async getEventsByPubkeyAndKindPaginated(
    pubkey: string | string[],
    kind: number,
    until?: number,
    limit = 20
  ): Promise<Event[]> {
    const pubkeys = Array.isArray(pubkey) ? pubkey : [pubkey];
    // Filter out any undefined or invalid values
    const validPubkeys = pubkeys.filter(pk => pk && typeof pk === 'string');

    if (validPubkeys.length === 0) {
      this.logger.warn('[UserRelayService] getEventsByPubkeyAndKindPaginated called with no valid pubkeys');
      return [];
    }

    // Reuse central resolution (outbox + account-relay fallback)
    const relayUrls = await this.getRelayUrlsForPubkeys(validPubkeys);

    if (relayUrls.length === 0) {
      this.logger.warn(`[UserRelayService] No relays available for pubkeys: ${validPubkeys.map(pk => pk.slice(0, 16)).join(', ')}...`);
      return [];
    }

    const filter = { authors: validPubkeys, kinds: [kind], limit };

    // Add until parameter if provided for pagination
    if (until !== undefined) {
      (filter as { until?: number }).until = until;
      // Debug: Log pagination request
      const untilDate = new Date(until * 1000).toISOString();
      this.logger.debug(`[Pagination] Fetching kind ${kind} for ${validPubkeys.length} users until ${untilDate} (timestamp: ${until})`);
    } else {
      this.logger.debug(`[Pagination] Fetching recent kind ${kind} events (no until parameter)`);
    }

    const events = await this.getEventsWithSubscription(relayUrls, filter);

    if (events.length > 0) {
      const oldestEvent = events.reduce((oldest, e) =>
        (e.created_at || 0) < (oldest.created_at || 0) ? e : oldest
      );
      const oldestDate = new Date((oldestEvent.created_at || 0) * 1000).toISOString();
      this.logger.debug(`[Pagination] Received ${events.length} events, oldest: ${oldestDate}`);
    } else {
      this.logger.debug(`[Pagination] No events received from relays`);
    }

    return events;
  }

  /**
   * Get events by kind and event tag (using broader relay set for better discovery)
   * @param pubkey The pubkey(s) whose relays to query
   * @param kind The event kind to search for
   * @param eventTag The event tag(s) to filter by
   * @param includeAccountRelays If true, also include the current logged-in account's relays for better event discovery
   */
  async getEventsByKindAndEventTag(
    pubkey: string | string[],
    kind: number,
    eventTag: string | string[],
    includeAccountRelays = false
  ): Promise<Event[]> {
    // For multiple pubkeys, we need to get relays for each one
    const pubkeys = Array.isArray(pubkey) ? pubkey : [pubkey];
    const allRelayUrls = new Set<string>();

    for (const pk of pubkeys) {
      await this.ensureRelaysForPubkey(pk);
      const relayUrls = this.getRelaysForPubkey(pk);
      relayUrls.forEach(url => allRelayUrls.add(url));
    }

    // Include account relays for better discovery of interactions (replies, reactions, etc.)
    // Always apply account-relay fallback when outbox is empty; optionally always merge.
    if (includeAccountRelays || allRelayUrls.size === 0) {
      const accountRelayUrls = this.getAccountRelayFallbackUrls();
      accountRelayUrls.forEach(url => allRelayUrls.add(url));
      if (includeAccountRelays) {
        this.logger.debug(`[UserRelayService] Including ${accountRelayUrls.length} account relays for broader discovery`);
      } else if (accountRelayUrls.length > 0) {
        this.logger.info(
          `[UserRelayService] No outbox relays for kind/tag query; falling back to ${accountRelayUrls.length} account relay(s)`
        );
      }
    }

    const relayUrls = this.getEffectiveRelayUrls(Array.from(allRelayUrls));

    if (relayUrls.length === 0) {
      this.logger.warn(`[UserRelayService] No relays available for pubkeys: ${pubkeys.map(pk => pk.slice(0, 16)).join(', ')}...`);
      return [];
    }

    const events = Array.isArray(eventTag) ? eventTag : [eventTag];

    this.logger.debug(`[UserRelayService] Searching for kind ${kind} events across ${relayUrls.length} relays`);

    return this.getEventsWithSubscription(relayUrls, { '#e': events, kinds: [kind] });
  }

  /**
   * Get events by multiple kinds and event tag (optimized for fetching reactions, reposts, reports in one query)
   * @param pubkey The pubkey(s) whose relays to query
   * @param kinds The event kinds to search for
   * @param eventTag The event tag(s) to filter by
   * @param includeAccountRelays If true, also include the current logged-in account's relays for better event discovery
   * @param limit Optional limit on the number of events to fetch from each relay
   */
  async getEventsByKindsAndEventTag(
    pubkey: string | string[],
    kinds: number[],
    eventTag: string | string[],
    includeAccountRelays = false,
    limit?: number
  ): Promise<Event[]> {
    // For multiple pubkeys, we need to get relays for each one
    const pubkeys = Array.isArray(pubkey) ? pubkey : [pubkey];
    // Filter out any undefined or invalid values
    const validPubkeys = pubkeys.filter(pk => pk && typeof pk === 'string');

    if (validPubkeys.length === 0) {
      this.logger.warn('[UserRelayService] getEventsByKindsAndEventTag called with no valid pubkeys');
      return [];
    }

    const allRelayUrls = new Set<string>();

    for (const pk of validPubkeys) {
      await this.ensureRelaysForPubkey(pk);
      const relayUrls = this.getRelaysForPubkey(pk);
      relayUrls.forEach(url => allRelayUrls.add(url));
    }

    // Include account relays for better discovery of interactions (replies, reactions, etc.)
    // Always apply account-relay fallback when outbox is empty; optionally always merge.
    if (includeAccountRelays || allRelayUrls.size === 0) {
      const accountRelayUrls = this.getAccountRelayFallbackUrls();
      accountRelayUrls.forEach(url => allRelayUrls.add(url));
      if (includeAccountRelays) {
        this.logger.debug(`[UserRelayService] Including ${accountRelayUrls.length} account relays for broader discovery`);
      } else if (accountRelayUrls.length > 0) {
        this.logger.info(
          `[UserRelayService] No outbox relays for multi-kind/tag query; falling back to ${accountRelayUrls.length} account relay(s)`
        );
      }
    }

    const relayUrls = this.getEffectiveRelayUrls(Array.from(allRelayUrls));

    if (relayUrls.length === 0) {
      this.logger.warn(`[UserRelayService] No relays available for pubkeys: ${validPubkeys.map(pk => pk.slice(0, 16)).join(', ')}...`);
      return [];
    }

    const events = Array.isArray(eventTag) ? eventTag : [eventTag];

    this.logger.debug(`[UserRelayService] Searching for kinds ${kinds.join(', ')} events across ${relayUrls.length} relays`);

    const filter: { '#e': string[]; kinds: number[]; limit?: number } = { '#e': events, kinds };
    if (limit !== undefined) {
      filter.limit = limit;
    }
    return this.getEventsWithSubscription(relayUrls, filter);
  }

  /**
   * Relays used for interaction discovery (reactions, replies, zaps).
   * Matches getEventsByKindsAndEventTag: author outbox + optional account relays.
   */
  async getInteractionRelayUrls(
    pubkey: string | string[],
    includeAccountRelays = true,
    options: { optimize?: boolean } = {},
  ): Promise<string[]> {
    const pubkeys = (Array.isArray(pubkey) ? pubkey : [pubkey])
      .filter((pk): pk is string => !!pk && typeof pk === 'string');

    if (pubkeys.length === 0) {
      return [];
    }

    const allRelayUrls = new Set<string>();
    for (const pk of pubkeys) {
      await this.ensureRelaysForPubkey(pk);
      this.getRelaysForPubkey(pk).forEach(url => allRelayUrls.add(url));
    }

    if (includeAccountRelays || allRelayUrls.size === 0) {
      this.getAccountRelayFallbackUrls().forEach(url => allRelayUrls.add(url));
    }

    const resolved = Array.from(allRelayUrls);
    return options.optimize === false ? resolved : this.getEffectiveRelayUrls(resolved);
  }

  async getAddressableComments(
    event: Event,
    page: { kinds: number[]; limit: number; until?: number },
  ): Promise<Event[]> {
    // NIP-22 comments reference the stable address across revisions of the root event.
    const identifier = event.tags.find(tag => tag[0] === 'd')?.[1] ?? '';
    const address = `${event.kind}:${event.pubkey}:${identifier}`;
    const relays = await this.getInteractionRelayUrls(event.pubkey);
    // An article author's outbox may have their reply but not the original comment.
    if (event.kind === kinds.LongFormArticle && !relays.includes(DEFAULT_ACCOUNT_RELAY)) {
      relays.push(DEFAULT_ACCOUNT_RELAY);
    }

    const comments = await this.getEventsWithSubscription(relays, { ...page, '#A': [address] });
    return [...new Map(comments.map(comment => [comment.id, comment])).values()];
  }

  /**
   * Relays to ask for NIP-45 COUNT. Uses the full author+account set (not the
   * 4-relay optimal slice), then fills in other known COUNT-capable relays so
   * feed counters are not stuck at 0 just because the author's outbox is old
   * strfry / primal.
   */
  async getCountRelayUrls(pubkey: string | string[]): Promise<string[]> {
    const authorAndAccount = await this.getInteractionRelayUrls(pubkey, true, { optimize: false });
    const capableFromAuthor = this.relaysService.getKnownCountCapableRelays(authorAndAccount);

    const extras = this.relaysService.getKnownCountCapableRelays([
      ...this.relaysService.getCachedCountCapableRelays(),
      ...this.relaysService.getConnectedRelays(),
      ...this.getAccountRelayFallbackUrls(),
    ]);

    return this.utilities.getUniqueNormalizedRelayUrls([
      ...capableFromAuthor,
      ...extras,
    ]).slice(0, 8);
  }

  /**
   * Get events by kind and quote tag (#q filter)
   * Used to find quote reposts (NIP-18) that reference a specific event
   * @param pubkey The pubkey(s) whose relays to query
   * @param kinds The event kinds to search for (typically kind 1 for quote posts)
   * @param quoteEventId The event ID(s) being quoted
   * @param includeAccountRelays If true, also include the current logged-in account's relays for better event discovery
   */
  async getEventsByKindAndQuoteTag(
    pubkey: string | string[],
    kinds: number[],
    quoteEventId: string | string[],
    includeAccountRelays = false,
    limit?: number
  ): Promise<Event[]> {
    const pubkeys = Array.isArray(pubkey) ? pubkey : [pubkey];
    const validPubkeys = pubkeys.filter(pk => pk && typeof pk === 'string');

    if (validPubkeys.length === 0) {
      this.logger.warn('[UserRelayService] getEventsByKindAndQuoteTag called with no valid pubkeys');
      return [];
    }

    const allRelayUrls = new Set<string>();

    for (const pk of validPubkeys) {
      await this.ensureRelaysForPubkey(pk);
      const relayUrls = this.getRelaysForPubkey(pk);
      relayUrls.forEach(url => allRelayUrls.add(url));
    }

    if (includeAccountRelays || allRelayUrls.size === 0) {
      const accountRelayUrls = this.getAccountRelayFallbackUrls();
      accountRelayUrls.forEach(url => allRelayUrls.add(url));
      if (includeAccountRelays) {
        this.logger.debug(`[UserRelayService] Including ${accountRelayUrls.length} account relays for quote discovery`);
      } else if (accountRelayUrls.length > 0) {
        this.logger.info(
          `[UserRelayService] No outbox relays for quote query; falling back to ${accountRelayUrls.length} account relay(s)`
        );
      }
    }

    const relayUrls = this.getEffectiveRelayUrls(Array.from(allRelayUrls));

    if (relayUrls.length === 0) {
      this.logger.warn(`[UserRelayService] No relays available for quote query`);
      return [];
    }

    const quoteIds = Array.isArray(quoteEventId) ? quoteEventId : [quoteEventId];

    this.logger.debug(`[UserRelayService] Searching for quotes (kinds ${kinds.join(', ')}) with #q tag across ${relayUrls.length} relays`);

    const filter: { '#q': string[]; kinds: number[]; limit?: number } = { '#q': quoteIds, kinds };
    if (limit !== undefined) {
      filter.limit = limit;
    }
    return this.getEventsWithSubscription(relayUrls, filter);
  }

  /**
   * Get a single event by pubkey, kind and tag.
   * First tries the user's relays (prioritizing WRITE relays per NIP-65),
   * then falls back to preferred relays if not found.
   */
  async getEventByPubkeyAndKindAndTag(
    pubkey: string | string[],
    kind: number,
    tag: { key: string; value: string },
  ): Promise<Event | null> {
    // For multiple pubkeys, we need to get relays for each one
    const pubkeys = Array.isArray(pubkey) ? pubkey : [pubkey];
    // Filter out any undefined or invalid values
    const validPubkeys = pubkeys.filter(pk => pk && typeof pk === 'string');

    if (validPubkeys.length === 0) {
      this.logger.warn('[UserRelayService] getEventByPubkeyAndKindAndTag called with no valid pubkeys');
      return null;
    }

    const cacheKey = this.createTaggedEventCacheKey(validPubkeys, kind, tag);

    return this.getOrCreateLookup(this.taggedEventCache, this.inflightTaggedEventRequests, cacheKey, async () => {
      // Outbox first, then account relays when the author has no relay list
      const relayUrls = await this.getRelayUrlsForPubkeys(validPubkeys);

      const filter = {
        authors: validPubkeys,
        kinds: [kind],
      } as {
        authors: string[];
        kinds: number[];
        '#e'?: string[];
        '#p'?: string[];
        '#d'?: string[];
      };

      if (tag.key === 'e') {
        filter['#e'] = [tag.value];
      } else if (tag.key === 'p') {
        filter['#p'] = [tag.value];
      } else if (tag.key === 'd') {
        filter['#d'] = [tag.value];
      }

      // First try user's outbox relays (or account-relay fallback when empty)
      if (relayUrls.length > 0) {
        const event = await this.pool.get(relayUrls, filter);
        if (event) {
          return event;
        }

        if (this.pool.isBacklogged(this.PREFERRED_RELAY_FALLBACK_QUEUE_THRESHOLD)) {
          this.logger.debug('[UserRelayService] Skipping preferred relay fallback because relay pool is backlogged', {
            queueLength: this.pool.getQueueLength(),
            activeRequestCount: this.pool.getActiveRequestCount(),
            kind,
            tagKey: tag.key,
          });
          return null;
        }

        this.logger.debug(`[UserRelayService] Event not found on user's relays, trying preferred relays...`);
      } else {
        this.logger.warn(`[UserRelayService] No relays available for pubkeys: ${validPubkeys.map(pk => pk.slice(0, 16)).join(', ')}...`);
      }

      // Fallback: Try preferred relays (common public relays)
      // This helps when users have changed their relay list but old events
      // were published to different relays
      const preferredRelays = this.relaysService.getOptimalRelays(
        this.utilities.preferredRelays,
        this.PREFERRED_RELAYS_LIMIT
      );

      if (preferredRelays.length > 0) {
        const event = await this.pool.get(preferredRelays, filter);
        if (event) {
          this.logger.debug(`[UserRelayService] Event found on preferred relays`);
          return event;
        }
      }

      return null;
    });
  }

  /**
   * Helper method to get multiple events using subscription
   */
  private async getEventsWithSubscription(
    relayUrls: string[],
    filter: {
      authors?: string[];
      kinds?: number[];
      '#e'?: string[];
      '#A'?: string[];
      '#p'?: string[];
      '#q'?: string[];
      since?: number;
      until?: number;
      limit?: number;
    }
  ): Promise<Event[]> {
    // Use a shorter timeout than the pool default (5s) for these tag-filtered
    // interaction/quote lookups. These queries fan out across the event
    // author's relays + the current account's relays, so a single stalled
    // relay could otherwise hold the query for 5s even after all responsive
    // relays had already emitted EOSE. A 3.5s cap keeps the feed feeling
    // responsive while still giving slow relays a reasonable window.
    return this.pool.query(relayUrls, filter, 3500);
  }

  /**
   * Check if the service is idle (always false for singleton)
   */
  isIdle(): boolean {
    return false; // Singleton service is never considered idle
  }

  /**
   * Legacy initialize method - now just ensures relays are discovered
   * @deprecated Use ensureRelaysForPubkey instead
   */
  async initialize(pubkey: string): Promise<void> {
    await this.ensureRelaysForPubkey(pubkey);
  }

  /**
   * Clear cached relays for a pubkey (force re-discovery)
   */
  clearRelaysForPubkey(pubkey: string): void {
    this.userRelaysService.clearUserRelaysCache(pubkey);
  }

  /**
   * Get all cached pubkeys
   */
  getCachedPubkeys(): string[] {
    // UserRelaysService doesn't expose this currently, return empty array
    // This method is likely not used much, but kept for compatibility
    return [];
  }

  /**
   * Get all cached relay URLs from all pubkeys
   */
  getAllCachedRelayUrls(): string[] {
    const allRelays = new Set<string>();

    // Add discovery relays
    this.discoveryRelay.getRelayUrls().forEach(relay => allRelays.add(relay));

    // Note: UserRelaysService doesn't expose all cached relays
    // This is acceptable as this method is primarily for diagnostics

    return Array.from(allRelays);
  }

  /**
   * Destroy method for compatibility (no-op for singleton)
   */
  destroy(): void {
    // No-op for singleton service - it should persist throughout app lifecycle
    this.logger.debug('[UserRelayService] destroy() called on singleton (no-op)');
  }

  /**
   * Get relay URLs for the current instance (legacy compatibility)
   * @deprecated Use getRelaysForPubkey(pubkey) instead
   */
  getRelayUrls(): string[] {
    this.logger.warn('[UserRelayService] getRelayUrls() called without pubkey - this is deprecated');
    return [];
  }

  /**
   * Initialize method for compatibility
   * @deprecated Use ensureRelaysForPubkey(pubkey) instead
   */
  async init(relayUrls?: string[]): Promise<void> {
    if (relayUrls) {
      this.logger.warn('[UserRelayService] init() called with explicit relay URLs - use ensureRelaysForPubkey() instead');
    }
  }

  /**
   * Publish an event to relays for a specific pubkey
   */
  async publish(pubkey: string, event: Event): Promise<void> {
    // Use getUserRelaysForPublishing to get ALL relays (not optimized/limited)
    // This ensures maximum distribution for important events like DMs
    const relayUrls = await this.userRelaysService.getUserRelaysForPublishing(pubkey);

    if (relayUrls.length === 0) {
      this.logger.warn(`[UserRelayService] No relays available for publishing for pubkey: ${pubkey.slice(0, 16)}...`);
      return;
    }

    this.logger.info(`[UserRelayService] Publishing to ${relayUrls.length} relays for pubkey: ${pubkey.slice(0, 16)}...`);

    // Use RelayPoolService.publishWithTracking to get per-relay promises for notification tracking
    const publishResults = this.pool.publishWithTracking(relayUrls, event);
    this.logger.debug('[UserRelayService] Publish results count:', publishResults.length);

    // Create notifications for tracking (same pattern as RelayServiceBase)
    try {
      // Dynamically import to break circular dependency at module load time
      const { NotificationService } = await import('../notification.service');
      const notificationService = this.injector.get(NotificationService);

      // Create relay promises map for notification tracking
      const relayPromises = new Map<Promise<string>, string>();

      this.logger.debug(`[UserRelayService] Creating notification for ${publishResults.length} relay promises`);

      publishResults.forEach((promise: Promise<string>, index: number) => {
        const relayUrl = relayUrls[index];
        this.logger.debug(`[UserRelayService] Adding relay promise for: ${relayUrl}`);
        const wrappedPromise = promise
          .then((result) => {
            this.logger.debug(`[UserRelayService] Relay ${relayUrl} resolved successfully with: ${result}`);
            return relayUrl;
          })
          .catch((error: unknown) => {
            const errorMsg = error instanceof Error ? error.message : 'Failed';
            this.logger.error(`[UserRelayService] Relay ${relayUrl} failed: ${errorMsg}`);
            throw new Error(`${relayUrl}: ${errorMsg}`);
          });
        relayPromises.set(wrappedPromise, relayUrl);
      });

      this.logger.debug(`[UserRelayService] Created relay promises map with ${relayPromises.size} entries`);

      // Create notification for tracking (don't await to not block publish)
      notificationService.addRelayPublishingNotification(event, relayPromises).catch(err => {
        this.logger.warn('[UserRelayService] Failed to create publish notification', err);
      });
    } catch (notifError) {
      // If notification service is not available or fails, just log and continue
      this.logger.debug('[UserRelayService] Could not create publish notification', notifError);
    }

    // Wait for all publish attempts to complete (but notifications are already tracking them)
    await Promise.allSettled(publishResults);
  }

  /**
   * Publish an event to a user's DM relays (kind 10050 - NIP-17)
   * Use this when publishing gift-wrapped direct messages.
   * Returns true if at least one relay accepted the event.
   */
  async publishToDmRelays(pubkey: string, event: Event): Promise<boolean> {
    this.logger.debug(`[UserRelayService] publishToDmRelays called for pubkey: ${pubkey.slice(0, 16)}...`);

    // Use getUserDmRelaysForPublishing to get DM relays (kind 10050, falls back to regular)
    const relayUrls = await this.userRelaysService.getUserDmRelaysForPublishing(pubkey);

    this.logger.debug(`[UserRelayService] getUserDmRelaysForPublishing returned ${relayUrls.length} relays:`, relayUrls);

    if (relayUrls.length === 0) {
      this.logger.warn(`[UserRelayService] No DM relays available for publishing for pubkey: ${pubkey.slice(0, 16)}...`);
      return false;
    }

    this.logger.info(`[UserRelayService] Publishing DM to ${relayUrls.length} relays for pubkey: ${pubkey.slice(0, 16)}...`, relayUrls);

    // Use RelayPoolService.publishWithTracking to get per-relay promises.
    // Force NIP-42 auth so AUTH-gated inbox relays accept kind 1059 gift wraps.
    const publishResults = this.pool.publishWithTracking(relayUrls, event, { auth: true, allowWs: true });

    // Create notifications for tracking (same pattern as publish())
    try {
      const { NotificationService } = await import('../notification.service');
      const notificationService = this.injector.get(NotificationService);

      const relayPromises = new Map<Promise<string>, string>();

      this.logger.debug(`[UserRelayService] Creating DM notification for ${publishResults.length} relay promises`);

      publishResults.forEach((promise: Promise<string>, index: number) => {
        const relayUrl = relayUrls[index];
        this.logger.debug(`[UserRelayService] Adding DM relay promise for: ${relayUrl}`);
        const wrappedPromise = promise
          .then((result) => {
            this.logger.debug(`[UserRelayService] DM relay ${relayUrl} resolved successfully with: ${result}`);
            return relayUrl;
          })
          .catch((error: unknown) => {
            const errorMsg = error instanceof Error ? error.message : 'Failed';
            this.logger.error(`[UserRelayService] DM relay ${relayUrl} failed: ${errorMsg}`);
            throw new Error(`${relayUrl}: ${errorMsg}`);
          });
        relayPromises.set(wrappedPromise, relayUrl);
      });

      this.logger.debug(`[UserRelayService] Created DM relay promises map with ${relayPromises.size} entries`);

      notificationService.addRelayPublishingNotification(event, relayPromises).catch(err => {
        this.logger.warn('[UserRelayService] Failed to create DM publish notification', err);
      });
    } catch (notifError) {
      this.logger.debug('[UserRelayService] Could not create DM publish notification', notifError);
    }

    // Wait for all publish attempts to complete (but notifications are already tracking them)
    const results = await Promise.allSettled(publishResults);
    const successCount = results.filter(r => r.status === 'fulfilled').length;
    const failCount = results.filter(r => r.status === 'rejected').length;
    this.logger.debug(`[UserRelayService] DM publish results: ${successCount} succeeded, ${failCount} failed`);

    return successCount > 0;
  }

  /**
   * Legacy publish method (tries to use default relays)
   * @deprecated Use publish(pubkey, event) instead
   */
  async publishLegacy(event: Event): Promise<void> {
    const relayUrls = this.discoveryRelay.getRelayUrls();
    this.pool.publish(relayUrls, event);
  }

  /**
   * Subscribe to events for a specific pubkey
   */
  async subscribe(
    pubkey: string,
    filter: Filter,
    onEvent: (event: Event) => void
  ): Promise<unknown> {
    await this.ensureRelaysForPubkey(pubkey);
    const relayUrls = this.getEffectiveRelayUrls(this.getRelaysForPubkey(pubkey));

    if (relayUrls.length === 0) {
      this.logger.warn(`[UserRelayService] No relays available for subscription for pubkey: ${pubkey.slice(0, 16)}...`);
      return null;
    }

    return this.pool.subscribe(relayUrls, filter, onEvent);
  }

  /**
   * Subscribe with EOSE for a specific pubkey
   */
  async subscribeEose(
    pubkey: string,
    filter: Filter
  ): Promise<Event[] | null> {
    await this.ensureRelaysForPubkey(pubkey);
    const relayUrls = this.getEffectiveRelayUrls(this.getRelaysForPubkey(pubkey));

    if (relayUrls.length === 0) {
      this.logger.warn(`[UserRelayService] No relays available for subscribeEose for pubkey: ${pubkey.slice(0, 16)}...`);
      return null;
    }

    return this.pool.query(relayUrls, filter);
  }

  async query(
    pubkey: string,
    filter: Filter,
    options: LookupOptions = {}
  ): Promise<Event[] | null> {
    const relayUrls = await this.getRelayUrlsForPubkeys([pubkey], options);

    if (relayUrls.length === 0) {
      this.logger.warn(`[UserRelayService] No relays available for subscribeEose for pubkey: ${pubkey.slice(0, 16)}...`);
      return null;
    }

    return this.pool.query(relayUrls, filter);
  }
}
