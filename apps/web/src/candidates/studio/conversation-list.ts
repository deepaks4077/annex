type SearchableConversation = { title: string; preview: string | null };
type GroupedConversation = {
  lastActiveAt: string;
  needsApproval?: boolean | undefined;
  status: 'idle' | 'working' | 'cant-open';
};
export type ConversationGroupLabel = 'Needs you' | 'Working' | 'Recent';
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

/** Which group a conversation is in. An approval waiting wins over a running answer. */
export function conversationGroup(conversation: GroupedConversation): ConversationGroupLabel {
  if (conversation.needsApproval) return 'Needs you';
  return conversation.status === 'working' ? 'Working' : 'Recent';
}

/**
 * Groups by what needs attention (IN3): Needs you, then Working, then Recent. Each
 * group is newest first; equal or invalid times keep their input order. Empty groups are left out.
 */
export function groupConversations<T extends GroupedConversation>(
  conversations: readonly T[],
): ConversationGroup<T>[] {
  const time = (conversation: T) => {
    const value = Date.parse(conversation.lastActiveAt);
    return Number.isNaN(value) ? -Infinity : value;
  };
  const groups: ConversationGroup<T>[] = [
    { label: 'Needs you', conversations: [] },
    { label: 'Working', conversations: [] },
    { label: 'Recent', conversations: [] },
  ];
  for (const conversation of conversations)
    groups
      .find((group) => group.label === conversationGroup(conversation))
      ?.conversations.push(conversation);
  for (const group of groups)
    group.conversations.sort((a, b) => (time(a) === time(b) ? 0 : time(b) > time(a) ? 1 : -1));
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
