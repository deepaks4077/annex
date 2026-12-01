import { answerPlainText } from '@alexagent/protocol';
/**
 * ConversationService, MVP subset: create, list, rename, change model,
 * send, stop, delete, and recovery at startup.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  LEGACY_MODEL_IDS,
  SCRIPTED_MODEL,
  SCRIPTED_SLOW_MODEL,
  type ConversationStatus,
  type ConversationSummary,
  SendMessageRequest,
  type SendMessageResponse,
  type ListEvent,
  type ModelId,
} from '@alexagent/protocol';
import {
  approvalTextForYou,
  shareNote,
  conversationFile,
  type HarnessPool,
} from '../harness/index.ts';
import type { ConversationHarness, RunState } from '../harness/index.ts';
import { prepareShare } from '../files/share-source.ts';
import type { SharePolicy } from '../files/share-policy.ts';
import type { SharedFiles } from '../files/shared-files.ts';
import type { ShareRow, Shares } from '../files/shares.ts';
import { redactSecrets } from '../runtime/secret-patterns.ts';
import type { SqlDatabase } from '../runtime/sqlite.ts';
import { asAgentId, type AgentId, type SandboxManager } from '../tools/sandbox/contract.ts';

export const DEFAULT_TITLE = 'New conversation';

import { BudgetExceeded, type Budget } from './budget.ts';
import { Conflict, NotFound, Refused } from './errors.ts';
export { Conflict, NotFound };

type Row = {
  id: string;
  title: string;
  title_set_by_user: number;
  model: string;
  created_at: string;
  last_active_at: string;
  preview: string | null;
  needs_recovery: number;
  deleted_at: string | null;
  /** Added by migrateBudget. */
  spent_usd?: number;
};

export function migrate(db: SqlDatabase): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      title_set_by_user INTEGER NOT NULL DEFAULT 0,
      model TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_active_at TEXT NOT NULL,
      preview TEXT,
      needs_recovery INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS conversations_active ON conversations (deleted_at, last_active_at DESC);
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
  `);
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(conversations)').all();
  if (columns.some((c) => c.name === 'finished_at'))
    db.run('ALTER TABLE conversations DROP COLUMN finished_at');
  // Conversations made before agents existed (MVP stage 1) get theirs now (invariant 14).
  const missing = db
    .query<{ id: string; created_at: string }, []>(
      'SELECT id, created_at FROM conversations WHERE id NOT IN (SELECT conversation_id FROM agents)',
    )
    .all();
  const insert = db.query('INSERT INTO agents (id, conversation_id, created_at) VALUES (?, ?, ?)');
  db.transaction(() => {
    for (const c of missing) insert.run(crypto.randomUUID(), c.id, c.created_at);
  })();
  // model ids became "<provider>/<model>". Pi's records already hold the
  // provider and model separately, so only this column changes.
  const rename = db.query('UPDATE conversations SET model = ? WHERE model = ?');
  db.transaction(() => {
    for (const [old, now] of Object.entries(LEGACY_MODEL_IDS)) rename.run(now, old);
  })();
}

/** Which models conversations may use now (ProviderRegistry; a fixed set in tests of other layers). */
export type ModelChoice = {
  available(): readonly ModelId[];
  defaultModel(): ModelId;
  isOffered(id: ModelId): boolean;
  /** Checked (and the model made usable) just before a conversation switches to it; throws Refused. */
  prepare(id: ModelId): Promise<void>;
};

export function fixedModels(available: readonly ModelId[], defaultModel: ModelId): ModelChoice {
  return {
    available: () => available,
    defaultModel: () => defaultModel,
    isOffered: (id) => available.includes(id),
    prepare: (id) =>
      available.includes(id)
        ? Promise.resolve()
        : Promise.reject(new Refused(`The model ${id} isn't offered.`)),
  };
}

/** What the ConversationService needs from the ToolRunner: stopping a conversation's steps. */
export type StepStopper = {
  stopAll(conversationId: string, reason: 'user' | 'shutdown' | 'delete'): Promise<void>;
};

/** Title from the first message: its first few words (Q3a). */
export function titleFrom(message: string): string {
  const words = redactSecrets(message).replace(/\s+/g, ' ').trim().split(' ').slice(0, 6).join(' ');
  return words.length > 60 ? `${words.slice(0, 59)}…` : words || DEFAULT_TITLE;
}

function previewFrom(text: string | null): string | null {
  if (!text) return null;
  const flat = answerPlainText(redactSecrets(text));
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat;
}

