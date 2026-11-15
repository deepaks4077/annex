/**
 * A conversation's folder (build step 3).
 *
 * MVP subset: one folder per conversation, copy mode, read-write. The agent works on a copy in
 * STAGING_DIR (D21); your real folder changes only when you press Apply, after an undo point of it.
 *
 * Apply is a small job saved in `apply_jobs`, so a crash partway through is finished at the next start:
 * your folder ends up fully merged, with its undo point, and nothing is merged twice. Applying the
 * same reviewed version again returns the saved result.
 */
import { realpathSync } from 'node:fs';
import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import type {
  ApplyResult,
  ChangeSet,
  Checkpoint,
  Folder,
  GrantFolderResponse,
} from '@alexagent/protocol';
import type { SqlDatabase } from '../runtime/sqlite.ts';
import { manifestOf, type Manifest } from '../staging/files.ts';
import { changesOf, cloneFolder, mergeChange, type Change } from '../staging/staging.ts';
import type { CheckpointService } from '../tools/checkpoints/service.ts';
import type { AgentId, MountSpec, SandboxManager } from '../tools/sandbox/contract.ts';
import { Conflict, NotFound, Refused } from './errors.ts';

export function migrateWorkspace(db: SqlDatabase): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS workspace_roots (
      conversation_id TEXT PRIMARY KEY,
      real_path TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'copy' CHECK (mode IN ('copy')),
      access TEXT NOT NULL DEFAULT 'rw' CHECK (access IN ('rw')),
      staging_path TEXT NOT NULL,
      guest_path TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      restores INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS apply_jobs (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      version TEXT NOT NULL,
      checkpoint_id TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      manifest_before_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('started', 'merged')),
      result_json TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT,
      UNIQUE (conversation_id, version)
    );
  `);
}

type RootRow = {
  conversation_id: string;
  real_path: string;
  staging_path: string;
  guest_path: string;
  manifest_json: string;
  created_at: string;
  /** Counts restores, so a review after a restore never reuses an applied version. */
  restores: number;
};

type JobRow = {
  id: string;
  conversation_id: string;
  version: string;
  checkpoint_id: string;
  plan_json: string;
  manifest_before_json: string;
  status: 'started' | 'merged';
  result_json: string | null;
};

/** Folders that may never be shared, or contain one that may not. */
const SYSTEM_FOLDERS = [
  '/System',
  '/Library',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/private/etc',
  '/dev',
];
/** May not be shared themselves; folders inside them are fine. */
const TOO_WIDE = [
  '/',
  '/Users',
  '/Volumes',
  '/private',
  '/private/var',
  '/var',
  '/tmp',
  '/private/tmp',
];

const inside = (path: string, folder: string) => {
  const rel = relative(folder, path);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
};

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** Display only; canonicalize home because granted paths have already resolved symlinks. */
export function folderDisplayPath(path: string, home = homedir()): string {
  const rel = relative(real(home), path);
  if (rel === '') return '~';
  return rel === '..' || rel.startsWith('../') || isAbsolute(rel) ? path : `~/${rel}`;
}

export type WorkspaceDeps = {
  db: SqlDatabase;
  dataDir: string;
  stagingDir: string;
  runtimeDir: string;
  /** The Locked list shared with the SandboxManager (`~/.ssh`, keychains, …). */
  forbidden: readonly string[];
  checkpoints: CheckpointService;
  sandboxes: SandboxManager;
  agentOf(conversationId: string): AgentId | undefined;
  /** An answer is running or waiting to run. */
  isWorking(conversationId: string): boolean;
  setFinished(conversationId: string, finished: boolean): void;
  /** The conversation's summary changed (folder granted, finished). */
  onChange(conversationId: string): void;
  /** The agent finished: its activity becomes `finished`. */
  onFinished?(conversationId: string): void;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Tests only: a pause before merging each file, to stop the app partway through. */
  mergeDelayMs?: number;
};

export class WorkspaceService {
  private readonly d: WorkspaceDeps;
  /** Applies in progress, by conversation: a second press waits for the first. */
  private readonly applying = new Map<string, Promise<ApplyResult>>();

  constructor(deps: WorkspaceDeps) {
    this.d = deps;
    if (
      inside(real(deps.stagingDir), real(deps.dataDir)) ||
      inside(real(deps.dataDir), real(deps.stagingDir))
    )
      throw new Error('STAGING_DIR must be outside the data folder, and not contain it (D21)');
  }

  private row(id: string): RootRow | undefined {
    return (
      this.d.db
        .query<RootRow, [string]>('SELECT * FROM workspace_roots WHERE conversation_id = ?')
        .get(id) ?? undefined
    );
  }

  folderOf(id: string): Folder | null {
    const r = this.row(id);
    return r
      ? {
          path: r.real_path,
          displayPath: folderDisplayPath(r.real_path),
          guestPath: r.guest_path,
          grantedAt: r.created_at,
        }
      : null;
  }

  /** What the sandbox attaches (contract decision 3): the copy, read-write. */
  mountsOf(id: string): MountSpec[] {
    const r = this.row(id);
    return r ? [{ hostPath: r.staging_path, guestPath: r.guest_path, readOnly: false }] : [];
  }

  /** Where the agent's tools start: its folder, or `/work`. */
  workdirOf(id: string): string {
    return this.row(id)?.guest_path ?? '/work';
  }

  // ---------- grant ----------

  /** Why `path` may not be shared, or undefined. `path` is already symlink-resolved. */
  private forbiddenReason(path: string): string | undefined {
    const home = real(homedir());
    if (path === home)
      return 'your whole home folder is too much to share; pick a folder inside it';
    if (TOO_WIDE.includes(path)) return 'that folder is too wide to share; pick a folder inside it';
    const own = [this.d.dataDir, this.d.stagingDir, this.d.runtimeDir].map(real);
    for (const f of own) if (inside(path, f) || inside(f, path)) return "it holds Annex's own data";
    for (const f of this.d.forbidden.map(real))
      if (inside(path, f) || inside(f, path))
        return 'it holds passwords, keys or other private settings';
    for (const f of SYSTEM_FOLDERS.map(real))
      if (inside(path, f) || inside(f, path)) return "it's a system folder";
    if (inside(home, path)) return 'it contains your whole home folder';
    return undefined;
  }

  async grant(id: string, path: string): Promise<GrantFolderResponse> {
    if (this.row(id)) throw new Conflict('This conversation already has a folder');
    if (this.d.isWorking(id)) throw new Conflict("Can't add a folder while the agent is working");
    let target: string;
    try {
      target = await realpath(resolve(path));
    } catch {
      throw new Refused(`There's no folder at ${path}`);
    }
    if (!(await lstat(target)).isDirectory()) throw new Refused(`${path} isn't a folder`);
    const why = this.forbiddenReason(target);
    if (why) throw new Refused(`That folder can't be shared: ${why}.`);

    const staging = join(this.d.stagingDir, id, '1');
    await rm(staging, { recursive: true, force: true }); // left by a grant a crash cut off
    await mkdir(join(this.d.stagingDir, id), { recursive: true });
    const report = await cloneFolder(target, staging, this.d.log);
    const manifest = await manifestOf(staging);
    const name =
      basename(target)
        .replace(/[^\w .-]/g, '_')
        .trim() || 'folder';
    const at = new Date().toISOString();
    this.d.db
      .query(
        `INSERT INTO workspace_roots (conversation_id, real_path, staging_path, guest_path, manifest_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, target, await realpath(staging), `/work/${name}`, JSON.stringify(manifest), at);
    this.d.log?.('folder granted', {
      conversationId: id,
      files: report.files,
      cloned: report.cloned,
    });
    this.d.onChange(id);
    const agentId = this.d.agentOf(id);
    const state = agentId ? this.d.sandboxes.status(agentId)?.state : undefined;
    const folder = this.folderOf(id);
    if (!folder) throw new Error('unreachable: the folder was just saved');
    return {
      folder,
      pendingRestart: state !== undefined && !['stopped', 'none', 'deleted'].includes(state),
    };
  }

  // ---------- finish and review ----------

  async finish(id: string): Promise<{ hasChanges: boolean }> {
    if (this.d.isWorking(id)) throw new Conflict("Can't finish while the agent is working");
    this.d.setFinished(id, true);
    const agentId = this.d.agentOf(id);
    if (agentId) await this.d.sandboxes.stop(agentId, 'finished');
    this.d.onFinished?.(id);
    this.d.onChange(id);
    return { hasChanges: (await this.changeSet(id)).changes.length > 0 };
  }

  private async changeSet(id: string) {
    const r = this.row(id);
    if (!r) return { changes: [] as Change[], rejected: [], version: 'no-folder' };
    const cs = await changesOf(
      r.staging_path,
      r.real_path,
      JSON.parse(r.manifest_json) as Manifest,
    );
    // A restore can bring back exactly the state of an earlier review. The counter keeps the version
    // new, so Apply runs again instead of returning the old result, and a review from before the
    // restore is out of date (409).
    return r.restores ? { ...cs, version: `${cs.version}.${String(r.restores)}` } : cs;
  }

  async changes(id: string): Promise<ChangeSet> {
    const cs = await this.changeSet(id);
    const of = (k: Change['kind']) => cs.changes.filter((c) => c.kind === k).map((c) => c.path);
    return {
      added: of('added'),
      changed: of('changed'),
      deleted: of('deleted'),
      rejected: cs.rejected,
      version: cs.version,
    };
  }

  // ---------- apply ----------

  apply(id: string, version: string): Promise<ApplyResult> {
    const running = this.applying.get(id);
    if (running) return running;
    const p = this.applyOnce(id, version).finally(() => this.applying.delete(id));
    this.applying.set(id, p);
    return p;
  }

  private async applyOnce(id: string, version: string): Promise<ApplyResult> {
    const r = this.row(id);
    if (!r) throw new Conflict('This conversation has no folder');
    if (this.d.isWorking(id)) throw new Conflict("Can't apply while the agent is working");
    const done = this.job(id, version);
    if (done?.status === 'merged') return JSON.parse(done.result_json ?? '{}') as ApplyResult;
    // Stop the sandbox first, so nothing changes the copy while it is merged (invariant 13).
    const agentId = this.d.agentOf(id);
    if (agentId) await this.d.sandboxes.stop(agentId, 'apply');
    if (done) return this.runJob(done, r);
    const cs = await this.changeSet(id);
    if (cs.version !== version)
      throw new Conflict(
        'Your folder or the copy changed since you reviewed it. Look at the new list, then apply again.',
      );
    if (cs.changes.length === 0) return { applied: [], checkpointId: null };
    const job: JobRow = {
      id: crypto.randomUUID(),
      conversation_id: id,
      version,
      checkpoint_id: crypto.randomUUID(),
      plan_json: JSON.stringify(cs.changes),
      manifest_before_json: r.manifest_json,
      status: 'started',
      result_json: null,
    };
    this.d.db
      .query(
        `INSERT INTO apply_jobs (id, conversation_id, version, checkpoint_id, plan_json, manifest_before_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'started', ?)`,
      )
      .run(
        job.id,
        id,
        version,
        job.checkpoint_id,
        job.plan_json,
        job.manifest_before_json,
        new Date().toISOString(),
      );
    return this.runJob(job, r);
  }

  private job(id: string, version: string): JobRow | undefined {
    return (
      this.d.db
        .query<JobRow, [string, string]>(
          'SELECT * FROM apply_jobs WHERE conversation_id = ? AND version = ?',
        )
        .get(id, version) ?? undefined
    );
  }

  /** Undo point (once), then every change (each safe to repeat), then the result. */
  private async runJob(job: JobRow, r: RootRow): Promise<ApplyResult> {
    const plan = JSON.parse(job.plan_json) as Change[];
    await this.d.checkpoints.take({
      id: job.checkpoint_id,
      conversationId: job.conversation_id,
      root: r.real_path,
      label: 'Before applying changes',
      state: JSON.parse(job.manifest_before_json) as Manifest,
    });
    const manifest = JSON.parse(job.manifest_before_json) as Manifest;
    for (const change of plan) {
      if (this.d.mergeDelayMs) await Bun.sleep(this.d.mergeDelayMs);
      await mergeChange(r.staging_path, r.real_path, change);
      if (change.kind === 'deleted') Reflect.deleteProperty(manifest, change.path);
      else manifest[change.path] = change.hash;
    }
    const result: ApplyResult = {
      applied: plan.map((c) => c.path),
      checkpointId: job.checkpoint_id,
    };
    this.d.db.transaction(() => {
      this.d.db
        .query('UPDATE workspace_roots SET manifest_json = ? WHERE conversation_id = ?')
        .run(JSON.stringify(manifest), job.conversation_id);
      this.d.db
        .query(
          `UPDATE apply_jobs SET status = 'merged', result_json = ?, finished_at = ? WHERE id = ?`,
        )
        .run(JSON.stringify(result), new Date().toISOString(), job.id);
    })();
    this.d.log?.('changes applied', { conversationId: job.conversation_id, files: plan.length });
    return result;
  }

  /** At startup: finish merges a crash cut off ("Crash during a merge"). */
  async resumeOnBoot(): Promise<void> {
    const jobs = this.d.db
      .query<JobRow, []>(`SELECT * FROM apply_jobs WHERE status = 'started' ORDER BY created_at`)
      .all();
    for (const job of jobs) {
      const r = this.row(job.conversation_id);
      if (!r) continue;
      try {
        await this.runJob(job, r);
        this.d.log?.('finished a merge cut off by a restart', {
          conversationId: job.conversation_id,
        });
      } catch (error) {
        this.d.log?.('could not finish a merge', {
          conversationId: job.conversation_id,
          error: String(error),
        });
      }
    }
  }

  // ---------- undo points ----------

  checkpoints(id: string): Checkpoint[] {
    return this.d.checkpoints.list(id);
  }

  async restore(
    id: string,
    checkpointId: string,
  ): Promise<{ restored: Checkpoint; safety: Checkpoint }> {
    const r = this.row(id);
    const target = this.d.checkpoints.get(checkpointId);
    if (!r || target?.conversationId !== id) throw new NotFound('No such undo point');
    if (this.d.isWorking(id)) throw new Conflict("Can't restore while the agent is working");
    const out = await this.d.checkpoints.restore({
      conversationId: id,
      id: checkpointId,
      root: r.real_path,
      currentState: JSON.parse(r.manifest_json) as Manifest,
    });
    // The review compares the copy with the folder as it was then.
    const state = this.d.checkpoints.stateOf(checkpointId) as Manifest | null;
    this.d.db
      .query(
        'UPDATE workspace_roots SET manifest_json = ?, restores = restores + 1 WHERE conversation_id = ?',
      )
      .run(state ? JSON.stringify(state) : r.manifest_json, id);
    return out;
  }

  // ---------- delete ----------

  /** With the conversation: the copy, the undo points and the rows. Safe to repeat. */
  async deleteFor(id: string): Promise<void> {
    await rm(join(this.d.stagingDir, id), { recursive: true, force: true });
    this.d.checkpoints.deleteFor(id);
    this.d.db.query('DELETE FROM apply_jobs WHERE conversation_id = ?').run(id);
    this.d.db.query('DELETE FROM workspace_roots WHERE conversation_id = ?').run(id);
  }
}
