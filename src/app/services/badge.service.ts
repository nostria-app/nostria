import { computed, inject, signal, NgZone, Service } from '@angular/core';
import { DatabaseService } from './database.service';
import { NostrService } from './nostr.service';
import { Event, kinds, NostrEvent, type Filter } from 'nostr-tools';
import { UtilitiesService } from './utilities.service';
import { LoggerService } from './logger.service';
import { AccountStateService } from './account-state.service';
import { NostriaService } from '../interfaces';
import { DataService } from './data.service';
import { AccountRelayService } from './relays/account-relay';
import { UserRelayService } from './relays/user-relay';

export interface ParsedBadge {
  slug: string;
  description: string;
  name: string;
  image: string;
  thumb: string;
  tags: string[];
}

export interface AcceptedBadge {
  aTag: string[];
  eTag: string[];
  id: string;
  pubkey: string;
  slug: string;
}

/**
 * NIP-58: a profile's accepted badge is genuine only if the award (kind 8) it points to
 * was issued by the badge definition's author, references that definition, and awards
 * the profile's pubkey. Relays do not enforce this, so anyone can list any badge.
 */
export function isValidBadgeAward(
  award: NostrEvent | null | undefined,
  definitionATag: string,
  profilePubkey: string
): boolean {
  if (!award || award.kind !== kinds.BadgeAward) {
    return false;
  }

  const definitionPubkey = definitionATag.split(':')[1];
  if (!definitionPubkey || award.pubkey !== definitionPubkey) {
    return false;
  }

  const referencesDefinition = award.tags.some(tag => tag[0] === 'a' && tag[1] === definitionATag);
  const awardsProfile = award.tags.some(tag => tag[0] === 'p' && tag[1] === profilePubkey);
  return referencesDefinition && awardsProfile;
}

// Upper bound on verifying one accepted badge's award; slower lookups keep the badge (see verifyAcceptedBadges).
const BADGE_AWARD_LOOKUP_TIMEOUT_MS = 5000;

interface BadgeLoadOptions {
  refresh?: boolean;
}

interface BadgeDefinitionLoadOptions {
  forceRefresh?: boolean;
}

interface ParsedReward {
  badgeId: string;
  slug: string;
  pubkey: string;
  id: string;
  description: string;
  name: string;
  image: string;
  thumb: string;
  tags: string[];
}

@Service()
export class BadgeService implements NostriaService {
  private readonly database = inject(DatabaseService);
  private readonly nostr = inject(NostrService);
  private readonly accountRelay = inject(AccountRelayService);
  private readonly utilities = inject(UtilitiesService);
  private readonly userRelayService = inject(UserRelayService);
  private readonly logger = inject(LoggerService);
  private readonly accountState = inject(AccountStateService);
  private readonly data = inject(DataService);
  private readonly ngZone = inject(NgZone);

  // Signals to store different types of badges
  badgeDefinitions = signal<Event[]>([]);

  createdDefinitions = computed(() => {
    return this.badgeDefinitions().filter(badge => badge.pubkey === this.accountState.pubkey());
  });

  profileBadgesEvent = signal<NostrEvent | null>(null);
  acceptedBadges = signal<AcceptedBadge[]>([]);
  issuedBadges = signal<NostrEvent[]>([]);
  receivedBadges = signal<NostrEvent[]>([]);
  badgeIssuers = signal<Record<string, any>>({});
  badgeRecipients = signal<Record<string, any>>({});

  // Loading states
  isLoadingAccepted = signal<boolean>(false);
  isLoadingReceived = signal<boolean>(false);
  isLoadingIssued = signal<boolean>(false);
  isLoadingDefinitions = signal<boolean>(false);

  // Guard shared badge state from stale async loads completing out of order.
  private acceptedLoadRequestId = 0;
  private receivedLoadRequestId = 0;
  private issuedLoadRequestId = 0;

