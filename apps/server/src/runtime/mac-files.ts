import type {
  MacAccessDenied,
  MacEntry,
  MacListing,
  MacPrivacyFolder,
  MacRecent,
  MacSearch,
} from '@alexagent/protocol';
import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { NotFound } from '../conversations/errors.ts';
import { canBrowse, canShare, isWithin, type SharePolicy } from '../files/share-policy.ts';
import { resolveSharePolicy, type SharePolicyPaths } from './share-paths.ts';

const SEARCH_ROOTS = ['Documents', 'Desktop', 'Downloads'] as const;
const ICLOUD = 'Library/Mobile Documents/com~apple~CloudDocs';
const SEARCH_MS = 2_000;
const SEARCH_LIMIT = 50;
const RECENT_LIMIT = 8;

type RecentShare = { path: string; sharedAt: string };
type MacFilesOptions = SharePolicyPaths & {
  /** The shares store can supply completed shares, newest first. */
  recentShares?: () => Iterable<RecentShare> | AsyncIterable<RecentShare>;
};

export class MacPrivateFolder extends Error {
  constructor() {
    super('That folder is private');
  }
}

export class MacPermissionDenied extends Error {
  readonly access: MacAccessDenied;

  constructor(access: MacAccessDenied) {
    super(`Your Mac didn’t let Annex see ${access.folder}.`);
    this.access = access;
  }
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

const missing = (error: unknown) => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(errno(error) ?? '');
const permissionDenied = (error: unknown) => ['EPERM', 'EACCES'].includes(errno(error) ?? '');

function privacyOf(path: string, home: string): MacPrivacyFolder | undefined {
  if (isWithin(path, join(home, ICLOUD))) return 'iCloud Drive';
  return SEARCH_ROOTS.find((folder) => isWithin(path, join(home, folder)));
}

function accessDenied(
  path: string,
  home: string,
  privacy = privacyOf(path, home),
): MacAccessDenied {
  return {
    path,
    folder: privacy ?? (basename(path) || path),
    ...(privacy ? { privacy } : {}),
  };
}

function inputPath(input: string, home: string): string {
  return input === '~' || input.startsWith('~/')
    ? resolve(home, `.${input.slice(1)}`)
    : resolve(input);
}

function displayPath(path: string, home: string): string {
  if (path === home) return '~';
  return isWithin(path, home) ? `~/${relative(home, path)}` : path;
}

async function browsePath(path: string, policy: SharePolicy): Promise<string> {
  if (!canBrowse(path, policy)) throw new MacPrivateFolder();
  const target = await realpath(path);
  if (!canBrowse(target, policy)) throw new MacPrivateFolder();
  return target;
}

function entry(
  path: string,
  name: string,
  kind: MacEntry['kind'],
  policy: SharePolicy,
  stat?: Stats,
  privacy = privacyOf(path, policy.home),
): MacEntry {
  const browse = canBrowse(path, policy);
  const refused = canShare(path, policy) ?? (browse ? undefined : 'that folder is private');
  return {
    path,
    display: displayPath(path, policy.home),
    name,
    kind,
    ...(stat ? { modified: stat.mtime.toISOString() } : {}),
    ...(stat && kind === 'file' ? { size: stat.size } : {}),
    canBrowse: browse,
    canShare: refused === undefined,
    ...(refused ? { refused } : {}),
    ...(privacy ? { privacy } : {}),
  };
}

function byKindThenName(a: MacEntry, b: MacEntry): number {
  if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
  return a.name.localeCompare(b.name);
}

function entryKind(stat: Stats | Dirent): MacEntry['kind'] | undefined {
  if (stat.isDirectory()) return 'folder';
  if (stat.isFile()) return 'file';
  return undefined;
}

export class MacFiles {
  private readonly options: MacFilesOptions;

  constructor(options: MacFilesOptions) {
    this.options = options;
  }

