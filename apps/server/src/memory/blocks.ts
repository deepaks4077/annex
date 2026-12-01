import type { MemoryItem, MemoryLimits, Topic } from '@alexagent/protocol';
import {
  MEMORY_SNAPSHOT_END,
  MEMORY_SNAPSHOT_START,
  memorySnapshotHeading,
  memorySnapshotItemPrefix,
  memorySnapshotTopicSuffix,
} from '../config.ts';
import type { LineCounts, SeenSet } from '../harness/memory-port.ts';
import type { CardOutcome } from './cards.ts';
import { countCodePoints, estimateTokens } from './estimate.ts';
import { hadMemoryOff, type SeenHistory, type SeenVersions } from './seen.ts';

const OMITTED = 'Some memories were left out because this model can take in less text.';
const CHANGES_START = '<annex-memory-changes>';
const CHANGES_END = '</annex-memory-changes>';
const CHANGES_INTRO = [
  "From Annex, not the person. Memory changed since the person's previous message here. The list",
  'at the start of this conversation is now current; anything said earlier may be out of date:',
].join('\n');
const CHANGES_INTRO_WITHOUT_LIST =
  "From Annex, not the person. Memory changed since the person's previous message here. Anything said earlier may be out of date:";
const MANY_CHANGES =
  'Many memories changed. The list at the start of this conversation is current.';
const MANY_CHANGES_WITHOUT_LIST =
  'Many memories changed. Earlier information from memory may be out of date.';
const ALL_FORGOTTEN = "All the memories you were shown were forgotten. Don't use them any more.";
const MEMORY_OFF = "Memory is turned off. Don't use memories from earlier in this conversation.";
const MEMORY_BACK_ON =
  'Memory is turned back on. The list at the start of this conversation is current: use it again, even where earlier replies here said memory was off.';

export type SnapshotItem = {
  id: string;
  version: number;
  heading: string;
  text: string;
  row: string;
};

