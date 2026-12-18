import { ContentNotification, Notification, NotificationType } from '../services/database.service';

const CAMPAIGN_WINDOW_MS = 24 * 60 * 60 * 1000;
const asset = /\b(?:eth|ethereum|btc|bitcoin|sol|solana|usdt|usdc|xrp|bnb|crypto|token)\b/;
const offer = /\b(?:air ?drop|giveaway|bonus|free|rewards?)\b/;
const giveaway = `${asset.source} (?:air ?drop|drop|giveaway|bonus|rewards?)\\b`;
const pitch = /(?:claim|redeem|collect)(?: your)?|live|exclusive/;
const directOffer = new RegExp(`^(?:free |(?:${pitch.source}) (?:free )?)${giveaway}`);
const liveOffer = new RegExp(`^${giveaway} is live\\b`);
const walletAlert = new RegExp(`^(?:${giveaway} alert|wallet snapshot (?:is )?ready)\\b`);
const distributionPitch = /\b(?:check|see) if you (?:are|re) eligible for (?:the|this) distribution\b/;
const walletPitch = new RegExp(
  `\\b(?:instant check for active (?:${asset.source} )?wallets?` +
  '|verify your on chain activity to claim' +
  '|(?:check|see) if your wallet qualifies)\\b',
);
const invitation = /\b(?:claim|redeem|collect|connect your wallet|(?:check|see) (?:if|your)|verify eligibility)\b/;
const warning = /\b(?:scams?|spam|phishing|fake|fraud|beware|avoid|warning|never|don t|do not)\b/;

// Only inspect the bounded local preview. Never resolve a link or fetch a profile to classify it.
function classify(note: ContentNotification): { giveaway: boolean; template?: string } | null {
  const content = note.metadata?.content || note.message;
  if (typeof content !== 'string') return null;

  const normalized = content.normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '');
  const withoutLinks = normalized.replace(/https?:\/\/\S+/g, ' ');
  const text = withoutLinks
    .replace(/(?:nostr:)?(?:npub|nprofile|nevent|note)1[a-z0-9]+/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  if (warning.test(text)) return null;

  const walletMatch = walletPitch.exec(text);
  if (!walletMatch && !invitation.test(text)) return null;

  // Match the opening offer as a phrase so unrelated words elsewhere don't add up to spam.
  const knownOffer = directOffer.test(text) || liveOffer.test(text);
  if (walletMatch) {
    // Keep the pitch even for known offers so a second author rotating the headline
    // can be recognized when the link is missing or truncated.
    return {
      giveaway: knownOffer || walletAlert.test(text),
      template: `wallet:${walletMatch[0]}`,
    };
  }
  // Eligibility language alone is common outside crypto, even across multiple senders.
  if (knownOffer || (walletAlert.test(text) && distributionPitch.test(text))) {
    return { giveaway: true };
  }

  // Weaker solicitations need a link and independent repetition. Ignore rotating
  // referral URLs, amounts, mentions, punctuation, and emoji when comparing copies.
  if (withoutLinks !== normalized && text.length >= 24 && (offer.test(text) || asset.test(text))) {
    return { giveaway: false, template: text.replace(/\d+/g, '#') };
  }
  return null;
}

// Notification records are immutable. Reuse text analysis as each relay result arrives.
const classifications = new WeakMap<ContentNotification, ReturnType<typeof classify>>();

export function findLikelySpam(
  notifications: readonly Notification[],
  following: ReadonlySet<string>,
): ReadonlySet<string> {
  const ids = new Set<string>();
  const campaigns = new Map<string, ContentNotification[]>();
  for (const notification of notifications) {
    if (notification.type !== NotificationType.REPLY && notification.type !== NotificationType.MENTION) {
      continue;
    }
    const note = notification as ContentNotification;
    if (!note.authorPubkey || following.has(note.authorPubkey)) continue;

    let result = classifications.get(note);
    if (result === undefined) {
      result = classify(note);
      classifications.set(note, result);
    }
    if (result?.giveaway && !note.spamDismissed) ids.add(note.id);
    if (result?.template) {
      const key = `${note.recipientPubkey ?? ''}:${result.template}`;
      const group = campaigns.get(key);
      if (group) group.push(note);
      else campaigns.set(key, [note]);
    }
  }

  for (const group of campaigns.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.timestamp - b.timestamp);
    // For a run of copies by one author, the nearest other authors are on either side.
    for (let start = 0; start < group.length;) {
      let end = start + 1;
      while (end < group.length && group[end].authorPubkey === group[start].authorPubkey) end++;
      const before = group[start - 1];
      const after = group[end];
      for (let i = start; i < end; i++) {
        const note = group[i];
        if (note.spamDismissed) continue;
        if ((before && note.timestamp - before.timestamp <= CAMPAIGN_WINDOW_MS) ||
            (after && after.timestamp - note.timestamp <= CAMPAIGN_WINDOW_MS)) {
          ids.add(note.id);
        }
      }
      start = end;
    }
  }
  return ids;
}
