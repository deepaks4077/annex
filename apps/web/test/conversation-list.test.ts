import { describe, expect, test } from 'bun:test';
import {
  filterConversations,
  groupConversations,
  isConversationSearchShortcut,
} from '../src/candidates/studio/conversation-list.ts';

const at = (id: string, year: number, month: number, day: number, hour = 0, minute = 0) => ({
  id,
  lastActiveAt: new Date(year, month - 1, day, hour, minute).toISOString(),
});

describe('Paper conversation search', () => {
  const conversations = [
    { id: 'a', title: 'Receipts', preview: null },
    { id: 'b', title: 'Trip', preview: 'Find RECEIPTS from Paris' },
    { id: 'c', title: 'Literal [text]', preview: '' },
  ] as const;
  test('matches title or preview ignoring case and surrounding query whitespace', () => {
    expect(filterConversations(conversations, ' rEcEiPtS ')).toEqual(conversations.slice(0, 2));
    expect(filterConversations(conversations, 'paris')).toEqual([conversations[1]]);
  });
  test('handles blank, unmatched, and literal punctuation searches without mutation', () => {
    expect(filterConversations(conversations, '  ')).toEqual([...conversations]);
    expect(filterConversations(conversations, 'missing')).toEqual([]);
    expect(filterConversations(conversations, '[text]')).toEqual([conversations[2]]);
    expect(conversations.map(({ id }) => id)).toEqual(['a', 'b', 'c']);
  });
  test('Cmd+K and Ctrl+K work and unrelated or consumed events do not', () => {
    const key = { key: 'k', metaKey: true, ctrlKey: false };
    expect(isConversationSearchShortcut(key)).toBe(true);
    expect(isConversationSearchShortcut({ ...key, key: 'K', metaKey: false, ctrlKey: true })).toBe(
      true,
    );
    expect(isConversationSearchShortcut({ ...key, metaKey: false })).toBe(false);
    expect(isConversationSearchShortcut({ ...key, key: 'Escape' })).toBe(false);
    for (const flag of ['altKey', 'shiftKey', 'isComposing', 'defaultPrevented', 'repeat']) {
      expect(isConversationSearchShortcut({ ...key, [flag]: true })).toBe(false);
    }
  });
});

describe('Paper local calendar groups', () => {
  test('midnight changes groups, without waiting for 24 elapsed hours', () => {
    const items = [at('late', 2026, 11, 11, 23, 59), at('midnight', 2026, 11, 12)] as const;
    expect(groupConversations(items, new Date(2026, 10, 12, 0, 1))).toEqual([
      { label: 'Today', conversations: [items[1]] },
      { label: 'Yesterday', conversations: [items[0]] },
    ]);
    expect(groupConversations([items[0]], new Date(2026, 10, 11, 23, 59))[0]?.label).toBe('Today');
  });
  test('Monday is the week boundary, while Yesterday has priority', () => {
    const sunday = at('sunday', 2026, 11, 8, 23, 59);
    const monday = at('monday', 2026, 11, 9);
    const tuesday = at('tuesday', 2026, 11, 10);
    expect(groupConversations([sunday, monday, tuesday], new Date(2026, 10, 11))).toEqual([
      { label: 'Yesterday', conversations: [tuesday] },
      { label: 'This week', conversations: [monday] },
      { label: 'Older', conversations: [sunday] },
    ]);
    expect(groupConversations([sunday], new Date(2026, 10, 9))[0]?.label).toBe('Yesterday');
    expect(groupConversations([sunday], new Date(2026, 10, 10))[0]?.label).toBe('Older');
  });
  test('year and month rollover use local dates', () => {
    const lastYear = at('last-year', 2025, 12, 31, 23, 59);
    expect(groupConversations([lastYear], new Date(2026, 0, 1))[0]?.label).toBe('Yesterday');
    const lastMonth = at('last-month', 2026, 10, 31, 23, 59);
    expect(groupConversations([lastMonth], new Date(2026, 10, 1))[0]?.label).toBe('Yesterday');
  });
  test('DST transition days use calendar midnights rather than 24-hour subtraction', () => {
    // Run this file with TZ=America/New_York as well as UTC to exercise DST.
    for (const [month, day] of [
      [3, 8],
      [11, 1],
    ] as const) {
      const yesterday = at('previous-midnight', 2026, month, day);
      expect(
        groupConversations([yesterday], new Date(2026, month - 1, day + 1, 0, 1))[0]?.label,
      ).toBe('Yesterday');
    }
  });
  test('omits empty groups, retains input order and references, and tolerates invalid times', () => {
    const items = [at('b', 2026, 11, 12, 9), at('a', 2026, 11, 12, 8)];
    const groups = groupConversations(items, new Date(2026, 10, 12, 10));
    expect(groups).toEqual([{ label: 'Today', conversations: items }]);
    expect(groups[0]?.conversations[0]).toBe(items[0]);
    expect(items.map(({ id }) => id)).toEqual(['b', 'a']);
    expect(groupConversations([])).toEqual([]);
    expect(groupConversations([{ lastActiveAt: 'invalid' }])[0]?.label).toBe('Older');
  });
});