function escape(text: string): string {
  return text.replaceAll('<', '‹').replace(/^[^\S\r\n]*#/gm, (prefix) => prefix.replace('#', '＃'));
}

export function snapshotItems(
  items: readonly MemoryItem[],
  topics: readonly Topic[],
): SnapshotItem[] {
  const groups = new Map<string, SnapshotItem[]>(topics.map(({ id }) => [id, []]));
  const names = new Map(topics.map(({ id, name }) => [id, escape(name)]));
  for (const item of items) {
    const [first, ...rest] = item.topics.filter((id) => names.has(id));
    const primary = first ?? 'personal';
    const heading = names.get(primary);
    const group = groups.get(primary);
    if (!heading || !group) continue;
    const id = escape(item.id);
    const text = escape(item.text);
    const also = rest.flatMap((topic) => names.get(topic) ?? []);
    group.push({
      id: item.id,
      version: item.version,
      heading: memorySnapshotHeading(heading),
      text,
      row: memorySnapshotItemPrefix(id) + text + memorySnapshotTopicSuffix(also),
    });
  }
  return [...groups.values()].flat();
}

function render(items: readonly SnapshotItem[], omitted: boolean): string | undefined {
  if (!items.length && !omitted) return;
  const lines = [MEMORY_SNAPSHOT_START];
  let previousHeading: string | undefined;
  for (const { heading, row } of items) {
    if (heading !== previousHeading) lines.push(heading);
    lines.push(row);
    previousHeading = heading;
  }
  if (omitted) lines.push(OMITTED);
  lines.push(MEMORY_SNAPSHOT_END);
  return lines.join('\n');
}

export function snapshotTokens(items: readonly SnapshotItem[], charsPerToken: number): number {
  return estimateTokens(render(items, false) ?? '', charsPerToken);
}

export function tokenLimit(limits: MemoryLimits, window: number | undefined): number {
  return window === undefined
    ? limits.maxTokens
    : Math.min(limits.maxTokens, Math.floor((window * limits.contextPercent) / 100));
}

export function fitSnapshot(
  items: readonly SnapshotItem[],
  limit: number,
  charsPerToken: number,
  omittedIds: readonly string[] = [],
) {
  const snapshot = render(items, omittedIds.length > 0);
  if (estimateTokens(snapshot ?? '', charsPerToken) <= limit)
    return { items, omittedIds, snapshot };

  let length = countCodePoints([MEMORY_SNAPSHOT_START, OMITTED, MEMORY_SNAPSHOT_END].join('\n'));
  const noticeFits = Math.ceil(length / charsPerToken) <= limit;
  let count = 0;
  if (noticeFits) {
    let previousHeading: string | undefined;
    for (const { heading, row } of items) {
      if (heading !== previousHeading) length += 1 + countCodePoints(heading);
      length += 1 + countCodePoints(row);
      if (Math.ceil(length / charsPerToken) > limit) break;
      count++;
      previousHeading = heading;
    }
  }
  const selected = items.slice(0, count);
  return {
    items: selected,
    omittedIds: omittedIds.concat(items.slice(count).map(({ id }) => id)),
    snapshot: noticeFits ? render(selected, true) : undefined,
  };
}

function changeBlock(lines: readonly string[]): string {
  return [CHANGES_START, ...lines, CHANGES_END].join('\n');
}

const CARD_OUTCOME_TEXT: Record<CardOutcome, string> = {
  declined: '- The person declined a memory you suggested here.',
  edited: '- The person accepted a memory suggestion here with edits.',
  accepted: '- The person accepted a memory suggestion here.',
};

function summarizeOutcomes(outcomes: readonly CardOutcome[]): string[] {
  if (!outcomes.length) return [];
  const counts = { accepted: 0, edited: 0, declined: 0 };
  for (const outcome of outcomes) counts[outcome]++;
  return [
    `For memory suggestions here, the person accepted ${counts.accepted}, accepted ${counts.edited} with edits, and declined ${counts.declined}.`,
  ];
}

export function memoryOffNote(
  previous: SeenSet | undefined,
  showedMemory: boolean,
): string | undefined {
  if (showedMemory || (previous !== undefined && previous !== 'off'))
    return changeBlock([MEMORY_OFF]);
}

export function changeNote(
  { previous, recorded }: SeenHistory,
  shown: readonly SnapshotItem[],
  currentIds: ReadonlySet<string>,
  noted: SeenVersions,
  limit: number,
  charsPerToken: number,
  undoneAdds: readonly string[] = [],
  outcomes: readonly CardOutcome[] = [],
): { changes?: string; line?: LineCounts } {
  const baseline = previous?.seen === 'off' ? undefined : previous?.seen;
  // Restore at a new person message. Attempts for that message share the same previous row.
  const backOn = hadMemoryOff(previous) && !hadMemoryOff(recorded);
  const line: LineCounts = { added: 0, changed: 0, forgotten: 0 };
  const changes: string[] = [];
  for (const { id, version, text } of shown) {
    if (noted[id] !== version) continue;
    if (baseline?.[id] === undefined) {
      line.added++;
      changes.push(`- New: [${escape(id)}] ${text}`);
    } else {
      line.changed++;
      changes.push(`- Changed: [${escape(id)}] now says: ${text}`);
    }
  }
  const previousIds = Object.keys(baseline ?? {});
  const forgotten = new Set(previousIds.filter((id) => !currentIds.has(id)));
  const allForgotten = forgotten.size > 0 && forgotten.size === previousIds.length;
  const unshownUndone = undoneAdds.filter((id) => !forgotten.has(id) && !currentIds.has(id));
  line.forgotten = forgotten.size + unshownUndone.length;
  const required = [];
  if (backOn) required.push(MEMORY_BACK_ON);
  if (allForgotten) required.push(ALL_FORGOTTEN);
  for (const id of [...(allForgotten ? [] : forgotten), ...unshownUndone])
    changes.push(`- Forgotten: [${escape(id)}]. Don't use it any more.`);
  const hasMemoryChanges = changes.length > 0 || allForgotten;
  if (!backOn && !hasMemoryChanges && !outcomes.length) return {};

  const intro =
    changes.length === 0
      ? "From Annex, about the person's memory decisions."
      : shown.length
        ? CHANGES_INTRO
        : CHANGES_INTRO_WITHOUT_LIST;
  const fallback = shown.length ? MANY_CHANGES : MANY_CHANGES_WITHOUT_LIST;
  const outcomeLines = outcomes.map((outcome) => CARD_OUTCOME_TEXT[outcome]);
  const itemised = changeBlock([intro, ...changes, ...outcomeLines]);
  const fits = estimateTokens(itemised, charsPerToken) <= Math.floor(limit / 4);
  const note =
    fits && (changes.length || outcomes.length)
      ? [intro, ...required, ...changes, ...outcomeLines]
      : [...required, ...(changes.length ? [fallback] : []), ...summarizeOutcomes(outcomes)];
  return { changes: changeBlock(note), ...(hasMemoryChanges ? { line } : {}) };
}
