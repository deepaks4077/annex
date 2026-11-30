import type { SharedEntry, SharedListing } from '@alexagent/protocol';
import { lstat, realpath, rm } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { NotFound, ShareRefused } from '../conversations/errors.ts';
import type { SqlDatabase } from '../runtime/sqlite.ts';
import { cloneItem } from '../staging/staging.ts';
import type {
  AgentId,
  SandboxHandle,
  SandboxManager,
  SandboxNeeds,
  SandboxNotice,
} from '../tools/sandbox/contract.ts';
import { inspectSource, type ShareSource } from './share-source.ts';
import { startDownload, type SharedDownload, type ZipConverter } from './shared-download.ts';
import {
  COPY_IN,
  HIDDEN_PREFIX,
  INCOMING_DIR,
  listArgv,
  MOVE_IN,
  NO_SPACE,
  REMOVE_IN,
  runCopyCommand,
} from './shared-guest.ts';
import { readSnapshot, type SnapshotEntry } from './shared-snapshot.ts';
import { Shares, type ShareRow } from './shares.ts';

const LEGACY_REQUEST = 'legacy-folder';
const MIGRATION_NOTE =
  "Alex's computer restarted once to move your shared folder into ~/shared. Any programs it had running in the background were stopped.";
const NO_ROOM =
  'That would put Alex’s computers over their disk limit. Try sharing a smaller item.';
const SNAPSHOT_TIMEOUT_MS = 5_000;

type LegacyFolder = { real_path: string; guest_path: string; created_at: string };

export type SharedFilesDeps = {
  db: SqlDatabase;
  shares: Shares;
  stagingDir: string;
  sandboxes: SandboxManager;
  needsOf(id: string): SandboxNeeds;
  agentOf(id: string): AgentId | undefined;
  conversationOf(agentId: AgentId): string | undefined;
  note(id: string, text: string, requestId: string): Promise<void>;
  zip: ZipConverter;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
};

function candidateName(source: ShareSource, n: number): string {
  const base = source.name.replace(/[^\w .-]/g, '_').trim();
  const name =
    !base || base === '.' || base === '..' || base.startsWith(HIDDEN_PREFIX) ? source.kind : base;
  const suffix = n === 1 ? '' : ` ${n}`;
  const ext = source.kind === 'file' ? extname(name).slice(0, 40) : '';
  const stem = ext ? name.slice(0, -ext.length) : name;
  return stem.slice(0, 240 - suffix.length - ext.length) + suffix + ext;
}

export class SharedFiles {
  private readonly d: SharedFilesDeps;
  private readonly starts = new Map<string, Promise<SandboxHandle>>();
  private readonly notices = new Map<string, SandboxNotice>();
  private readonly snapshotVersions = new Map<string, symbol>();
  private readonly stopListening: () => void;
  private disk: Promise<unknown> = Promise.resolve();

  constructor(d: SharedFilesDeps) {
    this.d = d;
    // Preserve old folder rows until each host copy has made it into the guest.
    d.db.run('DROP TABLE IF EXISTS apply_jobs; DROP TABLE IF EXISTS checkpoints;');
    this.stopListening = d.sandboxes.onStatusChange((status) => {
      if (status.state !== 'deleted') return;
      const id = d.conversationOf(status.agentId);
      if (id) this.clearSnapshot(id);
    });
  }

