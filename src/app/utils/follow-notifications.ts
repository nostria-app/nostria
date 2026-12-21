import { ContentNotification, Notification, NotificationType } from '../services/database.service';

export interface ActivityRow extends Notification {
  follows?: {
    events: ContentNotification[];
    avatars: ContentNotification[];
    count: number;
  };
}

function isFollow(notification: Notification): notification is ContentNotification {
  return notification.type === NotificationType.NEW_FOLLOWER
    && 'authorPubkey' in notification && !!notification.authorPubkey;
}

export function countActivityRows(notifications: Notification[]): number {
  const recipients = new Set<string>();
  let count = 0;
  for (const notification of notifications) {
    if (isFollow(notification)) recipients.add(notification.recipientPubkey ?? '');
    else count++;
  }
  return count + recipients.size;
}

// Group only after applying visibility filters. Keep source events for paging and row actions.
export function groupFollowNotifications(notifications: Notification[]): ActivityRow[] {
  const rows: ActivityRow[] = [];
  const groups = new Map<string, { row: ActivityRow; authors: Set<string> }>();
  for (const notification of notifications) {
    if (!isFollow(notification)) {
      rows.push(notification);
      continue;
    }

    const recipient = notification.recipientPubkey ?? '';
    let group = groups.get(recipient);
    if (!group) {
      const row: ActivityRow = { ...notification, message: undefined };
      group = { row, authors: new Set() };
      groups.set(recipient, group);
      rows.push(row);
    }

    const { row, authors } = group;
    const follows = row.follows ??= { events: [], avatars: [], count: 0 };
    follows.events.push(notification);
    row.read &&= notification.read;
    if (!authors.has(notification.authorPubkey)) {
      authors.add(notification.authorPubkey);
      follows.count++;
      if (follows.avatars.length < 3) follows.avatars.push(notification);
    }
  }
  return rows;
}
