import { randomBytes } from 'node:crypto';
import {
  MAX_CARD_ITEMS,
  type MemoryCardItem,
  type MemoryItem,
  type MemoryLimits,
  type Topic,
  type TopicId,
} from '@alexagent/protocol';
import { z } from 'zod';
import { countCodePoints } from './estimate.ts';
import type { ProposeResult } from './types.ts';

const topicIds = z.array(z.string());
const writeInput = z.object({
  changes: z.array(
    z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('add'),
        text: z.string(),
        topics: topicIds,
        memoryId: z.never().optional(),
        merges: z.never().optional(),
      }),
      z.object({
        kind: z.literal('change'),
        memoryId: z.string().min(1),
        text: z.string(),
        topics: topicIds.optional(),
        merges: z.array(z.string().min(1)).min(1).optional(),
      }),
      z.object({
        kind: z.literal('forget'),
        memoryId: z.string().min(1),
        text: z.never().optional(),
        topics: z.never().optional(),
        merges: z.never().optional(),
      }),
    ]),
  ),
  makesRoomFor: z.number().int().nonnegative().optional(),
  askFirst: z.boolean().optional(),
  reason: z.string().optional(),
});

const badInput = { refused: 'bad_input' } as const;
type TextRefusal = 'bad_input' | 'too_short' | 'too_long' | 'looks_like_secret' | 'unknown_topic';
type ValidatedText = { text: string; topics: TopicId[] } | { refused: TextRefusal };

export function hasUnpairedSurrogate(text: string): boolean {
  // With Unicode matching, this finds only surrogates outside valid pairs.
  return /[\uD800-\uDFFF]/u.test(text);
}

export function validateText(
  rawText: string,
  topics: TopicId[],
  catalog: readonly Topic[],
  limits: MemoryLimits,
  isSecret: (text: string) => boolean,
): ValidatedText {
  const text = rawText.trim();
  if (hasUnpairedSurrogate(text)) return badInput;
  const length = countCodePoints(text);
  if (length < limits.itemMinChars) return { refused: 'too_short' };
  if (length > limits.itemMaxChars) return { refused: 'too_long' };
  if (isSecret(text)) return { refused: 'looks_like_secret' };
  if (!topics.length || topics.length > limits.maxTopics || new Set(topics).size !== topics.length)
    return badInput;
  if (topics.some((id) => !catalog.some((topic) => topic.id === id)))
    return { refused: 'unknown_topic' };
  return { text, topics };
}

const normalized = (value: string) => value.trim().replace(/\s+/gu, ' ').toLowerCase();

export function duplicateOf(text: string, items: readonly MemoryItem[]): MemoryItem | undefined {
  const key = normalized(text);
  return items.find((item) => normalized(item.text) === key);
}

export function newId(prefix: 'm' | 'c' | 'l'): string {
  return `${prefix}_${randomBytes(prefix === 'm' ? 6 : 12).toString('base64url')}`;
}

type ExpandedWrite = {
  items: MemoryCardItem[];
  inheritedTopics: ReadonlySet<string>;
  makesRoomFor: string | undefined;
  askFirst: boolean;
  reason: string | undefined;
  tidy: boolean;
  stale: boolean;
};

