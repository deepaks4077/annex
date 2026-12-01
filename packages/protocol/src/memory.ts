import { z } from 'zod';

export const TopicId = z.string();
export type TopicId = z.infer<typeof TopicId>;

export const Topic = z.object({
  id: TopicId,
  name: z.string(),
  description: z.string(),
  sensitive: z.boolean(),
  sort: z.number(),
});
export type Topic = z.infer<typeof Topic>;

export const SourceLabel = z.string();
export type SourceLabel = z.infer<typeof SourceLabel>;

const revision = z.number().int().nonnegative();
const count = z.number().int().nonnegative();
const version = z.number().int().positive();

export const MemoryItem = z.object({
  id: z.string(),
  text: z.string(),
  version,
  topics: z.array(TopicId),
  source: SourceLabel,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MemoryItem = z.infer<typeof MemoryItem>;

export const MemoryCount = z.object({ revision, count });
export type MemoryCount = z.infer<typeof MemoryCount>;

export const MemoryView = z.object({ revision, items: z.array(MemoryItem) });
export type MemoryView = z.infer<typeof MemoryView>;

export const MemoryCardItem = z.object({
  itemId: z.string(),
  kind: z.enum(['add', 'change', 'forget']),
  memoryId: z.string().optional(),
  memoryVersion: version.optional(),
  mergedFrom: z.array(z.string()).optional(),
  oldText: z.string().optional(),
  text: z.string().optional(),
  topics: z.array(TopicId).optional(),
});
export type MemoryCardItem = z.infer<typeof MemoryCardItem>;

export const MAX_CARD_ITEMS = 20;

export const MemoryCard = z
  .object({
    id: z.string(),
    conversationId: z.string(),
    toolCallId: z.string(),
    revision,
    kind: z.enum(['single', 'tidy-up']),
    makesRoomFor: z.string().optional(),
    webPage: z.boolean(),
    sensitive: z.boolean(),
    flaggedByAlex: z.boolean(),
    reason: z.string().optional(),
    status: z.enum(['open', 'accepted', 'declined', 'gone', 'closed']),
    items: z.array(MemoryCardItem).max(MAX_CARD_ITEMS),
  })
  .refine(
    (card) =>
      card.status === 'open' ||
      (card.reason === undefined &&
        card.items.every((item) => item.oldText === undefined && item.text === undefined)),
    'Decided memory cards cannot contain text.',
  );
export type MemoryCard = z.infer<typeof MemoryCard>;

export const CardItemEdit = z.object({
  itemId: z.string(),
  include: z.boolean(),
  text: z.string().optional(),
  topics: z.array(TopicId).optional(),
});
export type CardItemEdit = z.infer<typeof CardItemEdit>;

export const CardDecisionRequest = z.object({
  revision,
  accept: z.boolean(),
  items: z.array(CardItemEdit).max(MAX_CARD_ITEMS).optional(),
});
export type CardDecisionRequest = z.infer<typeof CardDecisionRequest>;

export const RefusalCode = z.enum([
  'memory_off',
  'looks_like_secret',
  'too_short',
  'too_long',
  'unknown_topic',
  'unknown_memory',
  'no_longer_exists',
  'no_change',
  'memory_full',
  'still_too_full',
  'too_many_open_cards',
  'card_too_large',
  'bad_input',
  'conversation_gone',
  'already_saved',
  'not_handed_off',
]);
export type RefusalCode = z.infer<typeof RefusalCode>;

const Refused = z.object({ refused: RefusalCode });

export const DecideResult = z.union([
  z.object({ ok: z.literal(true), card: MemoryCard }),
  z.object({ conflict: z.literal(true), card: MemoryCard }),
  Refused,
]);
export type DecideResult = z.infer<typeof DecideResult>;

export const PersonChange = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('add'), text: z.string(), topics: z.array(TopicId) }),
  z.object({
    kind: z.literal('change'),
    memoryId: z.string(),
    expectedVersion: version,
    text: z.string().optional(),
    topics: z.array(TopicId).optional(),
  }),
  z.object({
    kind: z.literal('forget'),
    memoryId: z.string(),
    expectedVersion: version,
  }),
]);
export type PersonChange = z.infer<typeof PersonChange>;

export const PersonChangeResult = z.union([
  z.object({ ok: z.literal(true), item: MemoryItem.optional() }),
  z.object({ conflict: z.literal(true), current: MemoryItem.optional() }),
  z.object({ refused: z.literal('already_saved'), memoryId: z.string() }),
  z.object({ refused: RefusalCode.exclude(['already_saved']) }),
]);
export type PersonChangeResult = z.infer<typeof PersonChangeResult>;

export const UndoResult = z.union([z.object({ ok: z.literal(true) }), Refused]);
export type UndoResult = z.infer<typeof UndoResult>;

export const MemoryLine = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('auto'),
    action: z.enum(['add', 'change', 'forget']),
    id: z.string(),
    toolCallId: z.string(),
    memoryId: z.string(),
    state: z.enum(['saved', 'undone', 'expired']),
    undoId: z.string().optional(),
    undoUntil: z.string().optional(),
    text: z.string().optional(),
  }),
  z.object({
    kind: z.literal('changed'),
    id: z.string(),
    requestId: z.string(),
    added: count,
    changed: count,
    forgotten: count,
  }),
]);
export type MemoryLine = z.infer<typeof MemoryLine>;
