import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/** Stable even before the data folder exists, including symlinked parents. */
export function canonicalDataDir(path: string): string {
  let cur = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(cur);
      if (parent === cur) throw error;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

export const sandboxOwnerId = (dataDir: string): string =>
  createHash('sha256').update(canonicalDataDir(dataDir)).digest('hex').slice(0, 12);

export const defaultDataDir = (home = homedir()): string =>
  join(home, 'Library', 'Application Support', 'AlexAgent');

/** Keep the live app's existing VMs; isolate all other data folders. */
export function defaultRuntimeDir(dataDir: string, home = homedir()): string {
  const liveData = defaultDataDir(home);
  // The usual default needs no filesystem access (nor creation) during config loading.
  if (resolve(dataDir) === resolve(liveData)) return join(home, 'Library', 'Caches', 'aart');
  const canonical = canonicalDataDir(dataDir);
  if (canonical === canonicalDataDir(liveData)) return join(home, 'Library', 'Caches', 'aart');
  const owner = sandboxOwnerId(canonical);
  const derived = join(home, 'Library', 'Caches', `aa-${owner}`);
  // smolvm appends 56 bytes; macOS allows 103. Long home paths need a short fallback.
  return Buffer.byteLength(derived) <= 47
    ? derived
    : `/tmp/aa-${String(process.getuid?.() ?? 0)}-${owner}`;
}
