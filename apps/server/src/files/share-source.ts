import type { MessageShare } from '@alexagent/protocol';
import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import { ShareRefused } from '../conversations/errors.ts';
import { walk, type Entry } from '../staging/files.ts';
import { canShare, type SharePolicy } from './share-policy.ts';

export type ShareSource = MessageShare & {
  path: string;
  size: number;
  entries?: Map<string, Entry>;
};

export async function inspectSource(path: string, name = basename(path)): Promise<ShareSource> {
  const stat = await lstat(path);
  if (stat.isFile()) return { path, name, kind: 'file', size: stat.size };
  if (!stat.isDirectory()) throw new ShareRefused(`“${name}” isn't a regular file or folder.`);
  const entries = await walk(path);
  let size = 0;
  for (const entry of entries.values()) size += entry.size;
  return { path, name, kind: 'folder', size, entries };
}

export async function prepareShare(path: string, policy: SharePolicy): Promise<ShareSource> {
  const name = basename(path) || path;
  try {
    if (path.includes('\0') || !(isAbsolute(path) || path === '~' || path.startsWith('~/')))
      throw new ShareRefused('Share an absolute path or a path starting with ~/.');
    const target = await realpath(
      isAbsolute(path) ? path : resolve(policy.home, `.${path.slice(1)}`),
    );
    const refused = canShare(target, policy);
    if (refused) throw new ShareRefused(`“${name}” can't be shared: ${refused}.`);
    return await inspectSource(target);
  } catch (error) {
    if (error instanceof ShareRefused) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR')
      throw new ShareRefused(`“${name}” couldn't be found.`);
    throw new ShareRefused(`Annex couldn't read “${name}”.`, { cause: error });
  }
}
