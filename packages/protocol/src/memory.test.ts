import { expect, test } from 'bun:test';
import { z } from 'zod';
import {
  CardDecisionRequest,
  CardItemEdit,
  ConversationEvent,
  DecideResult,
  IDLE_LIVE,
  ListEvent,
  MAX_CARD_ITEMS,
  MemoryCard,
  MemoryItem,
  MemoryView,
  PersonChange,
  PersonChangeResult,
  PROTOCOL_VERSION,
  SCRIPTED_MODEL,
  Topic,
  UndoResult,
} from './index.ts';

const card = {
  id: 'c_1',
  conversationId: 'conversation-1',
  toolCallId: 'call-1',
  revision: 2,
  kind: 'tidy-up',
  makesRoomFor: 'item-1',
  webPage: true,
  sensitive: false,
  flaggedByAlex: false,
  status: 'open',
  items: [
    { itemId: 'item-1', kind: 'add', text: 'Prefers short replies.', topics: ['preferences'] },
    {
      itemId: 'item-2',
      kind: 'change',
      memoryId: 'm_1',
      memoryVersion: 1,
      mergedFrom: ['m_2'],
      oldText: 'Prefers French.',
      text: 'Prefers replies in French.',
      topics: ['preferences'],
    },
  ],
} satisfies MemoryCard;

test('memory card and line events preserve their anchors and discriminated fields', () => {
  const event = { type: 'memory.card', card } satisfies ConversationEvent;
  expect(ConversationEvent.parse(event)).toEqual(event);
  expect(
    ConversationEvent.safeParse({ ...event, card: { ...card, status: 'pending' } }).success,
  ).toBe(false);
  expect(
    ConversationEvent.safeParse({
      ...event,
      card: { ...card, items: Array.from({ length: MAX_CARD_ITEMS + 1 }, () => card.items[0]) },
    }).success,
  ).toBe(false);
  const auto = {
    kind: 'auto',
    action: 'add',
    id: 'line-1',
    toolCallId: 'call-1',
    memoryId: 'm_1',
    state: 'saved',
  } as const;
  const changed = {
    kind: 'changed',
    id: 'line-2',
    requestId: 'request-2',
    added: 1,
    changed: 2,
    forgotten: 0,
  } as const;
  for (const line of [auto, changed]) {
    expect(ConversationEvent.parse({ type: 'memory.line', line })).toEqual({
      type: 'memory.line',
      line,
    });
  }
  expect(
    ConversationEvent.safeParse({ type: 'memory.line', line: { ...changed, requestId: undefined } })
      .success,
  ).toBe(false);
  const memory = { type: 'memory', revision: 3, count: 2 } satisfies ListEvent;
  expect(ListEvent.parse(memory)).toEqual(memory);
  expect(ListEvent.safeParse({ ...memory, count: -1 }).success).toBe(false);
});

test('protocol 11 snapshots remain readable by v10 parsers and new event kinds are ignored', () => {
  expect(PROTOCOL_VERSION).toBe(11);
  const v10Conversation = z.discriminatedUnion('type', [
    ConversationEvent.options[0].omit({ memoryCards: true, memoryLines: true }),
    ...ConversationEvent.options
      .slice(1)
      .filter((option) => !option.shape.type.value.startsWith('memory.')),
  ]);
  const v10List = z.discriminatedUnion('type', [
    ListEvent.options[0].omit({ memory: true, protocolVersion: true }),
    ...ListEvent.options.slice(1).filter((option) => option.shape.type.value !== 'memory'),
  ]);
  const conversation = {
    id: 'conversation-1',
    title: 'An example',
    model: SCRIPTED_MODEL,
    status: 'idle',
    createdAt: '2026-11-30T00:00:00Z',
    lastActiveAt: '2026-11-30T00:00:00Z',
    preview: null,
  } as const;
  const snapshot = {
    type: 'snapshot',
    protocolVersion: PROTOCOL_VERSION,
    conversation,
    items: [],
    hasEarlier: false,
    live: IDLE_LIVE,
    queued: [],
    pendingApprovals: [],
    sandbox: null,
  } satisfies z.input<typeof v10Conversation>;
  expect(v10Conversation.parse({ ...snapshot, memoryCards: [card], memoryLines: [] })).toEqual(
    snapshot,
  );
  expect(
    v10List.parse({
      type: 'snapshot',
      protocolVersion: PROTOCOL_VERSION,
      conversations: [conversation],
      memory: { revision: 0, count: 0 },
    }),
  ).toEqual({ type: 'snapshot', conversations: [conversation] });
  const line = {
    kind: 'changed',
    id: 'line-1',
    requestId: 'request-1',
    added: 1,
    changed: 0,
    forgotten: 0,
  };
  expect(v10Conversation.safeParse({ type: 'memory.card', card }).success).toBe(false);
  expect(v10Conversation.safeParse({ type: 'memory.line', line }).success).toBe(false);
  expect(v10List.safeParse({ type: 'memory', revision: 1, count: 1 }).success).toBe(false);
  expect(ConversationEvent.safeParse({ type: 'future.event' }).success).toBe(false);
  expect(ListEvent.safeParse({ type: 'future.event' }).success).toBe(false);
});

