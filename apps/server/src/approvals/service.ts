/**
 * ApprovalService, MVP build step 2: the permission check for every tool call,
 * approval requests ("ask"), and your Approve once / Decline.
 *
 * Order: Locked → fixed hand-offs → Sandbox free / Balanced → your approvals → otherwise ask.
 * Your approval can never override "always no".
 *
 * Safe to repeat (D-HA2): Pi asks again after a crash while the check waits. Asking twice
 * for the same call reuses the pending request; an approval is used up (`consumed`) in one database
 * transaction, so a repeated check finds it used and asks you again. A step therefore runs at most
 * once per approval.
 *
 * Only you can create an approval, through `decide`, which only the HTTP route calls (invariant 7).
 * The model can only cause a pending request.
 */
import { createHash } from 'node:crypto';
import type { Approval, ApprovalStatus } from '@alexagent/protocol';
import { Conflict, NotFound } from '../conversations/errors.ts';
import type { SqlDatabase } from '../runtime/sqlite.ts';
import {
  issueTicket,
  type PermissionDecision,
  type PermissionGate,
  type PermissionRequest,
} from './gate.ts';
import {
  sandboxFreeRule,
  folderOf,
  lockedDeny,
  NO_WORKSPACE,
  summaryOf,
  type Workspace,
} from './rules.ts';

/** fixed message formats the model is told about. */
export const askMessage = (id: string) =>
  `This step needs the user's approval (request ${id}). Stop here and wait. When it is approved you will receive "Approved ${id}"; then retry the same step with the same arguments.`;
export const denyMessage = (reason: string) =>
  `This step is not allowed: ${reason}. Do not retry it. Do not suggest accessing the same resource by another route, including asking the user to share it as a folder. Explain why this step is not allowed.`;
export const approvedMessage = (id: string) => `Approved ${id}`;
export const declinedMessage = (id: string, note?: string) =>
  note ? `Declined ${id}: ${note}` : `Declined ${id}`;

type Row = {
  id: string;
  conversation_id: string;
  tool_call_id: string;
  tool: string;
  runs_in: string;
  summary: string;
  folder: string;
  args_json: string;
  args_hash: string;
  status: ApprovalStatus;
  scope: string | null;
  note: string | null;
  created_at: string;
  decided_at: string | null;
  consumed_at: string | null;
  followup_sent_at: string | null;
};

export function migrateApprovals(db: SqlDatabase): void {
  // / `followup_sent_at`: the "Approved/Declined" message was
  // submitted; unset rows are re-sent at startup. Lapsing (`expires_at`) comes later.
  db.run(`
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      runs_in TEXT NOT NULL,
      summary TEXT NOT NULL,
      folder TEXT NOT NULL,
      args_json TEXT NOT NULL,
      args_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'consumed', 'denied')),
      scope TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      consumed_at TEXT,
      expires_at TEXT,
      followup_sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS approvals_status ON approvals (conversation_id, status);
    CREATE INDEX IF NOT EXISTS approvals_grant ON approvals (conversation_id, status, args_hash);
  `);
}

/** JSON with sorted keys, so equal arguments always hash the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export const argsHash = (tool: string, args: unknown) =>
  createHash('sha256').update(canonical({ tool, args })).digest('hex');

const MAX_ARGS_JSON = 32 * 1024;

export type ToolHandOff = Readonly<{
  tool: string;
  to: 'memory';
  lockedText: 'skip' | 'check';
}>;

export type ApprovalServiceDeps = {
  db: SqlDatabase;
  /** Fixed by the app at startup, after checking the registered tools. */
  handOffs?: readonly ToolHandOff[];
  /** Submits the follow-up message as you would, idempotently on `requestId`. */
  sendFollowUp(conversationId: string, requestId: string, content: string): Promise<void>;
  /** A step was refused by the Locked list: 3 in one answer stop it. */
  lockedRefused?(conversationId: string, toolCallId: string): void;
  /** The ApprovalService sends `awaiting-user` itself, because it owns that state. */
  awaitingUser(conversationId: string): void;
  changed?(conversationId: string): void;
  /** Read current folders and network presets at every check (D-HA2). Default: empty, offline. */
  workspaceOf?(conversationId: string): Workspace;
  now?: () => Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
};

export class ApprovalService implements PermissionGate {
  private readonly deps: ApprovalServiceDeps;
  private readonly listeners = new Map<string, Set<(a: Approval) => void>>();
  private readonly handOffs: ReadonlyMap<string, ToolHandOff>;
  private readonly now: () => Date;

  constructor(deps: ApprovalServiceDeps) {
    this.deps = deps;
    this.handOffs = new Map(deps.handOffs?.map((handOff) => [handOff.tool, { ...handOff }]));
    this.now = deps.now ?? (() => new Date());
  }

