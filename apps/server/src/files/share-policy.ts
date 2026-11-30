import { isAbsolute, relative } from 'node:path';

/** Absolute path roots. Resolve symlinks before using these rules for access checks. */
export type SharePolicy = {
  home: string;
  ownData: readonly string[];
  forbidden: readonly string[];
  system: readonly string[];
};

/** These folders may be browsed, but are too wide to share themselves. */
const TOO_WIDE = [
  '/',
  '/Users',
  '/Volumes',
  '/private',
  '/private/var',
  '/var',
  '/tmp',
  '/private/tmp',
];

export function isWithin(path: string, folder: string): boolean {
  const rel = relative(folder, path);
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

const overlaps = (a: string, b: string): boolean => isWithin(a, b) || isWithin(b, a);

/** Browsing may open Home and other ancestors of private folders. */
export function canBrowse(path: string, policy: SharePolicy): boolean {
  return ![policy.ownData, policy.forbidden, policy.system].some((roots) =>
    roots.some((folder) => isWithin(path, folder)),
  );
}

/** Undefined when shareable, or the reason to show the person. */
export function canShare(path: string, policy: SharePolicy): string | undefined {
  if (path === policy.home)
    return 'your whole home folder is too much to share; pick a folder inside it';
  if (TOO_WIDE.includes(path)) return 'that folder is too wide to share; pick a folder inside it';
  if (policy.ownData.some((folder) => overlaps(path, folder))) return "it holds Annex's own data";
  if (policy.forbidden.some((folder) => overlaps(path, folder)))
    return 'it holds passwords, keys or other private settings';
  if (policy.system.some((folder) => overlaps(path, folder))) return "it's a system folder";
  if (isWithin(policy.home, path)) return 'it contains your whole home folder';
  return undefined;
}
