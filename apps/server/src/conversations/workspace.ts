/**
 * A conversation's folder (build step 3).
 *
 * The agent works on a read-write copy in STAGING_DIR; its changes stay there.
 */
import { realpathSync } from 'node:fs';
import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import type { Folder, GrantFolderResponse } from '@alexagent/protocol';
import type { SqlDatabase } from '../runtime/sqlite.ts';
import { cloneFolder } from '../staging/staging.ts';
import type { AgentId, MountSpec, SandboxManager } from '../tools/sandbox/contract.ts';
import { Conflict, Refused } from './errors.ts';

export function migrateWorkspace(db: SqlDatabase): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS workspace_roots (
      conversation_id TEXT PRIMARY KEY,
      real_path TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'copy' CHECK (mode IN ('copy')),
      access TEXT NOT NULL DEFAULT 'rw' CHECK (access IN ('rw')),
      staging_path TEXT NOT NULL,
      guest_path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  db.transaction(() => {
    // Drop the retired Apply workflow without resuming its jobs or touching staging copies.
    db.run('DROP TABLE IF EXISTS apply_jobs; DROP TABLE IF EXISTS checkpoints;');
    const columns = db.query<{ name: string }, []>('PRAGMA table_info(workspace_roots)').all();
    if (columns.some((c) => c.name === 'manifest_json'))
      db.run('ALTER TABLE workspace_roots DROP COLUMN manifest_json');
    if (columns.some((c) => c.name === 'restores'))
      db.run('ALTER TABLE workspace_roots DROP COLUMN restores');
  })();
}

type RootRow = {
  conversation_id: string;
  real_path: string;
  staging_path: string;
  guest_path: string;
  created_at: string;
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
  sandboxes: SandboxManager;
  agentOf(conversationId: string): AgentId | undefined;
  /** An answer is running or waiting to run. */
  isWorking(conversationId: string): boolean;
  /** The conversation's summary changed after granting a folder. */
  onChange(conversationId: string): void;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
};

export class WorkspaceService {
  private readonly d: WorkspaceDeps;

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
    const name =
      basename(target)
        .replace(/[^\w .-]/g, '_')
        .trim() || 'folder';
    const at = new Date().toISOString();
    this.d.db
      .query(
        `INSERT INTO workspace_roots (conversation_id, real_path, staging_path, guest_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, target, await realpath(staging), `/work/${name}`, at);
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

  // ---------- delete ----------

  /** With the conversation: the copy and its row. Safe to repeat. */
  async deleteFor(id: string): Promise<void> {
    await rm(join(this.d.stagingDir, id), { recursive: true, force: true });
    this.d.db.query('DELETE FROM workspace_roots WHERE conversation_id = ?').run(id);
  }
}
