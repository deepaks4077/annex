/**
 * File walking for staging a folder copy.
 *
 * Invariant 13: the host never follows a symlink in content a sandbox can write. Everything here works
 * from `lstat` and directory entries and does not descend into linked folders. Paths are relative
 * to a root, with `/` separators.
 */
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export type EntryKind = 'file' | 'dir' | 'symlink' | 'special';
export type Entry = { path: string; kind: EntryKind; size: number };

/** Version-control internals are left out of the staging copy. */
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

const isMissing = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
