/**
 * Staging + merge.
 *
 * - `cloneFolder`: copies a granted folder into its staging copy with APFS clones, so a copy costs
 *   almost no space. Links and special files are left out: the copy holds folders and regular files.
 * - `changesOf`: what the agent changed in the copy, compared with what was copied (the manifest), and
 *   checked against the real folder now. A file you also changed in the real folder is `rejected`, so
 *   Apply never overwrites your own edits. Links and special files in the copy are `rejected` too.
 * - `mergeChange`: applies one change to the real folder, regular files only, never through a link,
 *   writing to a temporary file and renaming it into place. Safe to repeat (resuming after a crash).
 */
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, rename, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { hashIfRegular, isMissing, readRegular, sha256, walk, type Manifest } from './files.ts';

export type Change =
  | { kind: 'added' | 'changed'; path: string; hash: string }
  | { kind: 'deleted'; path: string; was: string };

export type Rejected = { path: string; reason: string };

export type ChangeSet = {
  changes: Change[];
  rejected: Rejected[];
  /** Hash of the changes and of the real folder's state for those paths (D-CS5). */
  version: string;
};

export type CloneReport = { files: number; skipped: number; cloned: boolean };

/** Copies `real` into `staging` (which must not exist). APFS clone per file, a plain copy if not. */
export async function cloneFolder(
  real: string,
  staging: string,
  log?: (msg: string, extra?: Record<string, unknown>) => void,
): Promise<CloneReport> {
  const entries = await walk(real);
  await mkdir(staging, { recursive: true });
  let cloneWorks = true;
  let files = 0;
  let skipped = 0;
  for (const e of [...entries.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    const to = join(staging, e.path);
    if (e.kind === 'dir') await mkdir(to, { recursive: true });
    else if (e.kind === 'file') {
      if (cloneWorks) {
        try {
          await copyFile(join(real, e.path), to, constants.COPYFILE_FICLONE_FORCE);
        } catch {
          cloneWorks = false; // e.g. another disk, or not APFS
          log?.('APFS clone not available, copying instead', { folder: real });
        }
      }
      if (!cloneWorks) await copyFile(join(real, e.path), to, constants.COPYFILE_EXCL);
      files++;
    } else skipped++;
  }
  return { files, skipped, cloned: cloneWorks };
}

const REASONS = {
  link: 'it is a link, and links are never copied into your folder',
  special: 'it is not an ordinary file',
  bothChanged: 'it was also changed in your folder since it was copied',
  exists: 'a different file with this name is already in your folder',
  notAFile: 'something other than a file is at this place in your folder',
} as const;

export async function changesOf(
  staging: string,
  real: string,
  manifest: Manifest,
): Promise<ChangeSet> {
  const copy = await walk(staging);
  const changes: Change[] = [];
  const rejected: Rejected[] = [];
  const realState: Record<string, string> = {};
  const realHash = async (path: string) => {
    const kind = await kindAt(join(real, path));
    const h = kind === 'file' ? await hashIfRegular(join(real, path)) : kind;
    realState[path] = h ?? 'missing';
    return { kind, hash: kind === 'file' ? h : undefined };
  };

  for (const e of copy.values()) {
    if (e.kind === 'symlink' || e.kind === 'special') {
      rejected.push({
        path: e.path,
        reason: e.kind === 'symlink' ? REASONS.link : REASONS.special,
      });
      continue;
    }
    if (e.kind !== 'file') continue;
    const hash = sha256(await readRegular(join(staging, e.path)));
    const base = manifest[e.path];
    if (hash === base) continue; // unchanged in the copy
    const r = await realHash(e.path);
    if (r.hash === hash) continue; // the real folder already has it
    if (r.kind !== 'file' && r.kind !== 'missing')
      rejected.push({ path: e.path, reason: REASONS.notAFile });
    else if (base === undefined) {
      if (r.kind === 'missing') changes.push({ kind: 'added', path: e.path, hash });
      else rejected.push({ path: e.path, reason: REASONS.exists });
    } else if (r.hash !== base) rejected.push({ path: e.path, reason: REASONS.bothChanged });
    else changes.push({ kind: 'changed', path: e.path, hash });
  }
  for (const [path, base] of Object.entries(manifest)) {
    if (copy.get(path)?.kind === 'file') continue;
    if (copy.has(path)) continue; // replaced by a link or folder: rejected above, or a folder
    const r = await realHash(path);
    if (r.kind === 'missing') continue;
    if (r.hash === base) changes.push({ kind: 'deleted', path, was: base });
    else rejected.push({ path, reason: REASONS.bothChanged });
  }
  changes.sort((a, b) => a.path.localeCompare(b.path));
  rejected.sort((a, b) => a.path.localeCompare(b.path));
  const version = sha256(
    new TextEncoder().encode(
      JSON.stringify({
        changes,
        rejected,
        real: Object.entries(realState).sort(([a], [b]) => a.localeCompare(b)),
      }),
    ),
  ).slice(0, 32);
  return { changes, rejected, version };
}

async function kindAt(path: string): Promise<'file' | 'dir' | 'symlink' | 'special' | 'missing'> {
  try {
    const st = await lstat(path);
    if (st.isSymbolicLink()) return 'symlink';
    if (st.isFile()) return 'file';
    if (st.isDirectory()) return 'dir';
    return 'special';
  } catch (error) {
    if (isMissing(error)) return 'missing';
    throw error;
  }
}

/** Makes `rel`'s parent folders inside `root`, refusing any part that is a link or not a folder. */
async function safeParent(root: string, rel: string): Promise<string> {
  const parts = rel.split('/').slice(0, -1);
  let at = root;
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') throw new Error(`Unsafe path: ${rel}`);
    at = join(at, part);
    const kind = await kindAt(at);
    if (kind === 'missing') await mkdir(at);
    else if (kind !== 'dir') throw new Error(`Refused ${rel}: ${part} is not a folder`);
  }
  return at;
}

/**
 * Applies one change from `staging` to `real`. Already applied → nothing to do. The copy's file must
 * still be the one that was reviewed (`hash`), so a change made after the review is never merged.
 */
export async function mergeChange(staging: string, real: string, change: Change): Promise<void> {
  const target = join(real, change.path);
  if (change.kind === 'deleted') {
    const kind = await kindAt(target);
    if (kind === 'missing') return;
    if (kind !== 'file') throw new Error(`Refused to delete ${change.path}: not a file`);
    await unlink(target);
    return;
  }
  if ((await hashIfRegular(target)) === change.hash) return; // done before a crash
  const data = await readRegular(join(staging, change.path));
  if (sha256(data) !== change.hash)
    throw new Error(`${change.path} changed in the copy after it was reviewed`);
  const parent = await safeParent(real, change.path);
  const kind = await kindAt(target);
  if (kind !== 'missing' && kind !== 'file')
    throw new Error(`Refused ${change.path}: not a file in your folder`);
  const tmp = join(parent, `.alexagent-${crypto.randomUUID()}.tmp`);
  const handle = await open(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o644,
  );
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}
