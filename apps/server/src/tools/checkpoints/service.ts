/**
 * CheckpointService (R14): undo points of a folder, kept in a separate git repository
 * at `DATA_DIR/checkpoints/<C>`, run by the server on the Mac, never inside a sandbox.
 *
 * - The folder's own `.git` is never touched: the shadow repository has its own git dir.
 * - git records links as links and never follows them.
 * - git runs with no user or system config and no hooks, so nothing in the folder or in your git setup
 *   can change what it does.
 *
 * code rule: only this folder and tools/sandbox/ may start processes.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Checkpoint } from '@alexagent/protocol';
import type { SqlDatabase } from '../../runtime/sqlite.ts';

export function migrateCheckpoints(db: SqlDatabase): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      git_commit TEXT NOT NULL,
      tool_call_id TEXT,
      label TEXT NOT NULL,
      folder TEXT NOT NULL,
      created_at TEXT NOT NULL,
      files_changed INTEGER NOT NULL,
      state_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS checkpoints_list ON checkpoints (conversation_id, created_at DESC);
  `);
}

type Row = {
  id: string;
  conversation_id: string;
  git_commit: string;
  tool_call_id: string | null;
  label: string;
  folder: string;
  created_at: string;
  files_changed: number;
  state_json: string;
};

/** Never part of an undo point. */
const EXCLUDES = ['node_modules/', '.venv/', 'dist/', '.alexagent-*.tmp'];

const GIT_ENV = {
  PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
  LANG: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
};
const GIT_SETTINGS = [
  'core.hooksPath=/dev/null',
  'core.symlinks=true',
  'core.autocrlf=false',
  'core.fsmonitor=false',
  'commit.gpgsign=false',
  'user.name=AlexAgent',
  'user.email=alexagent@localhost',
].flatMap((s) => ['-c', s]);

export class CheckpointError extends Error {}

export class CheckpointService {
  private readonly db: SqlDatabase;
  private readonly dataDir: string;
  private readonly listeners = new Map<string, Set<(c: Checkpoint) => void>>();

  constructor(deps: { db: SqlDatabase; dataDir: string }) {
    this.db = deps.db;
    this.dataDir = deps.dataDir;
  }

  private gitDir(conversationId: string): string {
    return join(this.dataDir, 'checkpoints', conversationId);
  }

  private async git(conversationId: string, root: string, args: string[]): Promise<string> {
    const proc = Bun.spawn(
      [
        'git',
        `--git-dir=${this.gitDir(conversationId)}`,
        `--work-tree=${root}`,
        ...GIT_SETTINGS,
        ...args,
      ],
      { cwd: root, env: GIT_ENV, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' },
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new CheckpointError(`git ${args[0] ?? ''} failed: ${err.trim()}`);
    return out;
  }

  private async ensureRepo(conversationId: string, root: string): Promise<void> {
    const dir = this.gitDir(conversationId);
    mkdirSync(dir, { recursive: true });
    await this.git(conversationId, root, ['init', '--quiet']);
    mkdirSync(join(dir, 'info'), { recursive: true });
    writeFileSync(join(dir, 'info', 'exclude'), `${EXCLUDES.join('\n')}\n`);
  }

  /**
   * Takes an undo point of `root`. `id` lets a caller that may be resumed after a crash name it in
   * advance; an existing undo point with that id is returned as it is. `state` is saved with it and
   * handed back on restore (the staging manifest, so the review matches the restored folder).
   */
  async take(input: {
    conversationId: string;
    root: string;
    label: string;
    state: unknown;
    id?: string;
    toolCallId?: string;
  }): Promise<Checkpoint> {
    const id = input.id ?? crypto.randomUUID();
    const existing = this.get(id);
    if (existing) return existing;
    await this.ensureRepo(input.conversationId, input.root);
    await this.git(input.conversationId, input.root, ['add', '--all', '.']);
    await this.git(input.conversationId, input.root, [
      'commit',
      '--quiet',
      '--allow-empty',
      '--no-verify',
      '-m',
      input.label,
    ]);
    const commit = (await this.git(input.conversationId, input.root, ['rev-parse', 'HEAD'])).trim();
    const changed = (
      await this.git(input.conversationId, input.root, [
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '-r',
        '--root',
        'HEAD',
      ])
    )
      .split('\n')
      .filter(Boolean).length;
    this.db
      .query(
        `INSERT OR IGNORE INTO checkpoints
           (id, conversation_id, git_commit, tool_call_id, label, folder, created_at, files_changed, state_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.conversationId,
        commit,
        input.toolCallId ?? null,
        input.label,
        input.root,
        new Date().toISOString(),
        changed,
        JSON.stringify(input.state ?? null),
      );
    const made = this.get(id);
    if (!made) throw new CheckpointError('The undo point was not saved');
    this.emit(made);
    return made;
  }

  list(conversationId: string): Checkpoint[] {
    return this.db
      .query<Row, [string]>(
        'SELECT * FROM checkpoints WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC',
      )
      .all(conversationId)
      .map(toCheckpoint);
  }

  get(id: string): Checkpoint | undefined {
    const row = this.db.query<Row, [string]>('SELECT * FROM checkpoints WHERE id = ?').get(id);
    return row ? toCheckpoint(row) : undefined;
  }

  stateOf(id: string): unknown {
    const row = this.db
      .query<{ state_json: string }, [string]>('SELECT state_json FROM checkpoints WHERE id = ?')
      .get(id);
    return row ? (JSON.parse(row.state_json) as unknown) : undefined;
  }

  /**
   * Puts `root` back as it was at undo point `id`: files are restored, and files added since are
   * removed. The current state is saved first as a new undo point, so a restore can be undone too.
   * Ignored folders (node_modules, …) are left alone.
   */
  async restore(input: {
    conversationId: string;
    id: string;
    root: string;
    currentState: unknown;
  }): Promise<{ restored: Checkpoint; safety: Checkpoint }> {
    const target = this.db
      .query<Row, [string]>('SELECT * FROM checkpoints WHERE id = ?')
      .get(input.id);
    if (target?.conversation_id !== input.conversationId)
      throw new CheckpointError('No such undo point');
    const safety = await this.take({
      conversationId: input.conversationId,
      root: input.root,
      label: 'Before restoring an undo point',
      state: input.currentState,
    });
    // The index now holds everything in the folder, so files missing from the target are removed.
    await this.git(input.conversationId, input.root, [
      'read-tree',
      '-u',
      '--reset',
      target.git_commit,
    ]);
    return { restored: toCheckpoint(target), safety };
  }

  deleteFor(conversationId: string): void {
    rmSync(this.gitDir(conversationId), { recursive: true, force: true });
    this.db.query('DELETE FROM checkpoints WHERE conversation_id = ?').run(conversationId);
    this.listeners.delete(conversationId);
  }

  subscribe(conversationId: string, cb: (c: Checkpoint) => void): () => void {
    let set = this.listeners.get(conversationId);
    if (!set) this.listeners.set(conversationId, (set = new Set()));
    set.add(cb);
    return () => set.delete(cb);
  }

  private emit(c: Checkpoint): void {
    for (const cb of this.listeners.get(c.conversationId) ?? []) cb(c);
  }
}

function toCheckpoint(row: Row): Checkpoint {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    label: row.label,
    createdAt: row.created_at,
    filesChanged: row.files_changed,
    ...(row.tool_call_id ? { toolCallId: row.tool_call_id } : {}),
  };
}
