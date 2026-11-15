type SearchableConversation = { title: string; preview: string | null };
type ActiveConversation = { lastActiveAt: string };
export type ConversationGroupLabel = 'Today' | 'Yesterday' | 'This week' | 'Older';
export type ConversationGroup<T> = { label: ConversationGroupLabel; conversations: T[] };

/** Literal, case-insensitive title/preview search; preserves server ordering. */
export function filterConversations<T extends SearchableConversation>(
  conversations: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  return conversations.filter(
    ({ title, preview }) =>
      title.toLowerCase().includes(needle) || (preview ?? '').toLowerCase().includes(needle),
  );
}

/** Local calendar groups, Monday-start week; Yesterday takes priority over week. */
export function groupConversations<T extends ActiveConversation>(
  conversations: readonly T[],
  now: Date = new Date(),
): ConversationGroup<T>[] {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const week = new Date(today);
  week.setDate(week.getDate() - ((week.getDay() + 6) % 7));
  const groups: [
    ConversationGroup<T>,
    ConversationGroup<T>,
    ConversationGroup<T>,
    ConversationGroup<T>,
  ] = [
    { label: 'Today', conversations: [] },
    { label: 'Yesterday', conversations: [] },
    { label: 'This week', conversations: [] },
    { label: 'Older', conversations: [] },
  ];
  for (const conversation of conversations) {
    const time = new Date(conversation.lastActiveAt).getTime();
    // Future activity (clock skew) belongs to Today; invalid timestamps to Older.
    const index = time >= +today ? 0 : time >= +yesterday ? 1 : time >= +week ? 2 : 3;
    groups[index].conversations.push(conversation);
  }
  return groups.filter((group) => group.conversations.length > 0);
}

type SearchShortcutEvent = {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  repeat?: boolean;
};

/** Global shortcut, including from the composer; caller prevents default and focuses search. */
export function isConversationSearchShortcut(event: SearchShortcutEvent): boolean {
  return (
    event.key.toLowerCase() === 'k' &&
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    !event.isComposing &&
    !event.defaultPrevented &&
    !event.repeat
  );
}
