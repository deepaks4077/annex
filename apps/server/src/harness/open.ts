/**
 * One conversation's engine: a Pi Durable Harness over its own SQLite file (D2),
 * wrapped so the rest of the app never touches Pi.
 */
import type { MessageShare, ModelId } from '@alexagent/protocol';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  createRegistry,
  Harness,
  type Conversation,
  type LiveState,
  type Report,
  type SubmissionRecord,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import {
  COMPACTION_ROOM_CAP,
  liveCompactionSettings,
  summaryFailureOf,
  type ExtraReserve,
  type SummaryFailure,
} from './compaction.ts';
import { createMemoryHook, type MemoryReportCode } from './memory-hook.ts';
import type { MemoryPort } from './memory-port.ts';
import { createMemoryWriteGuard } from './memory-tool.ts';
import {
  COMPACTION_ENTRY_KIND,
  projectView,
  USER_ENTRY_KIND,
  type ProjectedView,
} from './projection.ts';
import { modelIdFromRef, modelRefOf } from './scripted-model.ts';
import { lastCardRound, toolExtension, type ToolBridgeDeps } from './tool-bridge.ts';

const ctx = BACKGROUND_CONTEXT;

export type RunState = { running: boolean; queued: number; lastText: string | null };
export type InputPlacement = 'placed' | 'withdrawn';
type HarnessReport = Report | { kind: MemoryReportCode };

function placementOf(record: SubmissionRecord | undefined): InputPlacement | undefined {
  if (record?.type !== 'input') return;
  if (record.entry !== undefined) return 'placed';
  if (record.status === 'unanswered' && record.reason === 'aborted') return 'withdrawn';
}

/**
 * a summary was placed in the record (`compacted`), or one
 * failed (`blocking`: an answer waited for it). A failure carries only its kind and status code.
 */
export type CompactionEvent =
  | { type: 'compacted'; entryId: string; reason: string }
  | ({ type: 'failed'; trigger: string; blocking: boolean } & SummaryFailure);

export interface ConversationHarness {
  readonly conversationId: string;
  submit(input: {
    requestId: string;
    content: string;
    shareNote?: string;
    mode?: 'queue' | 'steer';
  }): Promise<{ submissionId: string }>;
  submissionByRequest(requestId: string): Promise<{ submissionId: string } | undefined>;
  inputPlacement(requestId: string): Promise<InputPlacement | undefined>;
  abort(note?: string): Promise<void>;
  /** A plain line in the conversation (`role: 'note'`) that doesn't stop anything. */
  note(text: string, requestId?: string): Promise<void>;
  setModel(model: ModelId): Promise<void>;
  /**
   * D-HA4: sets the agent's instructions if they differ from the current ones (Pi writes the
   * `pi.system` entry at the next answer). Returns whether they changed.
   */
  setInstructions(text: string): Promise<boolean>;
  /** Follow the conversation. The first call gets the current view; later calls get each change. */
  watch(
    onView: (view: ProjectedView) => void,
    window?: { min: number; max: number },
  ): Promise<() => Promise<void>>;
  /** Called on every change of whether an answer is running; the first call is the current state. */
  onRunState(cb: (state: RunState) => void): () => void;
  runState(): RunState;
  /** Called once for each summary placed, or failed, while the conversation is open. */
  onCompaction(cb: (event: CompactionEvent) => void): () => void;
  /** Start (or continue) background work, including answers cut off by a crash. */
  resume(): void;
  /** What this conversation has spent so far, as Pi counts it. */
  usage(): Promise<{ totalTokens: number; costUsd: number }>;
  close(): Promise<void>;
}

export type OpenOptions = {
  conversationId: string;
  storagePath: string;
  models: Models;
  model: ModelId;
  /** First wait before retrying a failed model call (doubles each time). Default 500 ms. */
  retryBaseDelayMs?: number;
  /** The tools this conversation may use, behind the permission check. None if absent. */
  tools?: ToolBridgeDeps;
  onReport?: (report: HarnessReport) => void;
  onInputPlacement?: (requestId: string, placement: InputPlacement) => void;
  memory?: MemoryPort;
  /** The agent's instructions (harness/instructions.ts). */
  instructions?: string;
  sharesFor?: (requestId: string) => MessageShare[];
  /** room cap in tokens; `ALEXAGENT_COMPACTION_ROOM_CAP` can lower it. */
  compactionRoomCap?: number;
  /** Tokens added to a model's `reserveTokens` (compaction.ts `ExtraReserve`); none by default. */
  compactionExtraReserve?: ExtraReserve;
};

