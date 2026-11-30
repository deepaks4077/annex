import { isDeepStrictEqual } from 'node:util';
import type { MessageShare } from '@alexagent/protocol';
import type { Context } from '@earendil-works/chord/context';
import type { Message, UserMessage } from '@earendil-works/pi-ai';
import {
  defineExtension,
  GenerationTask,
  hook,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type HookApi,
} from '@earendil-works/pi-durable';
import { shareNoteRenderers } from './instructions.ts';
import type { MemoryPort, RequestBlocks, RunSnapshot } from './memory-port.ts';
import { COMPACTION_ENTRY_KIND, USER_ENTRY_KIND } from './projection.ts';

const MEMORY_UNAVAILABLE = "Memory isn't available right now.";

export type MemoryReportCode =
  | 'entry_scan_failed'
  | 'unverified_summary'
  | 'unverified_person'
  | 'no_person'
  | 'memory_unavailable'
  | 'record_seen_failed';

type ReportMemory = (code: MemoryReportCode) => void;
type SharesFor = (requestId: string) => readonly MessageShare[];
type StoredUser = { entry: EntryRecord; message: UserMessage };
type VisibleUser = { index: number; message: UserMessage };
type Person = { index: number; requestId: string };
type Placement = { snapshotAt: number | undefined; latest?: Person };

function appendAtTime<T>(index: Map<number, T[]>, time: number, value: T) {
  const group = index.get(time);
  if (group) group.push(value);
  else index.set(time, [value]);
}

/** Immutable Pi entries are scanned once per open harness. Only user messages can affect placement. */
class UserEntryIndex {
  private lastEntryId: EntryId | undefined;
  /** A placement boundary for the run's freeze, independent of request ID verification. */
  lastPlacedPerson: EntryId | undefined;
  private readonly users = new Map<number, StoredUser[]>();
  private readonly summaries = new Map<number, StoredUser[]>();
  private readonly shareChecks = new Map<EntryId, boolean>();
  private readonly reportedGroups = new Set<number>();

  private readonly sharesFor: SharesFor | undefined;

  constructor(sharesFor: SharesFor | undefined) {
    this.sharesFor = sharesFor;
  }

  async update(api: Pick<HookApi, 'entries'>, context: Context) {
    const query = {
      order: 'ascending' as const,
      ...(this.lastEntryId === undefined ? {} : { minEntryId: (this.lastEntryId + 1) as EntryId }),
    };
    let cursor: Cursor | undefined;
    do {
      const page = await api.entries(query, 128, cursor, context);
      for (const entry of page.items) {
        if (this.lastEntryId !== undefined && entry.id <= this.lastEntryId) continue;
        const index = entry.kind === COMPACTION_ENTRY_KIND ? this.summaries : this.users;
        for (const message of entry.model ?? []) {
          if (message.role === 'user') appendAtTime(index, message.timestamp, { entry, message });
        }
        if (entry.kind === USER_ENTRY_KIND) this.lastPlacedPerson = entry.id;
        // If a later page fails, the next request can resume after the last indexed entry.
        this.lastEntryId = entry.id;
      }
      cursor = page.next;
    } while (cursor !== undefined);
  }

  private personId({ entry, message }: StoredUser): string | undefined {
    const data = entry.data;
    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      typeof data.requestId !== 'string' ||
      typeof data.text !== 'string'
    )
      return;
    const { content } = message;
    if (typeof content === 'string') return content === data.text ? data.requestId : undefined;

    // open.ts writes parts only for shares. Check the layout before consulting the share store.
    const hasText = data.text !== '';
    const [notePart, textPart] = content;
    if (content.length !== (hasText ? 2 : 1) || notePart?.type !== 'text') return;
    if (hasText && (textPart?.type !== 'text' || textPart.text !== data.text)) return;

    let verified = this.shareChecks.get(entry.id);
    if (verified === undefined) {
      try {
        const shares = this.sharesFor?.(data.requestId) ?? [];
        const suffix = hasText ? '\n\n' : '';
        verified = shareNoteRenderers.some((render) => {
          const note = render(shares);
          return note !== undefined && note + suffix === notePart.text;
        });
      } catch {
        // The group is unverified for this request, but a failed read can be retried.
        return;
      }
      this.shareChecks.set(entry.id, verified);
    }
    return verified ? data.requestId : undefined;
  }

  placement(visible: readonly VisibleUser[], report?: ReportMemory): Placement {
    const first = visible[0];
    if (!first) return { snapshotAt: undefined };

    // A matching compaction entry identifies the visible summary. Mapping people also
    // needs an unambiguous head to tell which entries Pi kept.
    const summaries = (this.summaries.get(first.message.timestamp) ?? []).filter((source) =>
      isDeepStrictEqual(source.message.content, first.message.content),
    );
    const head = summaries[0]?.entry.head;
    const withoutSummary = summaries.length === 0 ? visible : visible.slice(1);
    const snapshotAt = withoutSummary[0]?.index ?? first.index;
    if (summaries.length > 1 || (summaries.length === 1 && head === undefined)) {
      report?.('unverified_summary');
      return { snapshotAt };
    }

    const byTime = new Map<number, VisibleUser[]>();
    for (const user of withoutSummary) appendAtTime(byTime, user.message.timestamp, user);
    const requestIds = new Map<number, string | null>();
    let unverified = false;
    for (const [time, group] of byTime) {
      const sources = (this.users.get(time) ?? []).filter(
        ({ entry }) => head === undefined || entry.id >= head,
      );
      const aligns =
        sources.length === group.length &&
        sources.every((source, i) =>
          isDeepStrictEqual(source.message.content, group[i]?.message.content),
        );
      // Never skip a mismatching slot and pair a later entry by text.
      const ids = aligns
        ? sources.map((source) =>
            source.entry.kind === USER_ENTRY_KIND ? (this.personId(source) ?? null) : undefined,
          )
        : group.map(() => null);
      const valid = !ids.includes(null);
      if (!valid) {
        unverified = true;
        if (report && !this.reportedGroups.has(time)) {
          this.reportedGroups.add(time);
          report('unverified_person');
        }
      }
      for (const [i, { index }] of group.entries()) {
        const requestId = ids[i];
        if (requestId === undefined) continue;
        requestIds.set(index, valid ? requestId : null);
      }
    }

    let latest: Person | undefined;
    for (const { index } of withoutSummary) {
      const requestId = requestIds.get(index);
      // A later unverifiable person group invalidates an earlier match. Synthetic user
      // messages (e.g. Pi's onYield continuation) cannot replace a person's request ID.
      if (requestId === null) latest = undefined;
      else if (requestId !== undefined) latest = { index, requestId };
    }
    if (!latest && !unverified) report?.('no_person');
    return {
      snapshotAt,
      ...(latest ? { latest } : {}),
    };
  }
}

