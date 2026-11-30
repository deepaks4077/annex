import { describe, expect, test } from 'bun:test';
import {
  conversationGroup,
  filterConversations,
  groupConversations,
  isConversationSearchShortcut,
} from '../src/candidates/studio/conversation-list.ts';

type Row = {
  id: string;
  lastActiveAt: string;
  status: 'idle' | 'working' | 'cant-open';
  needsApproval?: boolean;
};
const row = (id: string, minute: number, extra: Partial<Row> = {}): Row => ({
  id,
  lastActiveAt: new Date(2026, 10, 30, 14, minute).toISOString(),
  status: 'idle',
  ...extra,
});
const labels = (rows: readonly Row[]) =>
  groupConversations(rows).map((group) => [group.label, group.conversations.map(({ id }) => id)]);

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

describe('Inset groups: Needs you, Working, Recent (ui-inset.md IN3)', () => {
  test('a waiting approval is Needs you, a running answer is Working, everything else Recent', () => {
    expect(conversationGroup(row('a', 0, { needsApproval: true }))).toBe('Needs you');
    expect(conversationGroup(row('b', 0, { status: 'working' }))).toBe('Working');
    expect(conversationGroup(row('c', 0))).toBe('Recent');
    expect(conversationGroup(row('d', 0, { needsApproval: false }))).toBe('Recent');
    // A conversation that can't open is not working: it stays in Recent, with its own dot.
    expect(conversationGroup(row('e', 0, { status: 'cant-open' }))).toBe('Recent');
    // A run waiting for your approval is still "working" on the server; it needs you first.
    expect(conversationGroup(row('f', 0, { status: 'working', needsApproval: true }))).toBe(
      'Needs you',
    );
  });

  test('groups come in a fixed order, newest first inside each, and empty groups are left out', () => {
    const rows = [
      row('old-idle', 1),
      row('new-working', 9, { status: 'working' }),
      row('new-idle', 8),
      row('waiting', 2, { needsApproval: true }),
      row('old-working', 3, { status: 'working' }),
    ];
    expect(labels(rows)).toEqual([
      ['Needs you', ['waiting']],
      ['Working', ['new-working', 'old-working']],
      ['Recent', ['new-idle', 'old-idle']],
    ]);
    expect(labels([row('only', 1)])).toEqual([['Recent', ['only']]]);
    expect(groupConversations([])).toEqual([]);
  });

  test('a conversation moves to Working when its approval is decided, then to Recent when the run ends', () => {
    const other = row('other', 5);
    const waiting = row('task', 1, { status: 'working', needsApproval: true });
    expect(labels([other, waiting])).toEqual([
      ['Needs you', ['task']],
      ['Recent', ['other']],
    ]);
    // Approved (or declined): the server clears needsApproval while the run goes on.
    const decided = { ...waiting, needsApproval: false };
    expect(labels([other, decided])).toEqual([
      ['Working', ['task']],
      ['Recent', ['other']],
    ]);
    // The run ends: the answer is saved, so it is also the newest conversation.
    const finished = {
      ...decided,
      status: 'idle' as const,
      lastActiveAt: row('x', 9).lastActiveAt,
    };
    expect(labels([other, finished])).toEqual([['Recent', ['task', 'other']]]);
  });

  test('a run that starts moves a Recent conversation to Working, and Stop moves it back', () => {
    const idle = row('task', 1);
    expect(labels([idle])).toEqual([['Recent', ['task']]]);
    expect(labels([{ ...idle, status: 'working' }])).toEqual([['Working', ['task']]]);
    expect(labels([{ ...idle, status: 'idle' }])).toEqual([['Recent', ['task']]]);
  });

  test('keeps the input objects, does not change the input, and puts invalid times last', () => {
    const rows = [row('a', 1), row('b', 2), { ...row('bad', 3), lastActiveAt: 'invalid' }];
    const groups = groupConversations(rows);
    expect(groups[0]?.conversations.map(({ id }) => id)).toEqual(['b', 'a', 'bad']);
    expect(groups[0]?.conversations[1]).toBe(rows[0]);
    expect(rows.map(({ id }) => id)).toEqual(['a', 'b', 'bad']);
  });

  test('equal times keep the order they came in', () => {
    const same = [row('first', 4), row('second', 4), row('third', 4)];
    expect(labels(same)).toEqual([['Recent', ['first', 'second', 'third']]]);
  });
});