  /** Serialize disk checks and copy-in across conversations. */
  withDisk<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.disk.then(fn);
    this.disk = next.catch(() => undefined);
    return next;
  }

  needsFreshStart(id: string): boolean {
    const agent = this.d.agentOf(id);
    const status = agent && this.d.sandboxes.status(agent);
    return Boolean(
      status &&
      ['starting', 'running', 'pausing', 'paused', 'resuming', 'stopping'].includes(status.state) &&
      (this.legacyFolder(id) || status.pendingRestart.mounts),
    );
  }

  ensureRunning(id: string, agent: AgentId, canRestart: boolean): Promise<SandboxHandle> {
    const earlier = this.starts.get(id);
    if (earlier)
      return earlier.then((handle) =>
        canRestart && this.d.sandboxes.status(agent)?.pendingRestart.mounts
          ? this.ensureRunning(id, agent, true)
          : handle,
      );
    const start = this.start(id, agent, canRestart).finally(() => this.starts.delete(id));
    this.starts.set(id, start);
    return start;
  }

  /** A maintenance exec can receive a one-use notice. Save it for Alex's next step. */
  async startForStep(id: string, agent: AgentId): Promise<SandboxHandle> {
    const handle = await this.ensureRunning(id, agent, false);
    const notice = this.notices.get(id);
    this.notices.delete(id);
    return notice ? { ...handle, notice } : handle;
  }

  private async startHandle(
    id: string,
    agent: AgentId,
    needs: SandboxNeeds,
  ): Promise<SandboxHandle> {
    const handle = await this.d.sandboxes.ensureRunning(agent, needs);
    if (handle.notice) this.notices.set(id, handle.notice);
    return handle;
  }

  private async start(id: string, agent: AgentId, canRestart: boolean): Promise<SandboxHandle> {
    const needs = this.d.needsOf(id);
    let handle = await this.startHandle(id, agent, needs);
    const legacy = this.legacyFolder(id);
    if (this.d.sandboxes.status(agent)?.pendingRestart.mounts) {
      if (!canRestart) return handle;
      await this.d.sandboxes.stop(agent, 'shared hand-over mount');
      handle = await this.startHandle(id, agent, needs);
      if (legacy) await this.d.note(id, MIGRATION_NOTE, 'legacy-folder-restart');
    }
    if (legacy) {
      await this.migrateFolder(id, agent, legacy, handle);
      // The migration may have taken longer than the idle timeout.
      handle = await this.startHandle(id, agent, needs);
    }
    return handle;
  }

  checkHeadroom(bytes: number, room: number): void {
    if (bytes > room) throw new ShareRefused(NO_ROOM);
  }

  async copyIn(
    handle: SandboxHandle,
    rows: readonly ShareRow[],
    sources: readonly ShareSource[],
  ): Promise<void> {
    for (const [i, row] of rows.entries()) {
      const source = sources[i];
      if (!source) throw new Error('Missing share source');
      const mount = this.d.needsOf(row.conversation_id).mounts[0];
      if (!mount) throw new Error('Missing hand-over mount');
      const host = join(mount.hostPath, row.id);
      const hidden = HIDDEN_PREFIX + row.id;
      try {
        await cloneItem(source, host);
        const copied = await runCopyCommand(
          handle,
          COPY_IN,
          'annex-share-copy',
          `${INCOMING_DIR}/${row.id}`,
          hidden,
          String(Math.ceil(source.size / 1024)),
        );
        if (copied.code === NO_SPACE) throw new ShareRefused(NO_ROOM);
        if (copied.code !== 0 || !/^\d+:\d+$/.test(copied.stdout)) throw new Error('Copy failed');
        for (let n = 1; ; n++) {
          const name = candidateName(source, n);
          this.d.shares.candidate(row, name, copied.stdout);
          const moved = await runCopyCommand(
            handle,
            MOVE_IN,
            'annex-share-move',
            hidden,
            name,
            copied.stdout,
          );
          if (moved.code !== 0) throw new Error('Move failed');
          if (moved.stdout === 'moved') break;
          if (moved.stdout !== 'taken') throw new Error('Unexpected move result');
        }
      } catch (error) {
        if (error instanceof ShareRefused) throw error;
        throw new ShareRefused(`Annex couldn't copy “${source.name}” into Shared.`, {
          cause: error,
        });
      } finally {
        await rm(host, { recursive: true, force: true });
      }
    }
  }

  async discardPending(
    id: string,
    rows: readonly ShareRow[],
    handle?: SandboxHandle,
  ): Promise<void> {
    for (const row of rows) {
      await rm(join(this.d.stagingDir, id, 'in', row.id), { force: true, recursive: true });
      if (handle) {
        const removed = await runCopyCommand(
          handle,
          REMOVE_IN,
          'annex-share-remove',
          HIDDEN_PREFIX + row.id,
          row.name,
          row.guest_identity ?? '',
        );
        if (removed.code !== 0) throw new Error('Could not remove a pending share');
      }
      this.d.shares.removePending(row);
    }
  }

  async recoverPending(): Promise<void> {
    const grouped = new Map<string, ShareRow[]>();
    for (const row of this.d.shares.pending()) {
      const rows = grouped.get(row.conversation_id) ?? [];
      rows.push(row);
      grouped.set(row.conversation_id, rows);
    }
    for (const [id, rows] of grouped) {
      try {
        const agent = this.d.agentOf(id);
        const status = agent ? this.d.sandboxes.status(agent) : undefined;
        const handle =
          agent && status && status.state !== 'deleted'
            ? await this.startHandle(id, agent, this.d.needsOf(id))
            : undefined;
        await this.discardPending(id, rows, handle);
        if (handle) await this.refresh(id, handle);
      } catch (error) {
        this.d.log?.('could not remove pending shares', {
          conversationId: id,
          error: String(error),
        });
      }
    }
  }

  listing(id: string): SharedListing {
    const agent = this.d.agentOf(id);
    const status = agent ? this.d.sandboxes.status(agent) : undefined;
    if (!status || status.state === 'deleted') return { entries: [], clearsAt: null };
    const origins = this.d.db
      .query<{ name: string; real_path: string }, [string]>(
        `
      SELECT name, real_path FROM shares
      WHERE conversation_id = ? AND status = 'done' AND present = 1 ORDER BY rowid
    `,
      )
      .all(id);
    const paths = new Map(origins.map((row) => [row.name, row.real_path]));
    const entries = this.entries(id).map(({ rawName, ...item }): SharedEntry => {
      const realPath = paths.get(item.name);
      return realPath && rawName === Buffer.from(item.name).toString('base64')
        ? { ...item, from: 'you', realPath }
        : { ...item, from: 'alex' };
    });
    return { entries, clearsAt: status.clearsAt };
  }

  async refresh(id: string, handle: SandboxHandle): Promise<void> {
    const version = Symbol();
    this.snapshotVersions.set(id, version);
    try {
      const result = handle.execBytes({
        argv: listArgv(),
        timeoutMs: SNAPSHOT_TIMEOUT_MS,
      });
      const [entries, exit] = await Promise.all([
        readSnapshot(result.stdout),
        result.exited,
        result.stderr,
      ]);
      if (exit.code !== 0 || exit.signal || this.snapshotVersions.get(id) !== version) return;
      const status = this.d.sandboxes.status(handle.agentId);
      if (!status || status.state === 'deleted') return;
      this.d.db
        .query(
          `
        INSERT INTO shared_snapshots (conversation_id, entries)
        SELECT id, ? FROM conversations WHERE id = ? AND deleted_at IS NULL
        ON CONFLICT(conversation_id) DO UPDATE SET entries = excluded.entries
      `,
        )
        .run(JSON.stringify(entries), id);
    } catch (error) {
      this.d.log?.('could not refresh Shared', { conversationId: id, error: String(error) });
    }
  }

  private entries(id: string): SnapshotEntry[] {
    const saved = this.d.db
      .query<{ entries: string }, [string]>(
        'SELECT entries FROM shared_snapshots WHERE conversation_id = ?',
      )
      .get(id);
    const pending = new Set(this.d.shares.pending(id).map((row) => row.name));
    return saved
      ? (JSON.parse(saved.entries) as SnapshotEntry[]).filter((item) => !pending.has(item.name))
      : [];
  }

  async download(id: string, name: string, signal: AbortSignal): Promise<SharedDownload> {
    const agent = this.d.agentOf(id);
    const status = agent && this.d.sandboxes.status(agent);
    const entry = this.entries(id).find((item) => item.name === name);
    if (
      !agent ||
      !status ||
      status.state === 'deleted' ||
      !entry ||
      name.includes('/') ||
      name.includes('\0') ||
      name === '.' ||
      name === '..'
    )
      throw new NotFound('This item is no longer in Shared.');
    const handle = await this.ensureRunning(id, agent, false);
    signal.throwIfAborted();
    const download = await startDownload(handle, entry, this.d.zip, signal, (exit, stderr) => {
      this.d.log?.('Shared download command failed', {
        conversationId: id,
        exitCode: exit.code,
        signal: exit.signal,
        stderr,
      });
    });
    this.d.sandboxes.noteUse(agent, this.d.now?.() ?? Date.now());
    return download;
  }

  clearSnapshot(id: string): void {
    this.snapshotVersions.delete(id);
    this.notices.delete(id);
    this.d.db.transaction(() => {
      this.d.db.query('DELETE FROM shared_snapshots WHERE conversation_id = ?').run(id);
      this.d.db
        .query("UPDATE shares SET present = 0 WHERE conversation_id = ? AND status = 'done'")
        .run(id);
    })();
  }

  private legacyFolder(id: string): LegacyFolder | null {
    // New installs never create this table. Upgraded installs drop it after the last migration.
    if (
      !this.d.db
        .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'workspace_roots'")
        .get()
    )
      return null;
    return this.d.db
      .query<LegacyFolder, [string]>(
        'SELECT real_path, guest_path, created_at FROM workspace_roots WHERE conversation_id = ?',
      )
      .get(id);
  }

  private forgetLegacy(id: string): void {
    if (!this.legacyFolder(id)) return;
    this.d.db.query('DELETE FROM workspace_roots WHERE conversation_id = ?').run(id);
    if (!this.d.db.query('SELECT 1 FROM workspace_roots LIMIT 1').get())
      this.d.db.run('DROP TABLE workspace_roots');
  }

  private async migrateFolder(
    id: string,
    agent: AgentId,
    legacy: LegacyFolder,
    handle: SandboxHandle,
  ): Promise<void> {
    const path = join(this.d.stagingDir, id, '1');
    if (
      !(await lstat(path).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }))
    ) {
      this.forgetLegacy(id);
      return;
    }
    if (!this.d.shares.messageShares(id, LEGACY_REQUEST).length) {
      const source = await inspectSource(await realpath(path), basename(legacy.guest_path));
      if (source.kind !== 'folder' || source.path !== path)
        throw new Error('Invalid legacy folder copy');
      const row: ShareRow = {
        id: crypto.randomUUID(),
        conversation_id: id,
        request_id: LEGACY_REQUEST,
        name: source.name,
        kind: source.kind,
        real_path: legacy.real_path,
        status: 'pending',
        created_at: legacy.created_at,
        position: 0,
        guest_identity: null,
      };
      await this.withDisk(async () => {
        const interrupted = this.d.shares
          .rows(id, LEGACY_REQUEST)
          .filter((row) => row.status === 'pending');
        if (interrupted.length) await this.discardPending(id, interrupted, handle);
        this.checkHeadroom(source.size, await this.d.sandboxes.diskHeadroom(agent));
        this.d.shares.insertPending([row]);
        try {
          await this.copyIn(handle, [row], [source]);
          this.d.shares.complete(id, LEGACY_REQUEST);
        } catch (error) {
          await this.discardPending(id, [row], handle);
          throw error;
        }
      });
    }
    await rm(path, { recursive: true, force: true });
    this.forgetLegacy(id);
    await this.refresh(id, handle);
  }

  async deleteFor(id: string): Promise<void> {
    await rm(join(this.d.stagingDir, id), { recursive: true, force: true });
    this.forgetLegacy(id);
    this.clearSnapshot(id);
  }

  close(): void {
    this.stopListening();
  }
}