  // ---------- the permission check ----------

  check(call: PermissionRequest): Promise<PermissionDecision> {
    const handOff = this.handOffs.get(call.tool);
    const denied = lockedDeny(
      call.tool,
      call.args,
      call.runsIn === 'none' ? handOff?.lockedText : undefined,
    );
    if (denied) {
      this.deps.lockedRefused?.(call.conversationId, call.toolCallId);
      return Promise.resolve({ kind: 'block', message: denyMessage(denied) });
    }
    if (handOff) {
      if (call.runsIn !== 'none')
        return Promise.resolve({ kind: 'block', message: 'This tool must run without a sandbox.' });
      this.deps.log?.('tool permission handed off', {
        tool: call.tool,
        conversationId: call.conversationId,
        toolCallId: call.toolCallId,
      });
      return Promise.resolve({
        kind: 'allow',
        ticket: issueTicket(call, { handedTo: handOff.to }),
      });
    }

    const ws = this.deps.workspaceOf?.(call.conversationId) ?? NO_WORKSPACE;
    const rule = sandboxFreeRule(call.tool, call.args, call.runsIn, ws);
    if (rule.kind === 'deny')
      return Promise.resolve({ kind: 'block', message: denyMessage(rule.reason) });
    if (rule.kind === 'allow') return Promise.resolve({ kind: 'allow', ticket: issueTicket(call) });

    const hash = argsHash(call.tool, call.args);
    const used = this.consumeGrant(call.conversationId, hash);
    if (used) {
      this.emit(used);
      return Promise.resolve({ kind: 'allow', ticket: issueTicket(call, { approvalId: used.id }) });
    }

    const { row, created } = this.ask(call, hash, ws);
    if (created) this.emit(row);
    this.deps.awaitingUser(call.conversationId);
    return Promise.resolve({ kind: 'block', message: askMessage(row.id) });
  }

  /** Uses up one matching approval, atomically (AS4). Exactly the same tool and arguments. */
  private consumeGrant(conversationId: string, hash: string): Row | undefined {
    const { db } = this.deps;
    return db.transaction(() => {
      const grant = db
        .query<Row, [string, string]>(
          `SELECT * FROM approvals WHERE conversation_id = ? AND args_hash = ? AND status = 'approved'
           ORDER BY decided_at LIMIT 1`,
        )
        .get(conversationId, hash);
      if (!grant) return undefined;
      const at = this.now().toISOString();
      db.query(`UPDATE approvals SET status = 'consumed', consumed_at = ? WHERE id = ?`).run(
        at,
        grant.id,
      );
      return { ...grant, status: 'consumed' as const, consumed_at: at };
    })();
  }