type Listener = (event: ListEvent) => void;

/** refusals by the Locked list in one answer before it stops. */
export const REFUSALS_BEFORE_STOP = 3;
/** How long the stop waits for the refused step to be saved before stopping anyway. */
const REFUSAL_SAVE_WAIT_MS = 2_000;

/** Resolves once the step for `toolCallId` is in the conversation, or after `ms`. */
async function saved(harness: ConversationHarness, toolCallId: string, ms: number): Promise<void> {
  let done!: () => void;
  const ready = new Promise<void>((resolve) => (done = resolve));
  const timer = setTimeout(done, ms);
  const stop = await harness.watch((view) => {
    if (view.items.some((m) => m.step?.toolCallId === toolCallId)) done();
  });
  await ready;
  clearTimeout(timer);
  await stop();
}

export class ConversationService {
  private readonly listeners = new Set<Listener>();
  private readonly deletedListeners = new Map<string, Set<() => void>>();
  private readonly budgetStops = new Set<string>();
  /** Locked refusals in the running answer, by tool call id. */
  private readonly refusals = new Map<string, Set<string>>();

  private readonly db: SqlDatabase;
  private readonly pool: HarnessPool;
  private readonly dataDir: string;
  private readonly sandboxes: SandboxManager;
  private readonly steps: StepStopper;
  private readonly onForget: (id: string) => void | Promise<void>;
  private readonly sharedFiles: SharedFiles;
  private readonly shares: Shares;
  private readonly sharePolicy: SharePolicy;
  private readonly sends = new Map<string, Map<string, Promise<SendMessageResponse>>>();
  private readonly sendTails = new Map<string, Promise<unknown>>();
  private readonly needsApproval: (id: string) => boolean;
  private readonly needsMemoryDecision: (id: string) => boolean;
  private readonly now: () => Date;
  private readonly budget: Budget | undefined;
  private readonly models: ModelChoice;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;
  private readonly agentName: string;

  constructor(deps: {
    db: SqlDatabase;
    pool: HarnessPool;
    dataDir: string;
    sandboxes: SandboxManager;
    steps: StepStopper;
    /**
     * Removes what other services keep for a conversation (approvals and the folder copy).
     * Must be safe to repeat.
     */
    onForget?: (id: string) => void | Promise<void>;
    sharedFiles: SharedFiles;
    shares: Shares;
    sharePolicy: SharePolicy;
    needsApproval?: (id: string) => boolean;
    needsMemoryDecision?: (id: string) => boolean;
    now?: () => Date;
    /** Spending limits (CS4). Without one, nothing is counted or refused. */
    budget?: Budget;
    /** The models offered now (the real ones with an OpenRouter key, else the scripted ones). */
    models?: ModelChoice;
    log?: (msg: string, extra?: Record<string, unknown>) => void;
    /** What the agent calls itself, for the note when it is stopped after 3 refusals. */
    agentName?: string;
  }) {
    this.budget = deps.budget;
    this.models = deps.models ?? fixedModels([SCRIPTED_MODEL, SCRIPTED_SLOW_MODEL], SCRIPTED_MODEL);
    this.log = deps.log ?? (() => undefined);
    this.agentName = deps.agentName ?? 'Alex';
    this.db = deps.db;
    this.pool = deps.pool;
    this.dataDir = deps.dataDir;
    this.sandboxes = deps.sandboxes;
    this.steps = deps.steps;
    this.onForget = deps.onForget ?? (() => undefined);
    this.sharedFiles = deps.sharedFiles;
    this.shares = deps.shares;
    this.sharePolicy = deps.sharePolicy;
    this.needsApproval = deps.needsApproval ?? (() => false);
    this.needsMemoryDecision = deps.needsMemoryDecision ?? (() => false);
    this.now = deps.now ?? (() => new Date());
    const dataDir = this.dataDir;
    mkdirSync(join(dataDir, 'conversations'), { recursive: true });
  }

  // ---------- reads ----------

  private row(id: string): Row | undefined {
    return (
      this.db
        .query<Row, [string]>('SELECT * FROM conversations WHERE id = ? AND deleted_at IS NULL')
        .get(id) ?? undefined
    );
  }

  titleOf(id: string): string | undefined {
    return this.row(id)?.title;
  }

  isLive(id: string): boolean {
    return this.row(id) !== undefined;
  }