export async function openConversationHarness(opts: OpenOptions): Promise<ConversationHarness> {
  const registry = createRegistry();
  const memoryWrites = createMemoryWriteGuard();
  if (opts.tools)
    registry.install(toolExtension(opts.conversationId, opts.tools, opts.memory, memoryWrites));
  const memory = opts.memory
    ? createMemoryHook({
        conversationId: opts.conversationId,
        memory: opts.memory,
        ...(opts.sharesFor ? { sharesFor: opts.sharesFor } : {}),
        onReport: (kind) => opts.onReport?.({ kind }),
      })
    : undefined;
  if (memory) registry.install(memory.extension);
  // never open Pi files read-only on Bun.
  const storage = await openNodeSqliteStorage(opts.storagePath);
  // Q5, D-HA5: 5 retries, each wait twice the last (2 s first: about a minute in all).
  const retry = { maxRetries: 5, baseDelayMs: opts.retryBaseDelayMs ?? 2000 };
  // one override per model the set knows now, so a model added later gets one.
  const compaction = liveCompactionSettings(
    opts.models,
    opts.compactionRoomCap ?? COMPACTION_ROOM_CAP,
    opts.compactionExtraReserve,
  );
  const harness = await Harness.open(
    storage,
    {
      models: opts.models,
      registry,
      identity: { attribution: null }, // Q6
      // Pi reads settings at each use; `compaction` is a getter, built only when Pi reads it.
      settings: () => ({
        retry,
        get compaction() {
          return compaction();
        },
      }),
      ...(opts.onReport ? { onReport: opts.onReport } : {}),
    },
    ctx,
  );
  let root: Conversation;
  try {
    const instructions = opts.instructions;
    root = await harness.root(ctx, {
      agent: { model: modelRefOf(opts.model), ...(instructions ? { instructions } : {}) },
    });
    const agent = await root.agent(ctx);
    // D-HA4: committed only when something changed, so the record isn't filled with copies.
    const change = {
      ...(modelIdFromRef(agent.model) !== opts.model ? { model: modelRefOf(opts.model) } : {}),
      ...(instructions && agent.instructions !== instructions ? { instructions } : {}),
    };
    if (Object.keys(change).length) await root.configure(change, ctx);
  } catch (error) {
    await harness.close(ctx).catch(() => undefined);
    throw error;
  }

  let state: RunState = { running: false, queued: 0, lastText: null };
  const runListeners = new Set<(s: RunState) => void>();
  const compactionListeners = new Set<(e: CompactionEvent) => void>();
  const emit = (event: CompactionEvent) => {
    for (const cb of compactionListeners) cb(event);
  };
  const watches = new Set<() => Promise<void>>();

  async function watch(onView: (view: ProjectedView) => void, window = { min: 200, max: 400 }) {
    const handle = await root.watch(ctx, window);
    handle.start((call) => {
      if (call.kind === 'value') onView(projectView(call.value, opts.sharesFor));
      return Promise.resolve();
    });
    onView(projectView(handle.value, opts.sharesFor));
    const stop = async () => {
      watches.delete(stop);
      await handle.stop();
    };
    watches.add(stop);
    return stop;
  }

  // Internal watch over the newest entries: tracks running/idle for the pool and the list, and
  // each placed summary. Every entry committed after it attached is appended (one commit adds a
  // few at most), so a window of 16 sees each new summary entry.
  let newestSeen: number | undefined;
  let failureSeen: number | undefined;
  let memoryRun: number | undefined;
  const blockingOf = new Map<number, boolean>();
  const handle = await root.watch(ctx, { min: 1, max: 16 });
  const recovering = (handle.value.docs['pi.live'] as LiveState | undefined)?.run;
  if (recovering?.first !== undefined && recovering.turns > 0) {
    try {
      const cardRound = await lastCardRound(root, recovering.first, ctx);
      if (cardRound !== undefined) memoryWrites.cardShown(recovering.first, cardRound);
    } catch (error) {
      await handle.stop();
      await harness.close(ctx);
      throw error;
    }
  }
  const track = (view: Parameters<typeof projectView>[0]) => {
    const first = newestSeen === undefined;
    const newest = view.entries.at(-1)?.id;
    if (!first)
      for (const entry of view.entries)
        if (entry.id > (newestSeen ?? 0) && entry.kind === COMPACTION_ENTRY_KIND) {
          const reason = (entry.data as { reason?: unknown } | undefined)?.reason;
          emit({
            type: 'compacted',
            entryId: String(entry.id),
            reason: typeof reason === 'string' ? reason : '',
          });
        }
    if (newest !== undefined && (newestSeen === undefined || newest > newestSeen))
      newestSeen = newest;
    const live = view.docs['pi.live'] as LiveState | undefined;
    const nextMemoryRun = live?.run?.first;
    if (memoryRun !== undefined && nextMemoryRun !== memoryRun) memoryWrites.endRun(memoryRun);
    memoryRun = nextMemoryRun;
    for (const c of live?.compactions ?? []) blockingOf.set(c.taskId, c.blocking);
    const failure = live?.compactionFailure;
    if (failure && failure.taskId !== failureSeen) {
      failureSeen = failure.taskId;
      if (!first)
        emit({
          type: 'failed',
          trigger: failure.trigger,
          blocking: blockingOf.get(failure.taskId) ?? false,
          ...summaryFailureOf(failure.error),
        });
    }
    if (!live?.compactions?.length) blockingOf.clear();
    const tail = view.entries.slice(-2);
    const cut = view.entries.length > tail.length ? view.entries.at(-3) : undefined;
    const before = cut ? cut.id : view.before;
    const projected = projectView({
      ...view,
      entries: tail,
      ...(before === undefined ? {} : { before }),
    });
    const last = projected.items.at(-1);
    const next: RunState = {
      running: projected.live.running,
      queued: projected.queued.length,
      lastText: last ? last.text : state.lastText,
    };
    if (
      next.running === state.running &&
      next.queued === state.queued &&
      next.lastText === state.lastText
    )
      return;
    state = next;
    if (!state.running && state.queued === 0) memory?.clearFrozen();
    for (const cb of runListeners) cb(state);
  };
  handle.start((call) => {
    if (call.kind === 'value') track(call.value);
    return Promise.resolve();
  });
  track(handle.value);
  const onInputPlacement = opts.onInputPlacement;
  if (onInputPlacement) {
    // Pi publishes these only after the inbox change and input submission are durable.
    harness.observeCommits({
      advance({ changes }) {
        for (const change of changes) {
          if (change.type !== 'submission' || change.value.conversationId !== root.id) continue;
          const placement = placementOf(change.value);
          if (placement && change.value.requestId)
            onInputPlacement(change.value.requestId, placement);
        }
      },
      end() {},
    });
  }
  // An entry id the first value didn't hold still counts as new.
  newestSeen ??= 0;
  watches.add(async () => {
    await handle.stop();
  });

  return {
    conversationId: opts.conversationId,
    async submit({ requestId, content, shareNote, mode }) {
      const modelContent = shareNote
        ? [
            { type: 'text' as const, text: content ? `${shareNote}\n\n` : shareNote },
            ...(content ? [{ type: 'text' as const, text: content }] : []),
          ]
        : content;
      const submission = await root.submit(
        {
          type: 'input',
          content: modelContent,
          requestId,
          entry: { kind: USER_ENTRY_KIND, data: { requestId, text: content } },
          ...(mode === 'steer' ? { whenBusy: 'steer' as const } : {}),
        },
        ctx,
      );
      return { submissionId: String(submission.id) };
    },
    async submissionByRequest(requestId) {
      const found = await root.commit((tx) => tx.submissionByRequest(root.id, requestId), ctx);
      return found && { submissionId: String(found.id) };
    },
    async inputPlacement(requestId) {
      return placementOf(
        await root.commit((tx) => tx.submissionByRequest(root.id, requestId), ctx),
      );
    },
    async abort(note) {
      // Passive writes survive abort; the reason stays in the transcript after reload/restart.
      if (note)
        await root.submit(
          { type: 'write', entry: { kind: 'app.note', data: { text: note, at: Date.now() } } },
          ctx,
        );
      await root.abort(ctx);
    },
    async note(text, requestId) {
      await root.submit(
        {
          type: 'write',
          entry: { kind: 'app.note', data: { text, at: Date.now() } },
          ...(requestId ? { requestId } : {}),
        },
        ctx,
      );
    },
    async setModel(model) {
      await root.configure({ model: modelRefOf(model) }, ctx);
    },
    async setInstructions(text) {
      const agent = await root.agent(ctx);
      if (agent.instructions === text) return false;
      await root.configure({ instructions: text }, ctx);
      return true;
    },
    watch,
    onRunState(cb) {
      runListeners.add(cb);
      cb(state);
      return () => runListeners.delete(cb);
    },
    runState: () => state,
    onCompaction(cb) {
      compactionListeners.add(cb);
      return () => compactionListeners.delete(cb);
    },
    resume: () => harness.resume(),
    async usage() {
      const all = await harness.usage(ctx);
      let totalTokens = 0;
      let costUsd = 0;
      for (const u of [...Object.values(all.models), ...Object.values(all.tools)]) {
        totalTokens += u.totalTokens;
        costUsd += u.cost.total;
      }
      return { totalTokens, costUsd };
    },
    async close() {
      await Promise.all([...watches].map((stop) => stop()));
      runListeners.clear();
      compactionListeners.clear();
      await harness.close(ctx);
      memory?.clearFrozen();
    },
  };
}