test('card decisions cap edits and decided cards reject text', () => {
  expect(MAX_CARD_ITEMS).toBe(20);
  const edit = { itemId: 'item-1', include: true };
  const items = Array.from({ length: MAX_CARD_ITEMS }, () => edit);
  const decision = { revision: card.revision, accept: true, items };
  expect(CardDecisionRequest.parse(decision)).toEqual(decision);
  expect(CardDecisionRequest.safeParse({ ...decision, items: [...items, edit] }).success).toBe(
    false,
  );

  const trimmed = {
    ...card,
    status: 'declined',
    items: [{ itemId: 'item-1', kind: 'change' }],
  } satisfies MemoryCard;
  expect(MemoryCard.parse(trimmed)).toEqual(trimmed);
  expect(MemoryCard.safeParse({ ...trimmed, reason: 'A reason' }).success).toBe(false);
  for (const field of ['oldText', 'text']) {
    const withText = { ...trimmed, items: [{ ...trimmed.items[0], [field]: 'Some text' }] };
    expect(MemoryCard.safeParse(withText).success).toBe(false);
  }
});

test('memory views and decisions validate items, versions and fixed result codes', () => {
  const topic = {
    id: 'preferences',
    name: 'Preferences',
    description: 'What you prefer',
    sensitive: false,
    sort: 1,
  };
  const item = {
    id: 'm_1',
    text: 'Prefers short replies.',
    version: 1,
    topics: [topic.id],
    source: 'Added by you',
    createdAt: '2026-11-30T00:00:00Z',
    updatedAt: '2026-11-30T00:00:00Z',
  };
  expect(Topic.parse(topic)).toEqual(topic);
  expect(MemoryView.parse({ revision: 1, items: [item] })).toEqual({ revision: 1, items: [item] });
  expect(MemoryItem.safeParse({ ...item, version: 0 }).success).toBe(false);
  const change = {
    kind: 'change',
    memoryId: item.id,
    expectedVersion: item.version,
    text: item.text,
  } satisfies PersonChange;
  expect(PersonChange.parse(change)).toEqual(change);
  expect(PersonChange.safeParse({ ...change, expectedVersion: undefined }).success).toBe(false);
  const edit = { itemId: 'item-2', include: false };
  expect(CardItemEdit.parse(edit)).toEqual(edit);
  expect(DecideResult.parse({ conflict: true, card })).toEqual({ conflict: true, card });
  expect(DecideResult.parse({ ok: true, card })).toEqual({ ok: true, card });
  expect(PersonChangeResult.parse({ ok: true, item })).toEqual({ ok: true, item });
  expect(PersonChangeResult.parse({ conflict: true, current: item })).toEqual({
    conflict: true,
    current: item,
  });
  const duplicate = { refused: 'already_saved', memoryId: item.id } satisfies PersonChangeResult;
  expect(PersonChangeResult.parse(duplicate)).toEqual(duplicate);
  expect(PersonChangeResult.safeParse({ refused: 'already_saved' }).success).toBe(false);
  expect(PersonChangeResult.parse({ refused: 'too_short' })).toEqual({ refused: 'too_short' });
  expect(UndoResult.parse({ ok: true })).toEqual({ ok: true });
  expect(UndoResult.parse({ refused: 'no_longer_exists' })).toEqual({
    refused: 'no_longer_exists',
  });
  expect(UndoResult.safeParse({ refused: 'some prose' }).success).toBe(false);
});