export function expandWrite(
  raw: unknown,
  memories: ReadonlyMap<string, MemoryItem>,
  known: Readonly<Record<string, number>>,
  validate: (text: string, topics: TopicId[]) => ValidatedText,
  isSecret: (text: string) => boolean,
): ExpandedWrite | Extract<ProposeResult, { refused: string }> {
  const parsed = writeInput.safeParse(raw);
  if (!parsed.success || !parsed.data.changes.length) return badInput;
  const { changes, reason, makesRoomFor, askFirst } = parsed.data;
  const expanded: typeof changes = [];
  for (const item of changes) {
    expanded.push(item);
    for (const id of item.merges ?? []) expanded.push({ kind: 'forget', memoryId: id });
  }
  const roomTarget = makesRoomFor === undefined ? undefined : changes[makesRoomFor];
  if (makesRoomFor !== undefined && (!roomTarget || expanded.length === 1)) return badInput;

  const remaining = expanded.filter((item) => {
    if (item.kind !== 'change' || item.merges !== undefined || !Object.hasOwn(known, item.memoryId))
      return true;
    const current = memories.get(item.memoryId);
    if (!current || item.text.trim() !== current.text) return true;
    return (
      item.topics !== undefined &&
      (item.topics.length !== current.topics.length ||
        item.topics.some((topic, index) => topic !== current.topics[index]))
    );
  });
  if (!remaining.length) return { refused: 'no_change' };
  if (remaining.length > MAX_CARD_ITEMS) return { refused: 'card_too_large' };
  const tidy = remaining.length > 1;
  const roomIndex = roomTarget === undefined ? -1 : remaining.indexOf(roomTarget);

  const targets = new Set<string>();
  for (const { memoryId } of remaining) {
    if (memoryId === undefined) continue;
    if (targets.has(memoryId)) return badInput;
    targets.add(memoryId);
  }
  if (reason !== undefined) {
    if (hasUnpairedSurrogate(reason)) return badInput;
    if (countCodePoints(reason) > 120) return { refused: 'too_long' };
    if (isSecret(reason)) return { refused: 'looks_like_secret' };
  }

  const items: MemoryCardItem[] = [];
  const inheritedTopics = new Set<string>();
  let stale = false;
  for (const [position, item] of remaining.entries()) {
    const itemId = cardItemId(position);
    if (item.kind === 'add') {
      const content = validate(item.text, item.topics);
      if ('refused' in content) return content;
      items.push({ kind: 'add', itemId, ...content });
      continue;
    }
    const memoryId = item.memoryId;
    if (!Object.hasOwn(known, memoryId)) return { refused: 'unknown_memory' };
    const current = memories.get(memoryId);
    if (!current) return { refused: 'no_longer_exists' };
    const memoryVersion = current.version;
    stale ||= known[memoryId] !== memoryVersion;
    const target = { itemId, memoryId, memoryVersion, oldText: current.text };
    if (item.kind === 'forget') {
      inheritedTopics.add(itemId);
      items.push({ kind: 'forget', ...target, topics: current.topics });
      continue;
    }
    const content = validate(item.text, item.topics ?? current.topics);
    if ('refused' in content) return content;
    if (item.topics === undefined) inheritedTopics.add(itemId);
    items.push({ kind: 'change', ...target, ...content, mergedFrom: item.merges });
  }
  return {
    items,
    inheritedTopics,
    makesRoomFor: tidy && roomIndex >= 0 ? cardItemId(roomIndex) : undefined,
    askFirst: askFirst === true,
    reason,
    tidy,
    stale,
  };
}

function cardItemId(position: number): string {
  return `i_${position + 1}`;
}

export function touchesSensitiveTopic(
  items: readonly MemoryCardItem[],
  memories: ReadonlyMap<string, MemoryItem>,
  catalog: readonly Topic[],
): boolean {
  const sensitive = new Set(catalog.filter((topic) => topic.sensitive).map((topic) => topic.id));
  return items.some(
    ({ memoryId, topics }) =>
      topics?.some((id) => sensitive.has(id)) ||
      (memoryId !== undefined && memories.get(memoryId)?.topics.some((id) => sensitive.has(id))),
  );
}

export type PlannedChange =
  | { kind: 'add'; item: MemoryItem; edited: boolean }
  | { kind: 'change'; item: MemoryItem; before: MemoryItem; edited: boolean }
  | { kind: 'forget'; before: MemoryItem };

export function planWrite(
  items: readonly MemoryCardItem[],
  memories: ReadonlyMap<string, MemoryItem>,
  at: string,
  nextId: () => string,
  edited: ReadonlySet<string> = new Set(),
):
  | { changes: PlannedChange[]; items: MemoryItem[] }
  | { refused: 'already_saved'; memoryId: string }
  | { refused: 'bad_input' } {
  const result = new Map(memories);
  const changes: PlannedChange[] = [];
  const existing = [...memories.values()];
  const addedTexts = new Set<string>();
  for (const draft of items) {
    const before = draft.memoryId === undefined ? undefined : memories.get(draft.memoryId);
    if (draft.kind === 'forget') {
      if (!before) return badInput;
      result.delete(before.id);
      changes.push({ kind: 'forget', before });
      continue;
    }
    if (draft.text === undefined || draft.topics === undefined) return badInput;
    if (draft.kind === 'change' && !before) return badInput;
    if (draft.kind === 'add') {
      const duplicate = duplicateOf(draft.text, existing);
      if (duplicate) return { refused: 'already_saved', memoryId: duplicate.id };
      const key = normalized(draft.text);
      if (addedTexts.has(key)) return badInput;
      addedTexts.add(key);
    }
    let id = before?.id;
    if (id === undefined) {
      do id = nextId();
      while (result.has(id));
    }
    const item: MemoryItem = {
      id,
      text: draft.text,
      version: (before?.version ?? 0) + 1,
      topics: draft.topics,
      source: before?.source ?? '',
      createdAt: before?.createdAt ?? at,
      updatedAt: at,
    };
    result.set(id, item);
    const wasEdited = edited.has(draft.itemId);
    changes.push(
      before
        ? { kind: 'change', before, item, edited: wasEdited }
        : { kind: 'add', item, edited: wasEdited },
    );
  }
  return { changes, items: [...result.values()] };
}
