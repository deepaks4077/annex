import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class AlreadyRunning extends Error {}

/**
 * invariant 1: one Annex process per data folder, because Pi's files have a single writer.
 * Returns a release function; throws if another live process holds the lock.
 */
export function acquireProcessLock(dataDir: string): () => void {
  const path = join(dataDir, 'alexagent.pid');
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, 'utf8').trim());
    if (pid && pid !== process.pid && isAlive(pid)) {
      throw new AlreadyRunning(`Annex is already running (pid ${pid}) with data folder ${dataDir}`);
    }
  }
  writeFileSync(path, String(process.pid));
  return () => {
    try {
      if (readFileSync(path, 'utf8').trim() === String(process.pid)) rmSync(path);
    } catch {
      // already gone
    }
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
