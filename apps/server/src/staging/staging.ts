import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { ShareSource } from '../files/share-source.ts';

/** Copy using APFS copy-on-write when available, otherwise make an ordinary independent copy. */
export async function cloneItem(source: ShareSource, destination: string): Promise<void> {
  let cloneWorks = true;
  const clone = async (path: string, to: string, size: number) => {
    await checkSource(path, 'file', size);
    if (cloneWorks) {
      try {
        await copyFile(path, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
        cloneWorks = false;
      }
    }
    if (!cloneWorks) await copyFile(path, to, constants.COPYFILE_EXCL);
    await checkSource(path, 'file', size);
    const copied = await lstat(to);
    if (!copied.isFile() || copied.size !== size || copied.nlink !== 1)
      throw new Error('The copied file changed during sharing');
  };
  if (source.kind === 'file') {
    await clone(source.path, destination, source.size);
    return;
  }
  await checkSource(source.path, 'folder');
  await mkdir(destination);
  // walk yields each parent before its children. Links and special files are skipped.
  for (const entry of source.entries?.values() ?? []) {
    const path = join(source.path, entry.path);
    const target = join(destination, entry.path);
    if (entry.kind === 'dir') {
      await checkSource(path, 'folder');
      await mkdir(target);
    } else if (entry.kind === 'file') await clone(path, target, entry.size);
  }
}

async function checkSource(path: string, kind: ShareSource['kind'], size?: number): Promise<void> {
  const stat = await lstat(path);
  const matches = kind === 'folder' ? stat.isDirectory() : stat.isFile() && stat.size === size;
  if (!matches || (await realpath(path)) !== path)
    throw new Error('The original changed during sharing');
}
