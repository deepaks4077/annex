/**
 * One conversation's engine: a Pi Durable Harness over its own SQLite file (D2),
 * wrapped so the rest of the app never touches Pi.
 */
import type { MessageShare, ModelId } from '@alexagent/protocol';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, type Conversation } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { projectView, USER_ENTRY_KIND, type ProjectedView } from './projection.ts';
import { modelIdFromRef, modelRefOf } from './scripted-model.ts';
import { toolExtension, type ToolBridgeDeps } from './tool-bridge.ts';

const ctx = BACKGROUND_CONTEXT;

export type RunState = { running: boolean; queued: number; lastText: string | null };

export interface ConversationHarness {
  readonly conversationId: string;
  submit(input: {
    requestId: string;
    content: string;
    shareNote?: string;
    mode?: 'queue' | 'steer';
  }): Promise<{ submissionId: string }>;
  submissionByRequest(requestId: string): Promise<{ submissionId: string } | undefined>;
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
  onReport?: (report: unknown) => void;
  /** The agent's instructions (harness/instructions.ts). */
  instructions?: string;
  sharesFor?: (requestId: string) => MessageShare[];
};

export async function openConversationHarness(opts: OpenOptions): Promise<ConversationHarness> {
  const registry = createRegistry();
  if (opts.tools) registry.install(toolExtension(opts.conversationId, opts.tools));
  // never open Pi files read-only on Bun.
  const storage = await openNodeSqliteStorage(opts.storagePath);
  const harness = await Harness.open(
    storage,
    {
      models: opts.models,
      registry,
      identity: { attribution: null }, // Q6
      // Q5, D-HA5: 5 retries, each wait twice the last (2 s first: about a minute in all).
      settings: { retry: { maxRetries: 5, baseDelayMs: opts.retryBaseDelayMs ?? 2000 } },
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

  // Internal watch over the newest entry only: tracks running/idle for the pool and the list.
  await watch(
    (view) => {
      const last = view.items.at(-1);
      const next: RunState = {
        running: view.live.running,
        queued: view.queued.length,
        lastText: last ? last.text : state.lastText,
      };
      if (
        next.running === state.running &&
        next.queued === state.queued &&
        next.lastText === state.lastText
      )
        return;
      state = next;
      for (const cb of runListeners) cb(state);
    },
    { min: 1, max: 2 },
  );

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
      await harness.close(ctx);
    },
  };
}
