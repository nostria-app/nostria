import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AccountStateService } from './account-state.service';
import { ContentNotification, DatabaseService, NotificationType } from './database.service';
import { LoggerService } from './logger.service';
import { LocalSettingsService } from './local-settings.service';
import { NotificationService } from './notification.service';
import { PublishEventBus } from './publish-event-bus.service';
import { AccountRelayService } from './relays/account-relay';

describe('NotificationService event consolidation', () => {
  let service: NotificationService;
  const followingList = signal<string[]>([]);
  const filterSuspiciousNotifications = signal(true);
  const stored = new Map<string, Record<string, unknown>>();
  const database = {
    initialized: signal(true),
    getAllNotificationsForPubkey: vi.fn(async () => [...stored.values()]),
    saveNotification: vi.fn(async (notification: Record<string, unknown>) => {
      stored.set(notification['id'] as string, notification);
    }),
    deleteNotification: vi.fn(async (id: string) => { stored.delete(id); }),
  } satisfies Pick<DatabaseService,
    'initialized' | 'getAllNotificationsForPubkey' | 'saveNotification' | 'deleteNotification'>;

  function note(type: NotificationType, overrides: Partial<ContentNotification> = {}): ContentNotification {
    return {
      id: `content-${type}-note`,
      type,
      eventId: 'note',
      authorPubkey: 'author',
      recipientPubkey: 'recipient',
      title: type === NotificationType.REPLY ? 'Replied to a note mentioning you' : 'Mentioned you',
      message: 'Hello',
      timestamp: 1700000000000,
      read: false,
      ...overrides,
    };
  }

  beforeEach(() => {
    stored.clear();
    followingList.set([]);
    filterSuspiciousNotifications.set(true);
    vi.clearAllMocks();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        NotificationService,
        PublishEventBus,
        { provide: DatabaseService, useValue: database },
        { provide: LocalSettingsService, useValue: {
          filterSuspiciousNotifications,
        } satisfies Pick<LocalSettingsService, 'filterSuspiciousNotifications'> },
        { provide: AccountStateService, useValue: {
          pubkey: signal('recipient'),
          mutedAccounts: signal<string[]>([]),
          followingList,
        } satisfies Pick<AccountStateService, 'pubkey' | 'mutedAccounts' | 'followingList'> },
        { provide: LoggerService, useValue: {
          debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
        } },
        { provide: AccountRelayService, useValue: {} },
      ],
    });
    service = TestBed.inject(NotificationService);
  });

  afterEach(() => TestBed.resetTestingModule());

  it.each([
    '🎁❄️ HOLIDAY ETH DROP! ❄️🎁\n🎮 On-chain game — win FREE ETH for activity! 🏆\n' +
    '👉 https://example.org/?ref=iqnxp2\n🚀 Limited New Year pool! 💎',
    '🎅🚀 NEW YEAR GAME — WIN ETH! 🚀🎅 🎯 AI scan = ticket to FREE E…',
    '🎄✨ NEW YEAR ETH AIRDROP! ✨🎄 🎅 Santa AI checked your wallet…',
    'Weekend tournament — win SOL! https://example.org/play',
    'Summer BTC giveaway! We scanned your wallet for eligibility.',
    '💎 Free ETH Drop is LIVE. Check if you qualify',
    '🪂 Live ETH Airdrop! Check your eligibility',
    '⚡ Claim your ETH Bonus! Instant payout',
    'ETH Airdrop is live! Connect your wallet',
    '💎 Free ＥＴＨ Drop is LIVE. See if you qualify',
    '🔥 ETH Reward Alert: Instant check for active Ethereum wallets. Claim no…',
    '🔥 ETH Reward Alert: See if you are eligible for the distribution. Check eligib…',
    '🚨 Wallet Snapshot Ready: See if you are eligible for the distribution. Scan w…',
    'Wallet snapshot is ready. Check if you’re eligible for this distribution.',
    '🪂 Live ETH Airdrop! Instant check for active Ethereum wallets. Participate…',
    '🚨 Wallet Snapshot Ready: Verify your on-chain activity to claim your alloc…',
    '💎 Free ETH Drop is LIVE. Instant check for active Ethereum wallets. Verify…',
    '🚨 Wallet Snapshot Ready: Instant check for active Ethereum wallets. Clai…',
    '🎁 Exclusive ETH Giveaway: Verify your on-chain activity to claim your allo…',
    '🚨 Wallet Snapshot Ready: Check if your wallet qualifies for the latest rew…',
    '🎁 Exclusive ETH Giveaway: Instant check for active Ethereum wallets. Sc…',
  ])('hides the pitch "%s" unless the author is followed', message => {
    const reply = note(NotificationType.REPLY, { message });
    service.addNotification(reply);
    expect(service.likelySpamIds()).toEqual(new Set([reply.id]));
    followingList.set([reply.authorPubkey]);
    expect(service.likelySpamIds().size).toBe(0);
    expect(service.notifications()).toContainEqual(reply);
  });

  it.each([
    '💰 MaΧ Claim: ᎪI Gas & Activity Bond Drop\n\n' +
    'Ꭼnter Ꭹour Ethereum addreЅs to ᏟhecᏦ eligibiliᎢy for the РrivatΕ ΑI liquidity bond distribution ' +
    'based Օn past trᎪnsacΤions and gas ᏚРenᎢ.\n\nhttps://ai.evmnest.cc/?ref=n8p768\n\n' +
    '⚡️ FᎪstest fingers firᏚt — cliᏟk to clᎪim.',
    '🔥 Free ETH Drop: RΕal-time On-СНain Audit! https://ai.evmnest.cc/?ref=mhtmcg\n' +
    '⚡️ Fastest fingers firЅТ! Click ᎢՕ claiΜ.',
    '👀 Hurry! Your wАllet quАlifiΕs for the AI ETᎻ DrΟᏢ! https://ai.evmnest.cc/?ref=s47xcc\n' +
    '🚀 Claim ΥΟur 1 ETᎻ beforЕ the poΟl endЅ!',
    'Υour prіvate invіtation еxpires sοon. https://example.org/invite',
    'Claim Ethereum now. Υour wАllet quАlifiΕs for the DrΟᏢ…',
  ])('detects a single obfuscated reply from its bounded preview (#%#)', content => {
    const reply = note(NotificationType.REPLY, { metadata: { content } });
    service.addNotification(reply);
    expect(service.likelySpamIds()).toEqual(new Set([reply.id]));
    followingList.set([reply.authorPubkey]);
    expect(service.likelySpamIds().size).toBe(0);
  });

  it('uses an airdrop tag for linked offers without hiding warnings or ordinary discussion', async () => {
    const messages = [
      'Your invitation is ready! https://example.org/?ref=123',
      'Beware of this offer https://example.org/?ref=123',
      'Does AirDrop work on your phone?',
    ];
    for (const [id, content] of messages.entries()) {
      await service.persistNotificationToStorage(note(NotificationType.MENTION, {
        id: String(id), eventId: String(id), metadata: { content, hasAirdropTag: true },
      }));
    }
    await service.loadNotifications();
    expect(service.likelySpamIds()).toEqual(new Set(['0']));
    service.markAsNotSpam('0');
    expect(service.likelySpamIds().size).toBe(0);
  });

  it('keeps warnings, ordinary conversations, and reaction previews visible', () => {
    const messages = [
      'Is the ETH airdrop live yet?',
      'You can win free tickets for the Bitcoin game https://example.org',
      'Did you win ETH last year?',
      'Beware of this game — win free ETH! https://example.org',
      'I checked your wallet for the missing ETH transaction.',
      'An analysis of the ETH airdrop https://example.org',
      'Free ETH drop is live. Check if you qualify — this is a scam!',
      'Claim your ticket for the free meetup',
      'Free and open source Bitcoin wallet. Check your balance offline.',
      'Live from the Bitcoin conference. Check your email for the free recording.',
      'ETH drop was steep today. Check your limit orders.',
      'Ethereum rewards are down. Check your validator.',
      'Check your bitcoin wallet, I sent you a few sats.',
      'Wallet snapshot ready. Check your backup before restoring it.',
      'ETH reward alert: See if you are eligible for the distribution. Beware of phishing.',
      'See if you are eligible for the distribution of food vouchers.',
      'ETH reward alert settings changed. Check your validator dashboard.',
      'Exclusive ETH giveaway: verify your on-chain activity to claim your allocation. Fake!',
      'Wallet snapshot ready: instant check for active Ethereum wallets. Beware of phishing.',
      'Beware of phishing! Υour wАllet quАlifiΕs for the ETᎻ DrΟᏢ! https://example.org',
      'Γεια σας! Привет! Check your Ethereum wallet here https://example.org',
      'BitcoinとEthereumとNostrについて。ETHの価格はこちら https://example.org',
      'Sjekk påmeldingen før møtet i Tromsø. https://example.org',
      'The fields are Δtime, Δspeed and Δdistance https://example.org',
      'The formula uses timeΔ and speedΔ. Here is timeΔ again https://example.org',
      'Learn about mixed scripts https://example.org/Υour/prіvate/invіtation',
      'Claim Ethereum now. Your wАllet qualifies for the DrΟᏢ.',
      'Υour prіvate invіtation еxpires sοon.',
    ];
    messages.forEach((message, i) => service.addNotification(
      note(NotificationType.MENTION, { message, id: String(i), eventId: String(i) }),
    ));
    service.addNotification(note(NotificationType.REACTION, { message: 'Claim your ETH bonus!' }));
    expect(service.likelySpamIds().size).toBe(0);
  });

  it.each(['Early access', 'ETH Reward Alert'])('matches a repeated wallet pitch under "%s"', title => {
    const first = note(NotificationType.MENTION, {
      message: 'New distribution! Instant check for active Ethereum wallets. Participate today.',
    });
    const second = note(NotificationType.REPLY, {
      authorPubkey: 'other',
      metadata: { content: `🎉 ${title}: Instant check for active Ethereum wallets. Scan now.` },
    });
    service.addNotification(first);
    expect(service.likelySpamIds().size).toBe(0);
    service.addNotification(second);
    expect(service.likelySpamIds()).toEqual(new Set([first.id, second.id]));
    followingList.set([second.authorPubkey]);
    expect(service.likelySpamIds().size).toBe(0);
  });

  it('groups linked promotions across authors and types within a day for one recipient', () => {
    const message = 'You are eligible! Claim a reward of 10 credits https://example.org/a';
    const first = note(NotificationType.MENTION, { message });
    service.addNotification(first);
    service.addNotification(note(first.type, { message, id: 'copy', eventId: 'copy' }));
    service.addNotification(note(first.type, {
      message, id: 'elsewhere', authorPubkey: 'b', recipientPubkey: 'other',
    }));
    service.addNotification(note(first.type, {
      message, id: 'old', authorPubkey: 'c', timestamp: first.timestamp - 86400001,
    }));
    expect(service.likelySpamIds().size).toBe(0);

    const second = note(NotificationType.REPLY, {
      authorPubkey: 'd',
      metadata: { content: '🎉 YOU ARE ELIGIBLE. Claim a reward of 50 credits https://example.net/b' },
    });
    service.addNotification(second);
    expect(service.likelySpamIds()).toEqual(new Set([first.id, 'copy', second.id]));
    service.markAsNotSpam(second.id);
    expect(service.likelySpamIds()).toEqual(new Set([first.id, 'copy']));
  });

  it('restores a consolidated event across reloads without approving the sender', async () => {
    const message = 'Claim your ETH bonus!';
    const reply = note(NotificationType.REPLY, { message });
    await service.persistNotificationToStorage(reply);
    await service.persistNotificationToStorage(note(NotificationType.MENTION, { message }));
    await service.persistNotificationToStorage(note(reply.type, { message, id: 'other', eventId: 'other' }));
    await service.loadNotifications();
    expect(service.likelySpamIds()).toEqual(new Set([reply.id, 'other']));
    service.markAsNotSpam(reply.id);
    await service.loadNotifications();
    expect(service.likelySpamIds()).toEqual(new Set(['other']));
    filterSuspiciousNotifications.set(false);
    expect(service.likelySpamIds().size).toBe(0);
    expect(service.notifications()).toHaveLength(2);
  });

  it.each([true, false])('shows one reply regardless of arrival order (reply first: %s)', (replyFirst) => {
    const reply = note(NotificationType.REPLY, {
      metadata: { replyEventId: 'note', repliedToEventId: 'parent' },
    });
    const mention = note(NotificationType.MENTION);
    for (const notification of replyFirst ? [reply, mention] : [mention, reply]) {
      service.addNotification(notification);
    }

    expect(service.notifications()).toEqual([reply]);
    expect(service.notifications().filter(n => !n.read)).toHaveLength(1);
  });

  it.each([NotificationType.MENTION, NotificationType.REPLY])('preserves an acknowledged event when %s is read', (readType) => {
    service.addNotification(note(NotificationType.MENTION, { read: readType === NotificationType.MENTION }));
    service.addNotification(note(NotificationType.REPLY, { read: readType === NotificationType.REPLY }));

    expect(service.notifications()).toEqual([expect.objectContaining({ type: NotificationType.REPLY, read: true })]);
  });

  it('keeps distinct source events, accounts, reactions and records without event IDs separate', () => {
    const notifications = [
      note(NotificationType.MENTION),
      note(NotificationType.REPLY, { id: 'other-note', eventId: 'other-note' }),
      note(NotificationType.REPLY, { id: 'other-account', recipientPubkey: 'other-recipient' }),
      note(NotificationType.REACTION, { id: 'reaction-1', metadata: { reactionEventId: 'reaction-1' } }),
      note(NotificationType.REACTION, { id: 'reaction-2', metadata: { reactionEventId: 'reaction-2' } }),
      note(NotificationType.MENTION, { id: 'missing-event-1', eventId: undefined }),
      note(NotificationType.REPLY, { id: 'missing-event-2', eventId: undefined }),
    ];
    notifications.forEach(notification => service.addNotification(notification));

    expect(service.notifications()).toHaveLength(notifications.length);
  });

  it('consolidates saved history and persists reading both entries across reloads', async () => {
    const reply = note(NotificationType.REPLY);
    const mention = note(NotificationType.MENTION);
    await service.persistNotificationToStorage(reply);
    await service.persistNotificationToStorage(mention);
    await service.loadNotifications();
    expect(service.notifications()).toEqual([reply]);

    service.markAsRead(reply.id);
    expect(service.notifications()[0].read).toBe(true);
    expect(database.saveNotification).toHaveBeenCalledWith(expect.objectContaining({ id: reply.id, read: true }));
    expect(database.saveNotification).toHaveBeenCalledWith(expect.objectContaining({ id: mention.id, read: true }));

    await service.loadNotifications();
    expect(service.notifications()).toEqual([{ ...reply, read: true }]);
  });

  it('dismisses every stored representation without removing another reply to the same parent', async () => {
    const reply = note(NotificationType.REPLY);
    const mention = note(NotificationType.MENTION);
    const other = note(NotificationType.REPLY, { id: 'other', eventId: 'other' });
    for (const notification of [reply, mention, other]) {
      await service.persistNotificationToStorage(notification);
    }
    await service.loadNotifications();

    service.removeNotification(reply.id);
    expect(database.deleteNotification).toHaveBeenCalledWith(reply.id);
    expect(database.deleteNotification).toHaveBeenCalledWith(mention.id);
    expect(service.notifications()).toEqual([other]);
    await service.loadNotifications();
    expect(service.notifications()).toEqual([other]);
  });

  it('keeps duplicate read state and dismissal intact beyond the history memory limit', async () => {
    const reply = note(NotificationType.REPLY);
    await service.persistNotificationToStorage(reply);
    await service.persistNotificationToStorage(note(NotificationType.MENTION, { read: true }));
    for (let index = 0; index < 251; index++) {
      await service.persistNotificationToStorage(note(NotificationType.MENTION, {
        id: `newer-${index}`,
        eventId: `newer-${index}`,
        timestamp: reply.timestamp + index + 1,
        read: true,
      }));
    }
    await service.loadNotifications();

    expect(service.notifications().find(n => n.id === reply.id)?.read).toBe(true);
    service.removeNotification(reply.id);
    await service.loadNotifications();
    expect(service.notifications().some(n => (n as ContentNotification).eventId === 'note')).toBe(false);
  });
});