  // Track failed badge definitions (pubkey:slug format)
  failedBadgeDefinitions = signal<Set<string>>(new Set());

  // Track loading badge definitions (pubkey:slug format)
  loadingBadgeDefinitions = signal<Set<string>>(new Set());

  getBadgeDefinition(pubkey: string, slug: string): Event | undefined {
    const badge = this.badgeDefinitions().find(badge => {
      const tags = badge.tags || [];
      const hasMatchingDTag = tags.some(tag => tag[0] === 'd' && tag[1] === slug);
      const pubkeyMatches = badge.pubkey === pubkey;
      return pubkeyMatches && hasMatchingDTag;
    });

    return badge;
  }

  isBadgeDefinitionFailed(pubkey: string, slug: string): boolean {
    const badgeKey = `${pubkey}:${slug}`;
    return this.failedBadgeDefinitions().has(badgeKey);
  }

  isBadgeDefinitionLoading(pubkey: string, slug: string): boolean {
    const badgeKey = `${pubkey}:${slug}`;
    return this.loadingBadgeDefinitions().has(badgeKey);
  }

  putBadgeDefinition(badge: Event): void {
    if (badge.kind === kinds.BadgeDefinition) {
      // Update the signal directly instead of deferring with setTimeout
      // The computed in profile-header already tracks this signal
      this.badgeDefinitions.update(badges => {
        const index = badges.findIndex(b => b.id === badge.id);
        if (index !== -1) {
          // Return new array with updated badge
          const newBadges = [...badges];
          newBadges[index] = badge;
          return newBadges;
        } else {
          // Return new array with added badge
          return [...badges, badge];
        }
      });

      // Save to storage for persistence
      this.database.saveBadgeDefinition(badge);
    }
  }

  async load() { }

  isSameBadgeDefinition(a: NostrEvent | null | undefined, b: NostrEvent | null | undefined): boolean {
    if (!a || !b) {
      return a === b;
    }

    return a.id === b.id && a.created_at === b.created_at;
  }

  private async applyAcceptedBadgesEvent(
    profileBadgesEvent: NostrEvent | null,
    pubkey: string,
    requestId: number
  ): Promise<void> {
    if (profileBadgesEvent) {
      const pairs = await this.verifyAcceptedBadges(pubkey, this.parseBadgeTags(profileBadgesEvent.tags));
      if (requestId !== this.acceptedLoadRequestId) {
        return;
      }

      this.acceptedBadges.set(pairs);
      this.profileBadgesEvent.set(profileBadgesEvent);
    } else {
      this.acceptedBadges.set([]);
      this.profileBadgesEvent.set(null);
    }
  }

  /**
   * Drops accepted badges whose award is missing from the profile's e-tags or is confirmed invalid
   * (not found, or fails NIP-58 validation). A lookup that errors or times out cannot prove the
   * badge is forged, so it is kept to avoid hiding genuine badges during a relay outage.
   */
  private async verifyAcceptedBadges(pubkey: string, badges: AcceptedBadge[]): Promise<AcceptedBadge[]> {
    const verified = await Promise.all(
      badges.map(async badge => {
        const awardId = badge.eTag[1];
        if (!awardId) {
          return null;
        }

        let award: NostrEvent | null | undefined;
        try {
          award = (await this.withLookupTimeout(this.data.getEventById(awardId)))?.event;
        } catch (err) {
          console.warn('Could not look up badge award, keeping badge unverified:', awardId, err);
          return badge;
        }

        return isValidBadgeAward(award, badge.id, pubkey) ? badge : null;
      })
    );

    return verified.filter((badge): badge is AcceptedBadge => badge !== null);
  }