  private toSummary(row: Row): ConversationSummary {
    let status: ConversationStatus = 'idle';
    if (this.pool.isBroken(row.id)) status = 'cant-open';
    else {
      const s = this.pool.runState(row.id);
      if (s ? s.running || s.queued > 0 : row.needs_recovery === 1) status = 'working';
    }
    return {
      id: row.id,
      title: row.title,
      model: this.effectiveModel(row.model),
      status,
      createdAt: row.created_at,
      lastActiveAt: row.last_active_at,
      preview: row.preview ? approvalTextForYou(row.preview) : null,
      spentUsd: row.spent_usd ?? 0,
      needsApproval: this.needsApproval(row.id),
      ...(this.needsMemoryDecision(row.id) ? { needsMemoryDecision: true } : {}),
    };
  }

  /**
   * The model a conversation runs on now: its own if it's offered now, else the default (AP8: a
   * conversation whose model is gone, or one started with the real model opened without a key).
   */
  private effectiveModel(model: string): ModelId {
    return this.models.isOffered(model) ? model : this.models.defaultModel();
  }

  list(): ConversationSummary[] {
    return this.db
      .query<Row, []>(
        'SELECT * FROM conversations WHERE deleted_at IS NULL ORDER BY last_active_at DESC, created_at DESC',
      )
      .all()
      .map((r) => this.toSummary(r));
  }

  get(id: string): ConversationSummary {
    const row = this.row(id);
    if (!row) throw new NotFound(`No conversation ${id}`);
    return this.toSummary(row);
  }

  /** The model the conversation runs on (see `effectiveModel`). */
  modelOf(id: string): ModelId | undefined {
    const row = this.row(id);
    return row ? this.effectiveModel(row.model) : undefined;
  }

  /**
   * The agent that owns this conversation's sandbox (invariant 14, D19). Server-only: agent ids never
   * appear in HTTP routes or responses. Also found for a conversation whose delete is still finishing.
   */
  agentOf(conversationId: string): AgentId | undefined {
    const row = this.db
      .query<{ id: string }, [string]>('SELECT id FROM agents WHERE conversation_id = ?')
      .get(conversationId);
    return row ? asAgentId(row.id) : undefined;
  }

  /** The other way round: the conversation an agent belongs to (for sandbox status events). */
  conversationOfAgent(agentId: AgentId): string | undefined {
    const row = this.db
      .query<{ conversation_id: string }, [string]>(
        'SELECT conversation_id FROM agents WHERE id = ?',
      )
      .get(agentId);
    return row?.conversation_id;
  }

  // ---------- writes ----------