  async list(input?: string): Promise<MacListing> {
    if (input === undefined) return this.start();
    const policy = resolveSharePolicy(this.options);

    const requested = inputPath(input, policy.home);
    let path = requested;
    try {
      path = await browsePath(requested, policy);
      const names = await readdir(path, { withFileTypes: true });
      const privacy = privacyOf(requested, policy.home) ?? privacyOf(path, policy.home);
      const entries = await Promise.all(
        names
          .filter(({ name }) => !name.startsWith('.'))
          .map((item) => this.listEntry(path, item, policy, privacy)),
      );
      const parent = dirname(path);
      return {
        path,
        display: displayPath(path, policy.home),
        parent: parent !== path && canBrowse(parent, policy) ? parent : null,
        entries: entries.filter((value) => value !== undefined).sort(byKindThenName),
      };
    } catch (error) {
      if (permissionDenied(error))
        throw new MacPermissionDenied(
          accessDenied(
            requested,
            policy.home,
            privacyOf(requested, policy.home) ?? privacyOf(path, policy.home),
          ),
        );
      if (missing(error)) throw new NotFound('That folder could not be found');
      throw error;
    }
  }

  private async listEntry(
    folder: string,
    item: Dirent,
    policy: SharePolicy,
    privacy?: MacPrivacyFolder,
  ): Promise<MacEntry | undefined> {
    const path = join(folder, item.name);
    const kind = entryKind(item);
    // Keep the row and its refusal without reading metadata inside a private folder.
    if (!canBrowse(path, policy))
      return kind ? entry(path, item.name, kind, policy, undefined, privacy) : undefined;
    try {
      let target = path;
      if (item.isSymbolicLink()) {
        target = await browsePath(path, policy);
        if (!isWithin(target, folder)) return undefined;
      }
      const stat = await lstat(target);
      const actualKind = entryKind(stat);
      return actualKind ? entry(target, item.name, actualKind, policy, stat, privacy) : undefined;
    } catch (error) {
      if (error instanceof MacPrivateFolder || missing(error)) return undefined;
      if (permissionDenied(error))
        return kind ? entry(path, item.name, kind, policy, undefined, privacy) : undefined;
      throw error;
    }
  }

  private start(): MacListing {
    // macOS can hold even a metadata probe while waiting for Files & Folders permission.
    // Build shortcuts from their configured paths. Opening a shortcut resolves and checks it.
    const policy = resolveSharePolicy(this.options, 'lexical');
    const shortcuts: { name: string; path: string; privacy?: MacPrivacyFolder }[] = [
      { name: 'Home', path: policy.home },
      ...SEARCH_ROOTS.map((name) => ({ name, path: join(policy.home, name), privacy: name })),
      { name: 'iCloud Drive', path: join(policy.home, ICLOUD), privacy: 'iCloud Drive' },
    ];
    return {
      path: null,
      display: 'On your Mac',
      parent: null,
      entries: shortcuts.map(({ path, name, privacy }) =>
        entry(path, name, 'folder', policy, undefined, privacy),
      ),
    };
  }

  async recent(): Promise<MacRecent> {
    const entries: MacEntry[] = [];
    const shares = this.options.recentShares?.();
    if (!shares) return { entries };

    const policy = resolveSharePolicy(this.options);
    const seen = new Set<string>();
    for await (const share of shares) {
      try {
        const item = await this.lookup(share.path, policy);
        if (!item || seen.has(item.path)) continue;
        seen.add(item.path);
        entries.push({ ...item, sharedAt: share.sharedAt });
        if (entries.length === RECENT_LIMIT) break;
      } catch (error) {
        if (!permissionDenied(error)) throw error;
      }
    }
    return { entries };
  }

  private async lookup(path: string, policy: SharePolicy): Promise<MacEntry | undefined> {
    try {
      const target = await browsePath(path, policy);
      if (canShare(target, policy)) return undefined;
      const stat = await lstat(target);
      const kind = entryKind(stat);
      return kind
        ? entry(target, basename(target), kind, policy, stat, privacyOf(path, policy.home))
        : undefined;
    } catch (error) {
      if (missing(error) || error instanceof MacPrivateFolder) return undefined;
      throw error;
    }
  }