  private withLookupTimeout<T>(lookup: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Badge award lookup timed out')), BADGE_AWARD_LOOKUP_TIMEOUT_MS);
    });

    return Promise.race([lookup, timeout]).finally(() => clearTimeout(timer));
  }

  async loadAcceptedBadges(pubkey: string, options: BadgeLoadOptions = {}): Promise<void> {
    const requestId = ++this.acceptedLoadRequestId;
    this.isLoadingAccepted.set(true);
    try {
      const cachedProfileBadgesEvent = await this.database.getEventByPubkeyAndKind(
        pubkey,
        kinds.ProfileBadges
      );

      if (requestId !== this.acceptedLoadRequestId) {
        return;
      }

      await this.applyAcceptedBadgesEvent(cachedProfileBadgesEvent, pubkey, requestId);

      if (!options.refresh) {
        return;
      }

      // Ensure relays are discovered for this pubkey first
      const profileBadgesEvent = await this.userRelayService.getEventByPubkeyAndKind(
        pubkey,
        kinds.ProfileBadges,
        { refreshRelays: true, useFullRelaySet: true }
      );

      if (requestId !== this.acceptedLoadRequestId) {
        return;
      }

      if (profileBadgesEvent) {
        await this.applyAcceptedBadgesEvent(profileBadgesEvent, pubkey, requestId);
        await this.database.saveEvent(profileBadgesEvent);
      } else {
        await this.applyAcceptedBadgesEvent(null, pubkey, requestId);
      }
    } catch (err) {
      if (requestId !== this.acceptedLoadRequestId) {
        return;
      }

      console.error('Error loading accepted badges:', err);
      // Clear accepted badges on error
      this.acceptedBadges.set([]);
    } finally {
      if (requestId === this.acceptedLoadRequestId) {
        this.isLoadingAccepted.set(false);
      }
    }
  }

  async hydrateCachedBadgeDefinitions(
    badges: { pubkey: string; slug: string }[]
  ): Promise<void> {
    for (const badge of badges) {
      if (this.getBadgeDefinition(badge.pubkey, badge.slug)) {
        continue;
      }

      const cachedDefinition = await this.database.getBadgeDefinition(badge.pubkey, badge.slug);
      if (cachedDefinition) {
        this.putBadgeDefinition(cachedDefinition);
      }
    }
  }

  async loadIssuedBadges(pubkey: string): Promise<void> {
    const requestId = ++this.issuedLoadRequestId;
    this.isLoadingIssued.set(true);
    try {
      const cachedBadgeAwardEvents = await this.database.getEventsByPubkeyAndKind(
        pubkey,
        kinds.BadgeAward
      );

      if (requestId !== this.issuedLoadRequestId) {
        return;
      }

      this.issuedBadges.set(cachedBadgeAwardEvents);
      const cachedRecipients = await this.fetchBadgeRecipients(cachedBadgeAwardEvents);
      if (requestId !== this.issuedLoadRequestId) {
        return;
      }

      this.badgeRecipients.set(cachedRecipients);

      // Ensure relays are discovered for this pubkey first
      await this.userRelayService.ensureRelaysForPubkey(pubkey);

      // Use userRelayService to query the specific user's relays
      const badgeAwardEvents = await this.userRelayService.getEventsByPubkeyAndKind(
        pubkey,
        kinds.BadgeAward
      );
      console.log('badgeAwardsEvent:', badgeAwardEvents);

      for (const event of badgeAwardEvents) {
        await this.database.saveEvent(event);
      }

      if (requestId !== this.issuedLoadRequestId) {
        return;
      }

      this.issuedBadges.set(badgeAwardEvents);

      // Fetch recipient metadata
      const recipients = await this.fetchBadgeRecipients(badgeAwardEvents);
      if (requestId !== this.issuedLoadRequestId) {
        return;
      }

      this.badgeRecipients.set(recipients);
    } catch (err) {
      if (requestId !== this.issuedLoadRequestId) {
        return;
      }

      console.error('Error loading issued badges:', err);
    } finally {
      if (requestId === this.issuedLoadRequestId) {
        this.isLoadingIssued.set(false);
      }
    }
  }

  /** Attempts to discovery a badge definition. */
  async loadBadgeDefinition(pubkey: string, slug: string, options: BadgeDefinitionLoadOptions = {}) {
    const badgeKey = `${pubkey}:${slug}`;

    // Mark as loading
    this.loadingBadgeDefinitions.update(loading => {
      const newSet = new Set(loading);
      newSet.add(badgeKey);
      return newSet;
    });

    try {
      let definition: NostrEvent | null | undefined = options.forceRefresh
        ? undefined
        : this.getBadgeDefinition(pubkey, slug);

      // If not in memory, check storage
      if (!definition) {
        definition = await this.database.getBadgeDefinition(pubkey, slug);

        // If found in storage, add to memory
        if (definition) {
          this.putBadgeDefinition(definition);
        }
      }

      // If still not found, or if explicitly refreshing, fetch from relays
      if (!definition || options.forceRefresh) {
        definition = await this.accountRelay.getEventByPubkeyAndKindAndTag(
          pubkey,
          kinds.BadgeDefinition,
          { key: 'd', value: slug }
        );

        // If the definition is not found on the user's relays, try to fetch from author's relays
        if (!definition) {
          try {
            // Ensure relays are discovered for this pubkey
            await this.userRelayService.ensureRelaysForPubkey(pubkey);

            // Check what relays were discovered
            const authorRelays = this.userRelayService.getRelaysForPubkey(pubkey);

            if (authorRelays.length === 0) {
              this.logger.warn(`No relays found for badge author: ${pubkey.slice(0, 16)}...`);
              // Try using global discovery relays as fallback
              definition = await this.accountRelay.getEventByPubkeyAndKindAndTag(
                pubkey,
                kinds.BadgeDefinition,
                { key: 'd', value: slug }
              );
            } else {
              definition = await this.userRelayService.getEventByPubkeyAndKindAndTag(
                pubkey,
                kinds.BadgeDefinition,
                { key: 'd', value: slug }
              );
            }

            if (!definition) {
              this.logger.error(`Badge definition not found for ${pubkey.slice(0, 16)}... slug: ${slug}`);
              // Mark this badge as failed
              this.failedBadgeDefinitions.update(failed => {
                const newSet = new Set(failed);
                newSet.add(badgeKey);
                return newSet;
              });
            }
          } catch (err) {
            this.logger.error('Error loading badge definition:', err);
            // Mark this badge as failed
            this.failedBadgeDefinitions.update(failed => {
              const newSet = new Set(failed);
              newSet.add(badgeKey);
              return newSet;
            });
          }
        }
      }

      if (definition) {
        const currentDefinition = this.getBadgeDefinition(pubkey, slug);
        if (!this.isSameBadgeDefinition(currentDefinition, definition)) {
          this.putBadgeDefinition(definition);
        }

        const storedDefinition = await this.database.getBadgeDefinition(pubkey, slug);
        if (!this.isSameBadgeDefinition(storedDefinition, definition)) {
          await this.database.saveEvent(definition);
        }
      }

      return definition;
    } finally {
      // Remove from loading state
      this.loadingBadgeDefinitions.update(loading => {
        const newSet = new Set(loading);
        newSet.delete(badgeKey);
        return newSet;
      });
    }
  }

  async parseReward(rewardEvent: NostrEvent) {
    if (!rewardEvent || !rewardEvent.tags) {
      return;
    }

    const parsedReward: Partial<ParsedReward> = {
      tags: [],
    };

    const badgeTag = this.nostr.getTags(rewardEvent, 'a');

    if (badgeTag.length !== 1) {
      return;
    }

    const receivers = this.nostr.getTags(rewardEvent, 'p');
    const badgeTagArray = badgeTag[0].split(':');

    // Just validate if the badge type is a badge definition
    if (Number(badgeTagArray[0]) !== kinds.BadgeDefinition) {
      return;
    }

    // Validate that the pubkey is the same as the one in the badge tag
    if (badgeTagArray[1] !== rewardEvent.pubkey) {
      return;
    }

    const pubkey = rewardEvent.pubkey;
    const slug = badgeTagArray[2];

    await this.loadBadgeDefinition(pubkey, slug);

    return parsedReward;
  }

  async loadBadgeDefinitions(pubkey: string): Promise<void> {
    this.isLoadingDefinitions.set(true);
    try {
      // First, load from storage
      const cachedDefinitions = await this.database.getBadgeDefinitionsByPubkey(pubkey);

      // Add cached definitions to memory
      for (const event of cachedDefinitions) {
        this.putBadgeDefinition(event);
      }

      // Then fetch fresh from relays using userRelayService
      const badgeDefinitionEvents = await this.userRelayService.getEventsByPubkeyAndKind(
        pubkey,
        kinds.BadgeDefinition,
        { refreshRelays: true, useFullRelaySet: true }
      );

      for (const event of badgeDefinitionEvents) {
        await this.database.saveEvent(event);
        this.putBadgeDefinition(event);
      }

      // this.badgeDefinitions.set(badgeDefinitionEvents);
    } catch (err) {
      console.error('Error loading badge definitions:', err);
    } finally {
      this.isLoadingDefinitions.set(false);
    }
  }

  async loadReceivedBadges(pubkey: string): Promise<void> {
    const requestId = ++this.receivedLoadRequestId;
    this.isLoadingReceived.set(true);
    try {
      const cachedReceivedBadgeEvents = await this.database.getEventsByKindAndPubkeyTag(
        kinds.BadgeAward,
        pubkey
      );

      if (requestId !== this.receivedLoadRequestId) {
        return;
      }

      const cachedReceivedAwardsEvents = [...new Map(
        cachedReceivedBadgeEvents.map(event => [event.id, event])
      ).values()].sort((a, b) => b.created_at - a.created_at);

      this.receivedBadges.set(cachedReceivedAwardsEvents);
      this.fetchBadgeIssuers(cachedReceivedAwardsEvents).then(issuers => {
        if (requestId === this.receivedLoadRequestId) {
          this.badgeIssuers.set(issuers);
        }
      }).catch(err => {
        if (requestId !== this.receivedLoadRequestId) {
          return;
        }

        console.error('Error fetching cached badge issuers:', err);
      });

      // Ensure relays are discovered for this pubkey first
      // Some relays apply low implicit limits when no `limit` is provided.
      // Fetch in pages until we have everything.
      const PAGE_SIZE = 200;
      const MAX_PAGES = 50;

      const byId = new Map<string, NostrEvent>();
      let until: number | undefined;

      for (let page = 0; page < MAX_PAGES; page++) {
        const filter: Filter = {
          kinds: [kinds.BadgeAward],
          limit: PAGE_SIZE,
          until,
          ['#p']: [pubkey],
        };

        // Use userRelayService to query the specific user's relays
        const pageEvents = await this.userRelayService.query(pubkey, filter, { refreshRelays: page === 0, useFullRelaySet: true }) as NostrEvent[] | null;

        if (!pageEvents || pageEvents.length === 0) {
          break;
        }

        for (const ev of pageEvents) {
          if (!byId.has(ev.id)) {
            byId.set(ev.id, ev);
          }
        }

        if (pageEvents.length < PAGE_SIZE) {
          break;
        }

        const oldest = pageEvents.reduce((min, ev) => Math.min(min, ev.created_at), Infinity);
        if (!Number.isFinite(oldest)) {
          break;
        }
        until = oldest - 1;
        if (until <= 0) {
          break;
        }
      }

      const receivedAwardsEvents = [...byId.values()].sort((a, b) => b.created_at - a.created_at);

      if (requestId !== this.receivedLoadRequestId) {
        return;
      }

      this.receivedBadges.set(receivedAwardsEvents);

      // Load issuer metadata in the background so the list can render immediately.
      this.fetchBadgeIssuers(receivedAwardsEvents).then(issuers => {
        if (requestId === this.receivedLoadRequestId) {
          this.badgeIssuers.set(issuers);
        }
      }).catch(err => {
        if (requestId !== this.receivedLoadRequestId) {
          return;
        }

        console.error('Error fetching badge issuers:', err);
      });
    } catch (err) {
      if (requestId !== this.receivedLoadRequestId) {
        return;
      }

      console.error('Error loading received badges:', err);
    } finally {
      if (requestId === this.receivedLoadRequestId) {
        this.isLoadingReceived.set(false);
      }
    }
  }

  async loadAllBadges(pubkey: string): Promise<void> {
    // Start loading badge definitions in the background (non-blocking)
    // This will be triggered later when accepted badges are parsed
    // We don't await this to avoid blocking the UI
    this.loadBadgeDefinitions(pubkey).catch(err => {
      console.error('Error loading badge definitions:', err);
    });

    // Load issued badges (these are needed for the Issued tab)
    await this.loadIssuedBadges(pubkey);

    // Load the profile badges event (this will trigger background definition loading)
    await this.loadAcceptedBadges(pubkey, { refresh: true });

    // Load received badges (these are needed for the Received tab)
    await this.loadReceivedBadges(pubkey);
  }

  private async fetchBadgeIssuers(receivedBadges: NostrEvent[]): Promise<Record<string, any>> {
    const issuers: Record<string, any> = {};

    // Get unique issuer pubkeys
    const issuerPubkeys = [...new Set(receivedBadges.map(badge => badge.pubkey))];

    // Fetch metadata for each issuer with modest concurrency.
    const CONCURRENCY = 6;
    const queue = [...issuerPubkeys];

    const worker = async () => {
      while (queue.length > 0) {
        const pubkey = queue.shift();
        if (!pubkey) {
          continue;
        }

        try {
          const metadata = await this.data.getProfile(pubkey);

          if (metadata) {
            issuers[pubkey] = metadata.data;
          } else {
            issuers[pubkey] = { name: this.utilities.getTruncatedNpub(pubkey) };
          }
        } catch (err) {
          console.error(`Error fetching metadata for ${pubkey}:`, err);
          issuers[pubkey] = { name: this.utilities.getTruncatedNpub(pubkey) };
        }
      }
    };

    await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker()));

    return issuers;
  }

  private async fetchBadgeRecipients(issuedBadges: NostrEvent[]): Promise<Record<string, any>> {
    const recipients: Record<string, any> = {};

    // Get unique recipient pubkeys from 'p' tags
    const recipientPubkeys = new Set<string>();
    for (const badge of issuedBadges) {
      const pTags = badge.tags.filter(tag => tag[0] === 'p');
      for (const pTag of pTags) {
        if (pTag[1]) {
          recipientPubkeys.add(pTag[1]);
        }
      }
    }

    // Fetch metadata for each recipient
    for (const pubkey of recipientPubkeys) {
      try {
        const metadata = await this.data.getProfile(pubkey);

        if (metadata) {
          recipients[pubkey] = metadata.data;
        } else {
          recipients[pubkey] = { name: this.utilities.getTruncatedNpub(pubkey) };
        }
      } catch (err) {
        console.error(`Error fetching metadata for ${pubkey}:`, err);
        recipients[pubkey] = { name: this.utilities.getTruncatedNpub(pubkey) };
      }
    }

    return recipients;
  }

  private parseBadgeTags(tags: string[][]): AcceptedBadge[] {
    // Find the 'a' tags
    const aTags = tags.filter(tag => tag[0] === 'a');
    // Find the 'e' tags
    const eTags = tags.filter(tag => tag[0] === 'e');

    // Match them together based on their position
    const pairs = aTags.map((aTag, index) => {
      const eTag = index < eTags.length ? eTags[index] : [];

      const values = aTag[1].split(':');
      const kind = values[0];
      const pubkey = values[1];
      const slug = values[2];

      return {
        pubkey,
        slug,
        kind,
        id: aTag[1],
        eventId: eTag[1],
        aTag,
        eTag,
      };
    });

    console.log('Parsed badge pairs:', pairs);
    return pairs;
  }

  /**
   * Optional helper to prefetch badge definitions (small batches).
   * Keep this opt-in to avoid heavy background work on profile open.
   */
  async preloadBadgeDefinitionsInBackground(
    badges: { pubkey: string; slug: string }[],
    options: { batchSize?: number; batchDelayMs?: number } = {}
  ): Promise<void> {
    const batchSize = options.batchSize ?? 10;
    const batchDelayMs = options.batchDelayMs ?? 75;

    for (let i = 0; i < badges.length; i += batchSize) {
      const batch = badges.slice(i, i + batchSize);

      await Promise.allSettled(
        batch.map(async badge => {
          const cached = this.getBadgeDefinition(badge.pubkey, badge.slug);
          const isLoading = this.isBadgeDefinitionLoading(badge.pubkey, badge.slug);
          const isFailed = this.isBadgeDefinitionFailed(badge.pubkey, badge.slug);

          if (!cached && !isLoading && !isFailed) {
            await this.loadBadgeDefinition(badge.pubkey, badge.slug);
          }
        })
      );

      if (i + batchSize < badges.length) {
        await new Promise(resolve => setTimeout(resolve, batchDelayMs));
      }
    }
  }

  isBadgeAccepted(badgeAward: NostrEvent): boolean {
    const badgeATag = this.getBadgeATag(badgeAward);
    return this.acceptedBadges().some(badge => badge.id === badgeATag);
  }

  getBadgeATag(badgeAward: NostrEvent): string {
    const aTag = badgeAward.tags.find(tag => tag[0] === 'a');
    return aTag ? aTag[1] : '';
  }

  getBadgeDefinitionByATag(aTag: string): NostrEvent | undefined {
    if (!aTag) return undefined;

    const parts = aTag.split(':');
    if (parts.length < 3) return undefined;

    const kind = parts[0];
    const pubkey = parts[1];
    const slug = parts[2];

    return this.getBadgeDefinition(pubkey, slug);
  }

  parseDefinition(event: NostrEvent): ParsedBadge {
    // Early return with complete fallback object
    if (!event?.tags?.length) {
      return {
        slug: '',
        name: 'Unknown Badge',
        description: 'Badge definition not found',
        image: '',
        thumb: '',
        tags: [],
      };
    }

    // Create a tag lookup map for O(1) access to first occurrence
    const tagMap = new Map<string, string>();
    const tagValues: string[] = [];

    for (const tag of event.tags) {
      if (tag.length >= 2) {
        const [key, value] = tag;

        // Store first occurrence of each tag type
        if (!tagMap.has(key)) {
          tagMap.set(key, value);
        }

        // Collect all 't' tag values
        if (key === 't') {
          tagValues.push(value);
        }
      }
    }

    const image = tagMap.get('image') || '';

    return {
      slug: tagMap.get('d') || '',
      name: tagMap.get('name') || 'Unnamed Badge',
      description: tagMap.get('description') || 'No description',
      image,
      thumb: tagMap.get('thumb') || image, // Fallback to image
      tags: tagValues,
    };
  }

  clear(): void {
    this.acceptedLoadRequestId++;
    this.receivedLoadRequestId++;
    this.issuedLoadRequestId++;
    this.badgeDefinitions.set([]);
    this.profileBadgesEvent.set(null);
    this.acceptedBadges.set([]);
    this.issuedBadges.set([]);
    this.receivedBadges.set([]);
    this.badgeIssuers.set({});
    this.badgeRecipients.set({});
    this.failedBadgeDefinitions.set(new Set());
    this.loadingBadgeDefinitions.set(new Set());
  }
}
