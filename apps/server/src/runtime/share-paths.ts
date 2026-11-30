import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { SharePolicy } from '../files/share-policy.ts';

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

export function realSharePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // The folder may not exist yet. Keep it on the deny list all the same.
    const absolute = resolve(path);
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(realSharePath(parent), basename(absolute));
  }
}

export type SharePolicyPaths = Pick<SharePolicy, 'ownData' | 'forbidden'> & { home?: string };

export function resolveSharePolicy(
  paths: SharePolicyPaths,
  mode: 'real' | 'lexical' = 'real',
): SharePolicy {
  const resolvePath = mode === 'lexical' ? (path: string) => resolve(path) : realSharePath;
  return {
    home: resolvePath(paths.home ?? homedir()),
    ownData: paths.ownData.map(resolvePath),
    forbidden: paths.forbidden.map(resolvePath),
    system: SYSTEM_FOLDERS.map(resolvePath),
  };
}
