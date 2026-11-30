/**
 * The SandboxManager's own records: `DATA_DIR/sandboxes.sqlite`.
 * The manager is the only writer. Migrations are numbered and tracked in `user_version`.
 */
import { openDatabase, type SqlDatabase } from '../../runtime/sqlite.ts';
import type { AgentActivity, MountSpec, NetworkPolicy, SandboxNotice } from './contract.ts';

/** `deleted` is a clear-away tombstone. An absent row represents `none`. */
export type StoredState =
  | 'starting'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'resuming'
  | 'stopping'
  | 'stopped'
  | 'deleting'
  | 'deleted'
  | 'broken';

export interface SandboxRecord {
  agentId: string;
  runtime: string;
  runtimeName: string;
  state: StoredState;
  stateChangedAt: number;
  imageDigest: string | null;
  memoryMb: number;
  cpus: number;
  /** As of the last fresh start. */
  mounts: MountSpec[];
  network: NetworkPolicy;
  activity: AgentActivity;
  lastActiveAt: number;
  lastUsedAt: number | null;
  pausedAt: number | null;
  awaitingUserUntil: number | null;
  lastToolCallId: string | null;
  notice: SandboxNotice | null;
  /** A replacement sandbox still owes its first handle the cleared notice. */
  clearNoticePending: boolean;
  /** Automatic removal failed repeatedly. Leave the disk for manual recovery. */
  clearFailed: boolean;
  diskBytes: number;
  error: string | null;
  /** Commands seen running at the last pause, for the cold-start notice (SR7). */
  pausedProcesses: string[];
  /** Tool calls whose command is in flight; after a crash they are reported interrupted. */
  runningToolCalls: string[];
}

const MIGRATIONS: string[] = [
  `CREATE TABLE sandboxes (
     agent_id TEXT PRIMARY KEY,
     runtime TEXT NOT NULL,
     runtime_name TEXT NOT NULL UNIQUE,
     state TEXT NOT NULL,
     state_changed_at INTEGER NOT NULL,
     image_digest TEXT,
     memory_mb INTEGER NOT NULL,
     cpus INTEGER NOT NULL,
     mounts_json TEXT NOT NULL,
     network_json TEXT NOT NULL,
     activity TEXT NOT NULL,
     last_active_at INTEGER NOT NULL,
     awaiting_user_until INTEGER,
     finished_at INTEGER,
     last_tool_call_id TEXT,
     notice_json TEXT,
     disk_bytes INTEGER NOT NULL DEFAULT 0,
     error TEXT,
     paused_processes_json TEXT NOT NULL DEFAULT '[]'
   )`,
  `ALTER TABLE sandboxes ADD COLUMN running_tool_calls_json TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE sandboxes ADD COLUMN last_used_at INTEGER`,
  `ALTER TABLE sandboxes ADD COLUMN paused_at INTEGER;
   ALTER TABLE sandboxes ADD COLUMN clear_notice_pending INTEGER NOT NULL DEFAULT 0;
   UPDATE sandboxes SET paused_at = state_changed_at WHERE state = 'paused';
   UPDATE sandboxes SET activity = 'idle' WHERE activity = 'finished'`,
  `ALTER TABLE sandboxes ADD COLUMN clear_failed INTEGER NOT NULL DEFAULT 0;
   UPDATE sandboxes SET last_used_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
     WHERE last_used_at IS NULL AND state NOT IN ('deleting', 'deleted')`,
];

interface Row {
  agent_id: string;
  runtime: string;
  runtime_name: string;
  state: StoredState;
  state_changed_at: number;
  image_digest: string | null;
  memory_mb: number;
  cpus: number;
  mounts_json: string;
  network_json: string;
  activity: AgentActivity;
  last_active_at: number;
  last_used_at: number | null;
  paused_at: number | null;
  awaiting_user_until: number | null;
  last_tool_call_id: string | null;
  notice_json: string | null;
  clear_notice_pending: number;
  clear_failed: number;
  disk_bytes: number;
  error: string | null;
  paused_processes_json: string;
  running_tool_calls_json: string;
}

