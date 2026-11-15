/**
 * File walking and hashing for Staging + merge.
 *
 * Invariant 13: the host never follows a symlink in content a sandbox can write. Everything here works
 * from `lstat` and directory entries, never descends into a linked folder, and opens files with
 * `O_NOFOLLOW`. Paths are relative to a root, with `/` separators.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export type EntryKind = 'file' | 'dir' | 'symlink' | 'special';
export type Entry = { path: string; kind: EntryKind; size: number };

/** Never walked or merged: version-control internals (the user's own `.git` is never touched). */
const SKIP = new Set(['.git']);

/** Every entry under `root`, without following links. Missing root → empty. */
export async function walk(root: string): Promise<Map<string, Entry>> {
  const out = new Map<string, Entry>();
  const visit = async (rel: string) => {
    let names;
    try {
      names = await readdir(rel ? join(root, rel) : root, { withFileTypes: true });
    } catch (error) {
      if (rel === '' && isMissing(error)) return;
      throw error;
    }
    for (const d of names) {
      if (SKIP.has(d.name)) continue;
      const path = rel ? `${rel}/${d.name}` : d.name;
      if (d.isSymbolicLink()) out.set(path, { path, kind: 'symlink', size: 0 });
      else if (d.isDirectory()) {
        out.set(path, { path, kind: 'dir', size: 0 });
        await visit(path);
      } else if (d.isFile()) {
        const st = await lstat(join(root, path));
        out.set(path, { path, kind: st.isFile() ? 'file' : 'special', size: st.size });
      } else out.set(path, { path, kind: 'special', size: 0 });
    }
  };
  await visit('');
  return out;
}

/** The bytes of a regular file, refusing a symlink or anything else at that path. */
export async function readRegular(path: string): Promise<Buffer> {
  // O_NONBLOCK: a pipe swapped in at this path must not hang the server.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`Not a regular file: ${path}`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** The hash of a regular file, or undefined if nothing (or not a regular file) is there. */
export async function hashIfRegular(path: string): Promise<string | undefined> {
  try {
    const st = await lstat(path);
    if (!st.isFile()) return undefined;
    return sha256(await readRegular(path));
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** What a folder held when it was copied (or last merged): file path → content hash. */
export type Manifest = Record<string, string>;

export async function manifestOf(root: string): Promise<Manifest> {
  const out: Manifest = {};
  for (const e of (await walk(root)).values())
    if (e.kind === 'file') out[e.path] = sha256(await readRegular(join(root, e.path)));
  return out;
}

export const isMissing = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
