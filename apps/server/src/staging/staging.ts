import { constants } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { walk } from './files.ts';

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