  /** Reuses a pending request for the same call (or the same exact step), so a retry or a repeated check makes no second card. */
  private ask(
    call: PermissionRequest,
    hash: string,
    ws: Workspace,
  ): { row: Row; created: boolean } {
    const { db } = this.deps;
    return db.transaction(() => {
      const existing = db
        .query<Row, [string, string, string]>(
          `SELECT * FROM approvals WHERE conversation_id = ? AND status = 'pending'
             AND (tool_call_id = ? OR args_hash = ?)
           ORDER BY created_at LIMIT 1`,
        )
        .get(call.conversationId, call.toolCallId, hash);
      if (existing) return { row: existing, created: false };
      const argsJson = JSON.stringify(call.args ?? {});
      const row: Row = {
        id: crypto.randomUUID(),
        conversation_id: call.conversationId,
        tool_call_id: call.toolCallId,
        tool: call.tool,
        runs_in: call.runsIn,
        summary: summaryOf(call.tool, call.args),
        folder: folderOf(call.args, ws),
        args_json: argsJson.length > MAX_ARGS_JSON ? argsJson.slice(0, MAX_ARGS_JSON) : argsJson,
        args_hash: hash,
        status: 'pending',
        scope: null,
        note: null,
        created_at: this.now().toISOString(),
        decided_at: null,
        consumed_at: null,
        followup_sent_at: null,
      };
      db.query(
        `INSERT INTO approvals (id, conversation_id, tool_call_id, tool, runs_in, summary, folder,
           args_json, args_hash, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      ).run(
        row.id,
        row.conversation_id,
        row.tool_call_id,
        row.tool,
        row.runs_in,
        row.summary,
        row.folder,
        row.args_json,
        row.args_hash,
        row.created_at,
      );
      return { row, created: true };
    })();
  }

  // ---------- your decision ----------

  /**
   * Approve once, or Decline with an optional note. Repeating the decision already made is a no-op;
   * a different one is a Conflict (409). Then the follow-up message is submitted with
   * `requestId = approval id`, so it can never be posted twice (D-AS4).
   */
  async decide(
    approvalId: string,
    d: { decision: 'approve' | 'decline'; note?: string | undefined },
  ): Promise<Approval> {
    const { db } = this.deps;
    const target: ApprovalStatus = d.decision === 'approve' ? 'approved' : 'denied';
    const note = d.decision === 'decline' && d.note ? d.note : null;
    const outcome = db.transaction(() => {
      const row = this.row(approvalId);
      if (!row) throw new NotFound(`No approval ${approvalId}`);
      if (row.status !== 'pending') {
        const same =
          d.decision === 'approve'
            ? row.status === 'approved' || row.status === 'consumed'
            : row.status === 'denied';
        if (!same) throw new Conflict(`This request was already ${row.status}`);
        return { row, changed: false };
      }
      const at = this.now().toISOString();
      db.query(
        `UPDATE approvals SET status = ?, scope = ?, note = ?, decided_at = ? WHERE id = ? AND status = 'pending'`,
      ).run(target, d.decision === 'approve' ? 'once' : null, note, at, approvalId);
      return {
        row: {
          ...row,
          status: target,
          scope: d.decision === 'approve' ? 'once' : null,
          note,
          decided_at: at,
        },
        changed: true,
      };
    })();
    if (outcome.changed) this.emit(outcome.row);
    await this.sendFollowUp(outcome.row);
    return toApproval(this.row(approvalId) ?? outcome.row);
  }

  private async sendFollowUp(row: Row): Promise<void> {
    if (row.followup_sent_at || row.status === 'pending') return;
    const content =
      row.status === 'denied'
        ? declinedMessage(row.id, row.note ?? undefined)
        : approvedMessage(row.id);
    try {
      await this.deps.sendFollowUp(row.conversation_id, row.id, content);
      this.deps.db
        .query('UPDATE approvals SET followup_sent_at = ? WHERE id = ?')
        .run(this.now().toISOString(), row.id);
    } catch (error) {
      // Left unsent; startup sends it again.
      this.deps.log?.('approval follow-up not sent', { approvalId: row.id, error: String(error) });
    }
  }

  /** At startup: a crash between your decision and its follow-up message must not lose the follow-up. */
  async resendFollowUps(): Promise<number> {
    const rows = this.deps.db
      .query<Row, []>(
        `SELECT a.* FROM approvals a JOIN conversations c ON c.id = a.conversation_id
         WHERE a.status != 'pending' AND a.followup_sent_at IS NULL AND c.deleted_at IS NULL`,
      )
      .all();
    for (const row of rows) await this.sendFollowUp(row);
    return rows.length;
  }

  // ---------- reads and events ----------

  private row(id: string): Row | undefined {
    return (
      this.deps.db.query<Row, [string]>('SELECT * FROM approvals WHERE id = ?').get(id) ?? undefined
    );
  }

  get(id: string): Approval | undefined {
    const row = this.row(id);
    return row ? toApproval(row) : undefined;
  }

  list(conversationId: string, status?: ApprovalStatus): Approval[] {
    const rows = status
      ? this.deps.db
          .query<Row, [string, string]>(
            'SELECT * FROM approvals WHERE conversation_id = ? AND status = ? ORDER BY created_at',
          )
          .all(conversationId, status)
      : this.deps.db
          .query<Row, [string]>(
            'SELECT * FROM approvals WHERE conversation_id = ? ORDER BY created_at',
          )
          .all(conversationId);
    return rows.map(toApproval);
  }

  hasPending(conversationId: string): boolean {
    return (
      (this.deps.db
        .query<{ n: number }, [string]>(
          `SELECT COUNT(*) AS n FROM approvals WHERE conversation_id = ? AND status = 'pending'`,
        )
        .get(conversationId)?.n ?? 0) > 0
    );
  }

  /** With its conversation (CS10). */
  deleteFor(conversationId: string): void {
    this.deps.db.query('DELETE FROM approvals WHERE conversation_id = ?').run(conversationId);
    this.listeners.delete(conversationId);
  }

  subscribe(conversationId: string, cb: (a: Approval) => void): () => void {
    let set = this.listeners.get(conversationId);
    if (!set) this.listeners.set(conversationId, (set = new Set()));
    set.add(cb);
    return () => set.delete(cb);
  }

  private emit(row: Row): void {
    this.deps.changed?.(row.conversation_id);
    const approval = toApproval(row);
    for (const cb of this.listeners.get(row.conversation_id) ?? []) cb(approval);
  }
}

function toApproval(row: Row): Approval {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    tool: row.tool,
    command: row.summary,
    folder: row.folder,
    status: row.status,
    ...(row.note ? { note: row.note } : {}),
    createdAt: row.created_at,
    ...(row.decided_at ? { decidedAt: row.decided_at } : {}),
  };
}