/** Escape all user-role copies up front, including Pi's summary and any legacy inputs. */
function escapeUser(message: UserMessage): UserMessage {
  const escape = (text: string) => text.replace(/<(?=\s*\/?\s*annex-memory\b)/gi, '‹');
  const { content } = message;
  return {
    ...message,
    content:
      typeof content === 'string'
        ? escape(content)
        : content.map((part) =>
            part.type === 'text' ? { ...part, text: escape(part.text) } : part,
          ),
  };
}

const textPart = (text: string) => ({ type: 'text' as const, text });

// The scripted provider sees the same request objects as the hook. Keep their original content
// shape here so typed text that resembles a share note or availability notice remains literal.
const contentBeforeMemory = new WeakMap<UserMessage, UserMessage['content']>();

export function memoryFreeContent(message: UserMessage): UserMessage['content'] {
  return contentBeforeMemory.get(message) ?? message.content;
}

function prepend(message: UserMessage, blocks: string[]): UserMessage {
  const original =
    typeof message.content === 'string' ? [textPart(message.content)] : message.content;
  const augmented = { ...message, content: [...blocks.map(textPart), ...original] };
  contentBeforeMemory.set(augmented, message.content);
  return augmented;
}

export function createMemoryHook({
  conversationId,
  memory,
  sharesFor,
  onReport,
}: {
  conversationId: string;
  memory: MemoryPort;
  sharesFor?: SharesFor;
  onReport?: ReportMemory;
}) {
  const index = new UserEntryIndex(sharesFor);
  let frozen: RunSnapshot | undefined;
  let frozenAt: EntryId | undefined;
  let run = 0;

  const report: ReportMemory = (code) => {
    try {
      onReport?.(code);
    } catch {
      // A reporting failure must not make Pi fall back to the unescaped request.
    }
  };

  async function beforeRequest(
    { messages }: { messages: readonly Message[] },
    api: Pick<HookApi, 'entries'>,
    context: Context,
  ) {
    const visible: VisibleUser[] = [];
    const escaped = messages.map((message, index) => {
      if (message.role !== 'user') return message;
      visible.push({ index, message });
      return escapeUser(message);
    });
    if (!visible.length) return { messages: escaped };

    const activeRun = run;
    let scanFailed = false;
    try {
      await index.update(api, context);
    } catch {
      scanFailed = true;
      report('entry_scan_failed');
    }
    // An aborted attempt can finish an in-flight entry read after the idle watch clears the run.
    if (activeRun !== run || context.abortSignal?.aborted) return { messages: escaped };

    // Cached entries can still identify a visible summary after a failed scan.
    const { snapshotAt, latest: mapped } = index.placement(
      visible,
      scanFailed ? undefined : report,
    );
    const latest = scanFailed ? undefined : mapped;
    if (frozenAt !== index.lastPlacedPerson || (mapped && frozen?.requestId !== mapped.requestId)) {
      frozen = undefined;
    }
    frozenAt = index.lastPlacedPerson;
    // Compaction can cut the person entry during a tool round. The port still needs that
    // snapshot's key, but only a verified visible message can receive a note or a seen write.
    const requestId = latest?.requestId ?? frozen?.requestId;
    let blocks: RequestBlocks | undefined;
    try {
      blocks = memory.requestBlocks(conversationId, {
        ...(requestId === undefined ? {} : { requestId }),
        ...(frozen ? { frozen } : {}),
      });
      // Keep the exact object returned by MemoryService, including on retries.
      frozen = blocks.frozen;
    } catch {
      report('memory_unavailable');
    }
    const snapshot = blocks ? blocks.snapshot : MEMORY_UNAVAILABLE;
    function build(changes?: string) {
      return escaped.map((message, index) => {
        if (message.role !== 'user') return message;
        const parts: string[] = [];
        if (index === snapshotAt && snapshot) parts.push(snapshot);
        if (index === latest?.index && changes) parts.push(changes);
        return parts.length ? prepend(message, parts) : message;
      });
    }
    const outgoing = build(blocks?.changes);
    if (latest && blocks) {
      try {
        memory.recordSeen(
          conversationId,
          latest.requestId,
          blocks.seen,
          blocks.changes ? blocks.line : undefined,
        );
      } catch {
        report('record_seen_failed');
        if (blocks.changes) return { messages: build() };
      }
    }
    return { messages: outgoing };
  }

  return {
    beforeRequest,
    extension: defineExtension({
      name: 'annex-memory',
      hooks: [hook(GenerationTask, { beforeRequest })],
    }),
    clearFrozen() {
      frozen = undefined;
      frozenAt = undefined;
      run++;
    },
  };
}