  async search(input: string, requestSignal?: AbortSignal): Promise<MacSearch> {
    const query = input.trim();
    const results = new Map<string, MacEntry>();
    const denied = new Map<string, MacAccessDenied>();
    if (query === '' || requestSignal?.aborted) return { entries: [], denied: [], partial: false };

    const policy = resolveSharePolicy(this.options);
    const stop = new AbortController();
    const signal = requestSignal ? AbortSignal.any([requestSignal, stop.signal]) : stop.signal;
    const add = (item: MacEntry) => {
      if (signal.aborted) return;
      results.set(item.path, item);
      if (results.size === SEARCH_LIMIT) stop.abort();
    };
    const noteDenied = (path: string, privacy?: MacPrivacyFolder) => {
      if (signal.aborted) return;
      const access = accessDenied(path, policy.home, privacy);
      const key = access.privacy ?? access.path;
      if (!denied.has(key)) denied.set(key, access);
    };
    const timer = setTimeout(() => stop.abort(), SEARCH_MS);
    const halted = new Promise<void>((done) =>
      signal.addEventListener('abort', () => done(), { once: true }),
    );
    try {
      const run = async () => {
        if (isAbsolute(input) || input === '~' || input.startsWith('~/')) {
          const path = inputPath(input, policy.home);
          try {
            const match = await this.lookup(path, policy);
            if (match) add(match);
          } catch (error) {
            if (!permissionDenied(error)) throw error;
            noteDenied(path);
          }
        } else {
          const match = query.toLowerCase();
          await Promise.all(
            SEARCH_ROOTS.map((privacy) =>
              this.scan(join(policy.home, privacy), policy, signal, match, add, (path) =>
                noteDenied(path, privacy),
              ),
            ),
          );
        }
      };
      await Promise.race([run(), halted]);
      return {
        entries: [...results.values()].sort(byKindThenName),
        denied: [...denied.values()],
        partial: signal.aborted,
      };
    } finally {
      clearTimeout(timer);
      stop.abort();
    }
  }

  private async scan(
    path: string,
    policy: SharePolicy,
    signal: AbortSignal,
    query: string,
    add: (entry: MacEntry) => void,
    noteDenied: (path: string) => void,
  ): Promise<void> {
    let root: string;
    try {
      root = await browsePath(path, policy);
    } catch (error) {
      if (permissionDenied(error)) noteDenied(path);
      else if (!missing(error) && !(error instanceof MacPrivateFolder)) throw error;
      return;
    }
    const directories = [root];
    const privacy = privacyOf(path, policy.home);
    // A recursive glob can't prune private directories before reading them.
    const glob = new Bun.Glob('*');
    const stopped = () => signal.aborted;
    while (!stopped()) {
      const folder = directories.pop();
      if (folder === undefined) break;
      try {
        // If a queued directory has since become a link, skip it.
        if ((await browsePath(folder, policy)) !== folder || stopped()) continue;
        for await (const name of glob.scan({
          cwd: folder,
          onlyFiles: false,
          dot: false,
          followSymlinks: false,
        })) {
          if (stopped()) return;
          const child = join(folder, name);
          if (!canBrowse(child, policy)) continue;
          let stat: Stats;
          try {
            stat = await lstat(child);
          } catch (error) {
            if (permissionDenied(error)) noteDenied(child);
            else if (!missing(error)) throw error;
            continue;
          }
          if (stopped()) return;
          const kind = entryKind(stat);
          if (kind === 'folder') directories.push(child);
          if (kind && name.toLowerCase().includes(query) && !canShare(child, policy)) {
            add(entry(child, name, kind, policy, stat, privacy));
          }
        }
      } catch (error) {
        if (permissionDenied(error)) noteDenied(folder);
        else if (!missing(error) && !(error instanceof MacPrivateFolder)) throw error;
      }
    }
  }
}