const fromRow = (r: Row): SandboxRecord => ({
  agentId: r.agent_id,
  runtime: r.runtime,
  runtimeName: r.runtime_name,
  state: r.state,
  stateChangedAt: r.state_changed_at,
  imageDigest: r.image_digest,
  memoryMb: r.memory_mb,
  cpus: r.cpus,
  mounts: JSON.parse(r.mounts_json) as MountSpec[],
  network: JSON.parse(r.network_json) as NetworkPolicy,
  activity: r.activity,
  lastActiveAt: r.last_active_at,
  lastUsedAt: r.last_used_at,
  pausedAt: r.paused_at,
  awaitingUserUntil: r.awaiting_user_until,
  lastToolCallId: r.last_tool_call_id,
  notice: r.notice_json ? (JSON.parse(r.notice_json) as SandboxNotice) : null,
  clearNoticePending: r.clear_notice_pending === 1,
  clearFailed: r.clear_failed === 1,
  diskBytes: r.disk_bytes,
  error: r.error,
  pausedProcesses: JSON.parse(r.paused_processes_json) as string[],
  runningToolCalls: JSON.parse(r.running_tool_calls_json) as string[],
});

const toRow = (s: SandboxRecord): Row => ({
  agent_id: s.agentId,
  runtime: s.runtime,
  runtime_name: s.runtimeName,
  state: s.state,
  state_changed_at: s.stateChangedAt,
  image_digest: s.imageDigest,
  memory_mb: s.memoryMb,
  cpus: s.cpus,
  mounts_json: JSON.stringify(s.mounts),
  network_json: JSON.stringify(s.network),
  activity: s.activity,
  last_active_at: s.lastActiveAt,
  last_used_at: s.lastUsedAt,
  paused_at: s.pausedAt,
  awaiting_user_until: s.awaitingUserUntil,
  last_tool_call_id: s.lastToolCallId,
  notice_json: s.notice ? JSON.stringify(s.notice) : null,
  clear_notice_pending: Number(s.clearNoticePending),
  clear_failed: Number(s.clearFailed),
  disk_bytes: s.diskBytes,
  error: s.error,
  paused_processes_json: JSON.stringify(s.pausedProcesses),
  running_tool_calls_json: JSON.stringify(s.runningToolCalls),
});

const COLUMNS = Object.keys(toRow({} as SandboxRecord));

export class SandboxRecords {
  private readonly db: SqlDatabase;

  constructor(path: string) {
    this.db = openDatabase(path);
    migrate(this.db);
  }

  all(): SandboxRecord[] {
    return this.db.query<Row, []>('SELECT * FROM sandboxes').all().map(fromRow);
  }

  /** Insert or replace the whole record. */
  save(record: SandboxRecord): void {
    const cols = COLUMNS.join(', ');
    const vals = COLUMNS.map((c) => `$${c}`).join(', ');
    this.db
      .query(`INSERT OR REPLACE INTO sandboxes (${cols}) VALUES (${vals})`)
      .run(toRow(record) as unknown as Record<string, string | number | null>);
  }

  remove(agentId: string): void {
    this.db.query('DELETE FROM sandboxes WHERE agent_id = $agent_id').run({ agent_id: agentId });
  }

  close(): void {
    this.db.close();
  }
}

export function migrate(db: SqlDatabase): void {
  const { user_version: version } = db
    .query<{ user_version: number }, []>('PRAGMA user_version')
    .get() ?? { user_version: 0 };
  for (let i = version; i < MIGRATIONS.length; i++) {
    const sql = MIGRATIONS[i];
    if (sql === undefined) break;
    db.transaction(() => {
      db.run(sql);
      db.run(`PRAGMA user_version = ${String(i + 1)}`);
    })();
  }
}