  create(
    input: { title?: string | undefined; model?: ModelId | undefined } = {},
  ): ConversationSummary {
    if (input.model && !this.models.isOffered(input.model))
      throw new Refused(`The model ${input.model} isn't offered. Pick another model.`);
    const id = crypto.randomUUID();
    const at = this.now().toISOString();
    // The conversation and its agent are created together (invariant 14).
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO conversations (id, title, title_set_by_user, model, created_at, last_active_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.title ?? DEFAULT_TITLE,
          input.title ? 1 : 0,
          input.model ?? this.models.defaultModel(),
          at,
          at,
        );
      this.db
        .query('INSERT INTO agents (id, conversation_id, created_at) VALUES (?, ?, ?)')
        .run(crypto.randomUUID(), id, at);
    })();
    return this.emitUpsert(id);
  }

  async update(id: string, change: { title?: string | undefined; model?: ModelId | undefined }) {
    const row = this.row(id);
    if (!row) throw new NotFound(`No conversation ${id}`);
    if (change.model && change.model !== row.model) {
      await this.models.prepare(change.model);
      // CS7: not halfway through an answer.
      const s = this.pool.runState(id);
      if (s?.running || s?.queued)
        throw new Conflict("Can't change the model while the agent is working");
      if (s) await (await this.pool.get(id)).setModel(change.model);
      this.db.query('UPDATE conversations SET model = ? WHERE id = ?').run(change.model, id);
    }
    if (change.title !== undefined) {
      this.db
        .query('UPDATE conversations SET title = ?, title_set_by_user = 1 WHERE id = ?')
        .run(change.title, id);
    }
    return this.emitUpsert(id);
  }

  async send(
    id: string,
    input: SendMessageRequest,
    { preserveTitle = false } = {},
  ): Promise<SendMessageResponse> {
    const msg = SendMessageRequest.parse(input);
    if (!this.row(id)) throw new NotFound(`No conversation ${id}`);
    const running = this.sends.get(id) ?? new Map<string, Promise<SendMessageResponse>>();
    this.sends.set(id, running);
    const earlier = running.get(msg.requestId);
    if (earlier) return earlier;
    const tail = this.sendTails.get(id) ?? Promise.resolve();
    const send = tail.then(() => this.sendOnce(id, msg, preserveTitle));
    const settled = send.catch(() => undefined);
    running.set(msg.requestId, send);
    this.sendTails.set(id, settled);
    try {
      return await send;
    } finally {
      running.delete(msg.requestId);
      if (running.size === 0) this.sends.delete(id);
      if (this.sendTails.get(id) === settled) this.sendTails.delete(id);
    }
  }

  async inputPlacement(id: string, requestId: string) {
    if (!this.row(id) || !existsSync(conversationFile(this.dataDir, id))) return;
    return (await this.pool.get(id)).inputPlacement(requestId);
  }

  private async sendOnce(
    id: string,
    msg: SendMessageRequest,
    preserveTitle: boolean,
  ): Promise<SendMessageResponse> {
    if (!this.row(id)) throw new NotFound(`No conversation ${id}`);
    const agent = this.agentOf(id);
    if (!agent) throw new NotFound(`No conversation ${id}`);
    const saved = this.shares.request(id, msg.requestId);
    if (saved?.submission_id) return { submissionId: saved.submission_id };

    // Preserve idempotency for messages sent before Annex kept its own send receipts, and
    // when Pi accepted the message just before Annex stopped.
    if (existsSync(conversationFile(this.dataDir, id))) {
      const earlier = await (await this.pool.get(id)).submissionByRequest(msg.requestId);
      if (earlier) {
        this.shares.recordSubmission(id, msg.requestId, earlier);
        return earlier;
      }
    }

    if (!saved) {
      // Count the last answer first, so a message sent right after it sees its cost.
      await this.refreshSpend(id, false);
      this.budget?.check(id);
      if (msg.shares?.length) {
        const sources = await Promise.all(
          msg.shares.map(({ path }) => prepareShare(path, this.sharePolicy)),
        );
        if (this.sharedFiles.needsFreshStart(id)) await this.waitForIdle(id);
        if (!this.row(id)) throw new NotFound(`No conversation ${id}`);
        await this.sharedFiles.ensureRunning(id, agent, true);
        await this.sharedFiles.withDisk(async () => {
          if (!this.row(id)) throw new NotFound(`No conversation ${id}`);
          const handle = await this.sharedFiles.ensureRunning(id, agent, false);
          const bytes = sources.reduce((sum, source) => sum + source.size, 0);
          this.sharedFiles.checkHeadroom(bytes, await this.sandboxes.diskHeadroom(agent));
          const rows: ShareRow[] = sources.map((source, position) => ({
            id: crypto.randomUUID(),
            conversation_id: id,
            request_id: msg.requestId,
            name: source.name,
            kind: source.kind,
            real_path: source.path,
            status: 'pending',
            created_at: this.now().toISOString(),
            position,
            guest_identity: null,
          }));
          const interrupted = this.shares
            .rows(id, msg.requestId)
            .filter((row) => row.status === 'pending');
          if (interrupted.length) await this.sharedFiles.discardPending(id, interrupted, handle);
          this.shares.insertPending(rows);
          try {
            await this.sharedFiles.copyIn(handle, rows, sources);
            if (!this.row(id)) throw new NotFound(`No conversation ${id}`);
            this.shares.complete(id, msg.requestId, msg);
          } catch (error) {
            try {
              await this.sharedFiles.discardPending(id, rows, handle);
            } catch (cleanup) {
              this.log('could not remove pending shares', {
                conversationId: id,
                error: String(cleanup),
              });
            }
            throw error;
          } finally {
            await this.sharedFiles.refresh(id, handle);
          }
        });
      } else if (this.sharedFiles.needsFreshStart(id)) {
        await this.waitForIdle(id);
        if (!this.row(id)) throw new NotFound(`No conversation ${id}`);
        await this.sharedFiles.ensureRunning(id, agent, true);
      }
    }
    if (!this.row(id)) throw new NotFound(`No conversation ${id}`);
    const content = saved?.content ?? msg.content;
    const mode = saved ? saved.mode : msg.mode;
    const shares = this.shares.messageShares(id, msg.requestId);
    const names = new Intl.ListFormat('en').format(shares.map((share) => share.name));
    const label = content || names;
    const lease = await this.pool.lease(id);
    try {
      await this.pool.refreshInstructions(id);
      this.db
        .query(
          `UPDATE conversations SET needs_recovery = 1, last_active_at = ?,
             title = CASE WHEN title_set_by_user = 0 AND title = ? THEN COALESCE(?, title) ELSE title END,
             preview = ?
           WHERE id = ?`,
        )
        .run(
          this.now().toISOString(),
          DEFAULT_TITLE,
          preserveTitle ? null : titleFrom(label),
          previewFrom(label),
          id,
        );
      this.sandboxes.noteUse(agent, this.now().getTime());
      const note = shareNote(shares);
      const result = await lease.harness.submit({
        requestId: msg.requestId,
        content,
        ...(note ? { shareNote: note } : {}),
        ...(mode ? { mode } : {}),
      });
      this.shares.recordSubmission(id, msg.requestId, result);
      if (this.row(id)) this.emitUpsert(id);
      return result;
    } finally {
      lease.release();
    }
  }

  private async waitForIdle(id: string): Promise<void> {
    if (!this.isWorking(id)) return;
    const lease = await this.pool.lease(id);
    let stop: (() => void) | undefined;
    let stopDelete: (() => void) | undefined;
    try {
      await new Promise<void>((resolve) => {
        stop = lease.harness.onRunState((state) => {
          if (!state.running && !state.queued) resolve();
        });
        stopDelete = this.onDeleted(id, resolve);
        if (!this.row(id)) resolve();
      });
    } finally {
      stop?.();
      stopDelete?.();
      lease.release();
    }
  }

  async abort(id: string): Promise<void> {
    if (!this.row(id)) throw new NotFound(`No conversation ${id}`);
    if (!this.pool.runState(id)) return; // not open: nothing running
    // Pi's abort cancels the running step's signal; stopAll makes sure its command ends within 5 s.
    await Promise.all([(await this.pool.get(id)).abort(), this.steps.stopAll(id, 'user')]);
  }

  /** CS10: gone from the list at once; files removed before returning. */
  async delete(id: string): Promise<void> {
    if (!this.row(id)) throw new NotFound(`No conversation ${id}`);
    this.db
      .query('UPDATE conversations SET deleted_at = ? WHERE id = ?')
      .run(this.now().toISOString(), id);
    this.emit({ type: 'remove', id });
    for (const cb of this.deletedListeners.get(id) ?? []) cb();
    this.deletedListeners.delete(id);
    await this.finishDelete(id);
  }

  /**
   * Also runs again at startup for a delete a crash cut off, so every step is safe to repeat. The agent
   * row goes last, after its sandbox is destroyed, so a retry still knows which sandbox to remove.
   */
  private async finishDelete(id: string): Promise<void> {
    await this.sendTails.get(id);
    await this.steps.stopAll(id, 'delete');
    await this.pool.forget(id);
    const agentId = this.agentOf(id);
    if (agentId) await this.sandboxes.destroy(agentId);
    const file = conversationFile(this.dataDir, id);
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
    await this.onForget(id);
    this.db.transaction(() => {
      this.db.query('DELETE FROM agents WHERE conversation_id = ?').run(id);
      this.db.query('DELETE FROM conversations WHERE id = ?').run(id);
    })();
  }

  /** An answer is running or waiting to run. */
  isWorking(id: string): boolean {
    const s = this.pool.runState(id);
    return Boolean(s?.running || s?.queued);
  }

  /** Tell list watchers the summary changed (e.g. a folder was granted). */
  touch(id: string): void {
    if (this.row(id)) this.emitUpsert(id);
  }

  /** Make sure these conversations are reopened at startup, e.g. ones with a step cut off by a crash. */
  markForRecovery(ids: readonly string[]): void {
    const q = this.db.query(
      'UPDATE conversations SET needs_recovery = 1 WHERE id = ? AND deleted_at IS NULL',
    );
    for (const id of new Set(ids)) q.run(id);
  }

  // ---------- run state from the pool ----------

  onRunState(id: string, s: RunState): void {
    if (!s.running) this.refusals.delete(id); // the answer ended: the count starts again
    const row = this.row(id);
    if (!row) return;
    if (!s.running && s.queued === 0) {
      this.db
        .query(
          'UPDATE conversations SET needs_recovery = 0, last_active_at = ?, preview = COALESCE(?, preview) WHERE id = ?',
        )
        .run(this.now().toISOString(), previewFrom(s.lastText), id);
    }
    this.emitUpsert(id);
    // Each change of state is a step or an answer saved: count what it cost (CS4).
    void this.refreshSpend(id, s.running).catch((error: unknown) =>
      this.log('could not count spending', { conversationId: id, error: String(error) }),
    );
  }

  /**
   * A step was refused by the Locked "always no" list (owner 2026-11-12).
   * After 3 in one answer, the answer stops with a plain note, instead of Alex hunting for a
   * workaround. Counted by tool call, so the check repeated after a restart (D-HA2) counts once.
   */
  noteLockedRefusal(id: string, toolCallId: string): void {
    const seen = this.refusals.get(id) ?? new Set<string>();
    seen.add(toolCallId);
    this.refusals.set(id, seen);
    if (seen.size !== REFUSALS_BEFORE_STOP || !this.pool.runState(id)?.running) return;
    this.log('3 steps refused by the always-no list: stopping the answer', { conversationId: id });
    const note = `${this.agentName} tried ${String(REFUSALS_BEFORE_STOP)} commands that aren't allowed, so it stopped. Tell it what you'd like instead.`;
    // Not awaited: the refusal is answered first, then the answer stops (as the spending stop does).
    // It waits for the refused step to be saved, so that step reads "Not allowed", not "Stopped".
    void (async () => {
      const harness = await this.pool.get(id);
      await saved(harness, toolCallId, REFUSAL_SAVE_WAIT_MS);
      await Promise.all([harness.abort(note), this.steps.stopAll(id, 'user')]);
    })().catch((error: unknown) =>
      this.log('could not stop the answer after refusals', {
        conversationId: id,
        error: String(error),
      }),
    );
  }

  /**
   * Records what the open conversation has cost (Pi's `usage`, `cost.total`). While an answer runs and
   * spending is past 120% of a limit (the hard ceiling, Q2b), the answer is stopped.
   */
  private async refreshSpend(id: string, running: boolean): Promise<void> {
    if (!this.budget || !this.pool.runState(id)) return;
    const { costUsd } = await (await this.pool.get(id)).usage();
    const before = this.budget.spentOf(id);
    const { spentUsd, overCeiling } = this.budget.record(id, costUsd);
    if (spentUsd !== before && this.row(id)) this.emitUpsert(id);
    if (running && overCeiling && this.pool.runState(id)?.running && !this.budgetStops.has(id)) {
      this.budgetStops.add(id);
      this.log('spending limit reached: stopping the answer', { conversationId: id, spentUsd });
      try {
        let reason = 'Spending limit reached.';
        try {
          this.budget.check(id);
        } catch (error) {
          if (!(error instanceof BudgetExceeded)) throw error;
          reason = error.message;
        }
        await Promise.all([
          (await this.pool.get(id)).abort(`Stopped: spending limit reached. ${reason}`),
          this.steps.stopAll(id, 'user'),
        ]);
      } finally {
        this.budgetStops.delete(id);
      }
    }
  }

  // ---------- startup ----------

  /** Finish interrupted deletes, then reopen conversations that were mid-answer (HP2). */
  async recoverOnBoot(log?: (msg: string, extra?: Record<string, unknown>) => void): Promise<void> {
    const deleted = this.db
      .query<{ id: string }, []>('SELECT id FROM conversations WHERE deleted_at IS NOT NULL')
      .all();
    for (const { id } of deleted) await this.finishDelete(id);
    const pending = this.db
      .query<{ id: string }, []>(
        'SELECT id FROM conversations WHERE needs_recovery = 1 AND deleted_at IS NULL',
      )
      .all();
    const queue = [...pending];
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        try {
          await this.pool.get(next.id);
          log?.('recovering conversation', { conversationId: next.id });
        } catch (error) {
          log?.('recovery failed', { conversationId: next.id, error: String(error) });
          this.emitUpsert(next.id);
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  }

  // ---------- events ----------

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onDeleted(id: string, cb: () => void): () => void {
    let set = this.deletedListeners.get(id);
    if (!set) this.deletedListeners.set(id, (set = new Set()));
    set.add(cb);
    return () => set.delete(cb);
  }

  private emit(event: ListEvent): void {
    for (const l of this.listeners) l(event);
  }

  private emitUpsert(id: string): ConversationSummary {
    const summary = this.get(id);
    this.emit({ type: 'upsert', conversation: summary });
    return summary;
  }
}
