import { AppNotification } from '../types';

/**
 * Merges Firestore and API notification lists without duplicates, giving Firestore
 * state precedence while preserving read state, then sorts newest-first.
 */
export function mergeAndSortNotifications(
  firestoreNotifications: AppNotification[],
  apiNotifications: AppNotification[]
): AppNotification[] {
  const mergedMap = new Map<string, AppNotification>();

  for (const n of firestoreNotifications || []) {
    if (!n?.id) continue;
    mergedMap.set(n.id, n);
  }

  for (const n of apiNotifications || []) {
    if (!n?.id) continue;
    if (!mergedMap.has(n.id)) {
      mergedMap.set(n.id, n);
    }
  }

  return Array.from(mergedMap.values()).sort(
    (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
  );
}
