// Mirrors the guest command protocol in apps/server/src/files/shared-guest.ts.
// Change the two together. The fake dispatches by argv shape and never runs the scripts.
import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import type { ExecEvent, ExecRequest } from './contract.ts';
import { AGENT_HOME } from './guest-guards.ts';

const SHARED = `${AGENT_HOME}/shared`;
const INCOMING = '/work/.in/';
const HIDDEN = '.annex-in-';
const PATH = '/usr/bin:/bin';
const ISOLATED = ['/usr/bin/env', '-i', '-C', '/', `PATH=${PATH}`];
// The explicit program paths the fake recognizes mirror the pinned guest image (tools/sandbox/image.ts).
const GUEST_PROGRAM_PATHS = new Set([
  '/bin/sh',
  '/bin/bash',
  '/usr/bin/bash',
  '/usr/bin/env',
  '/usr/local/bin/python3',
]);
const BLOCK = 512;
const RAW_NAME_BYTE = /[\uDC80-\uDCFF]/u;

const hasIsolatedEnv = (argv: string[]) => ISOLATED.every((arg, index) => arg === argv[index]);

export function missingGuestProgram(argv: string[], mode: 'text' | 'bytes') {
  const program = argv[mode === 'bytes' && hasIsolatedEnv(argv) ? ISOLATED.length : 0];
  if (program?.includes('/') && !GUEST_PROGRAM_PATHS.has(program)) {
    return `${program}: No such file or directory\n`;
  }
}

interface SharedMetadata {
  inode: number;
  mode: number;
  mtimeNs: bigint;
  directorySize?: number;
}

export interface FakeSharedState {
  entries: Map<string, SharedMetadata>;
  nextInode: number;
}

interface Disk {
  shared: FakeSharedState;
  dirs: Set<string>;
  files: Map<string, Uint8Array>;
}

function setMetadata(disk: Disk, path: string, metadata: Omit<SharedMetadata, 'inode'>) {
  const inode = disk.shared.entries.get(path)?.inode ?? disk.shared.nextInode++;
  disk.shared.entries.set(path, { ...metadata, inode });
}

export function noteSharedWrite(disk: Disk, path: string, kind: 'file' | 'dir', now: () => number) {
  if (!path.startsWith(`${SHARED}/`)) return;
  setMetadata(disk, path, {
    mode: disk.shared.entries.get(path)?.mode ?? (kind === 'dir' ? 0o755 : 0o644),
    mtimeNs: BigInt(Math.trunc(now())) * 1_000_000n,
  });
}

// Preserve undecodable Linux name bytes as lone low surrogates, like Python's surrogateescape.
function guestName(raw: Buffer): string {
  if (isUtf8(raw)) return raw.toString('utf8');
  let name = '';
  for (let offset = 0; offset < raw.length;) {
    const first = raw.readUInt8(offset);
    const width = first < 0xc0 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
    const char = raw.subarray(offset, offset + width);
    if (isUtf8(char)) {
      name += char.toString('utf8');
      offset += width;
    } else {
      name += String.fromCharCode(0xdc00 + first);
      offset++;
    }
  }
  return name;
}

function rawName(name: string): Buffer {
  if (!RAW_NAME_BYTE.test(name)) return Buffer.from(name);
  return Buffer.concat(
    Array.from(name, (char) => {
      const code = char.charCodeAt(0);
      return code >= 0xdc80 && code <= 0xdcff ? Buffer.of(code - 0xdc00) : Buffer.from(char);
    }),
  );
}

// Bun's path functions replace lone surrogates. Apply the same POSIX path rules to these names
// using string operations so Shared can store and retrieve the original bytes.
export function preserveSharedNameBytes(path: string, normalized: string): string {
  if (!normalized.startsWith(`${SHARED}/`) || !RAW_NAME_BYTE.test(path)) return normalized;
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}${normalized.endsWith('/') ? '/' : ''}`;
}

const isName = (name: string) =>
  name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0');

const hasShared = (disk: Disk) => disk.dirs.has(SHARED) && !disk.files.has(SHARED);
const under = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

// Direct writes can leave parent directories implicit in the fake's flat disk.
function treeAt(disk: Disk, root: string): Map<string, Uint8Array | null> {
  const tree = new Map<string, Uint8Array | null>();
  const add = (path: string, data: Uint8Array | null) => {
    if (!under(path, root)) return;
    tree.set(path, data);
    const parent = (p: string) => p.slice(0, p.lastIndexOf('/'));
    for (let dir = parent(path); under(dir, root) && !tree.has(dir); dir = parent(dir))
      tree.set(dir, null);
  };
  for (const dir of disk.dirs) add(dir, null);
  for (const [path, bytes] of disk.files) add(path, bytes);
  return tree;
}

export function removeDiskTree(disk: Disk, root: string) {
  for (const path of disk.files.keys()) if (under(path, root)) disk.files.delete(path);
  for (const path of disk.dirs) if (under(path, root)) disk.dirs.delete(path);
  for (const path of disk.shared.entries.keys())
    if (under(path, root)) disk.shared.entries.delete(path);
}

function identity(disk: Disk, path: string): string | undefined {
  const metadata = disk.shared.entries.get(path);
  return metadata && `1:${metadata.inode}`;
}

function result(code: number, stdout = ''): ExecEvent[] {
  return [...(stdout ? [{ type: 'stdout' as const, data: stdout }] : []), { type: 'exit', code }];
}

async function copyIn(
  disk: Disk,
  source: string,
  target: string,
  neededKiB: number,
  freeBytes: () => number,
  signal: AbortSignal,
): Promise<ExecEvent[]> {
  const tooBig = () => Math.floor(freeBytes() / 1024) < neededKiB;
  if (tooBig()) return result(73);
  if (treeAt(disk, target).size) return result(1);
  const copied = new Map<
    string,
    { data: Uint8Array | null; metadata: Omit<SharedMetadata, 'inode'> }
  >();
  const read = async (host: Buffer, guest: string) => {
    signal.throwIfAborted();
    const stat = await lstat(host, { bigint: true });
    const metadata = { mode: Number(stat.mode & 0o7777n), mtimeNs: stat.mtimeNs };
    if (stat.isDirectory()) {
      copied.set(guest, {
        data: null,
        metadata: { ...metadata, directorySize: Number(stat.size) },
      });
      for (const name of await readdir(host, { encoding: 'buffer' }))
        await read(Buffer.concat([host, Buffer.from('/'), name]), `${guest}/${guestName(name)}`);
    } else if (stat.isFile()) {
      const file = await open(
        host,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        if (!(await file.stat()).isFile()) throw new Error('Expected a regular hand-over file');
        copied.set(guest, { data: await file.readFile(), metadata });
      } finally {
        await file.close();
      }
    } else {
      throw new Error('Expected a regular hand-over file or folder');
    }
  };
  await read(Buffer.from(source), target);

  // Another command may have changed the disk while the host copy was being read.
  signal.throwIfAborted();
  if (!hasShared(disk) || treeAt(disk, target).size) return result(1);
  if (tooBig()) return result(73);
  for (const [path, { data, metadata }] of copied) {
    if (data === null) disk.dirs.add(path);
    else disk.files.set(path, data);
    setMetadata(disk, path, metadata);
  }
  return result(0, `${identity(disk, target)}\n`);
}

function moveIn(disk: Disk, source: string, target: string, expected: string): ExecEvent[] {
  if (identity(disk, source) !== expected) return result(1);
  if (treeAt(disk, target).size) return result(0, 'taken');
  const tree = treeAt(disk, source);
  if (!tree.size) return result(1);
  for (const [path, data] of tree) {
    const moved = target + path.slice(source.length);
    const metadata = disk.shared.entries.get(path);
    if (metadata) disk.shared.entries.set(moved, metadata);
    if (data === null) disk.dirs.add(moved);
    else disk.files.set(moved, data);
  }
  removeDiskTree(disk, source);
  return result(0, 'moved');
}

export function runSharedText(
  { argv, cwd, env }: ExecRequest,
  disk: Disk,
  hostPathOf: (path: string) => string | undefined,
  freeBytes: () => number,
  signal: AbortSignal,
): Promise<ExecEvent[]> | ExecEvent[] | undefined {
  const [shell, flag, , tag, first = '', second = '', third = ''] = argv;
  if (
    argv.length !== 7 ||
    shell !== '/bin/sh' ||
    flag !== '-c' ||
    cwd !== '/' ||
    env?.PATH !== PATH
  )
    return;
  if (tag === 'annex-share-copy') {
    const needed = Number(third);
    if (
      !hasShared(disk) ||
      !first.startsWith(INCOMING) ||
      !isName(first.slice(INCOMING.length)) ||
      !isName(second) ||
      !/^\d+$/.test(third)
    )
      return result(1);
    const hostPath = hostPathOf(first);
    return hostPath
      ? copyIn(disk, hostPath, `${SHARED}/${second}`, needed, freeBytes, signal)
      : result(1);
  }
  if (tag !== 'annex-share-move' && tag !== 'annex-share-remove') return;
  if (
    !hasShared(disk) ||
    !isName(first) ||
    ((tag === 'annex-share-move' || third) && !isName(second))
  )
    return result(1);
  const source = `${SHARED}/${first}`;
  const target = `${SHARED}/${second}`;
  if (tag === 'annex-share-move') return moveIn(disk, source, target, third);
  removeDiskTree(disk, source);
  if (third && identity(disk, target) === third) removeDiskTree(disk, target);
  return result(0);
}

function findTime(ns: bigint): string {
  const abs = ns < 0n ? -ns : ns;
  const seconds = abs / 1_000_000_000n;
  const fraction = String(abs % 1_000_000_000n).padStart(9, '0');
  return `${ns < 0n ? '-' : ''}${seconds}.${fraction}0`;
}

function listShared(disk: Disk, send: (bytes: Uint8Array) => void): number {
  if (!hasShared(disk)) return 1;
  for (const [path, data] of treeAt(disk, SHARED)) {
    const name = path.slice(SHARED.length + 1);
    if (!isName(name) || name.startsWith(HIDDEN)) continue;
    const metadata = disk.shared.entries.get(path);
    const size = data?.byteLength ?? metadata?.directorySize ?? 0;
    const mtime = findTime(metadata?.mtimeNs ?? 0n);
    send(
      Buffer.concat([
        Buffer.from(`${data === null ? 'd' : 'f'}\t${size}\t${mtime}\t`),
        rawName(name),
        Buffer.of(0),
      ]),
    );
  }
  return 0;
}

const paddedSize = (size: number) => Math.ceil(size / BLOCK) * BLOCK;

// GNU tar uses octal fields with a base-256 escape for values that do not fit.
function tarNumber(header: Buffer, offset: number, length: number, value: bigint) {
  const octal = value.toString(8);
  if (value >= 0n && octal.length < length) {
    header.write(octal.padStart(length - 1, '0'), offset, 'ascii');
  } else {
    header[offset] = value < 0n ? 0xff : 0x80;
    for (let i = offset + length - 1; i > offset; i--) {
      header[i] = Number(value & 0xffn);
      value >>= 8n;
    }
  }
}

function tarHeader(name: Buffer, type: '0' | '5' | 'L', size: number, mode: number, mtime: bigint) {
  const header = Buffer.alloc(BLOCK);
  name.copy(header, 0, 0, 100);
  tarNumber(header, 100, 8, BigInt(mode));
  tarNumber(header, 108, 8, 0n); // uid
  tarNumber(header, 116, 8, 0n); // gid
  tarNumber(header, 124, 12, BigInt(size));
  tarNumber(header, 136, 12, mtime);
  header.fill(0x20, 148, 156);
  header.write(type, 156, 'ascii');
  header.write('ustar  \0', 257, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return header;
}

function downloadFolder(
  disk: Disk,
  tree: Map<string, Uint8Array | null>,
  maxBytes: number,
  maxEntries: number,
  send: (bytes: Uint8Array) => void,
): number {
  if (tree.size > maxEntries) return 45;
  // Sort so parents (including implicit directories) precede their children.
  const members = [...tree.keys()].sort().map((path) => ({
    path: rawName(path.slice(SHARED.length + 1)),
    data: tree.get(path) ?? null,
    metadata: disk.shared.entries.get(path),
  }));
  let size = 2 * BLOCK;
  for (const { path, data } of members) {
    size += BLOCK + paddedSize(data?.byteLength ?? 0);
    if (path.length > 100) size += BLOCK + paddedSize(path.length + 1);
    if (size > maxBytes) return 45;
  }
  for (const { path, data, metadata } of members) {
    if (path.length > 100) {
      send(tarHeader(Buffer.from('././@LongLink'), 'L', path.length + 1, 0, 0n));
      send(path);
      send(Buffer.alloc(paddedSize(path.length + 1) - path.length));
    }
    const mode = metadata?.mode ?? (data === null ? 0o755 : 0o644);
    const mtime = (metadata?.mtimeNs ?? 0n) / 1_000_000_000n;
    send(tarHeader(path, data === null ? '5' : '0', data?.byteLength ?? 0, mode, mtime));
    if (data) {
      send(data);
      send(Buffer.alloc(paddedSize(data.byteLength) - data.byteLength));
    }
  }
  send(Buffer.alloc(2 * BLOCK));
  return 0;
}

export function runSharedBytes(
  argv: string[],
  disk: Disk,
  send: (bytes: Uint8Array) => void,
): number | undefined {
  if (!hasIsolatedEnv(argv)) return;
  const tail = argv.slice(ISOLATED.length);
  const [command, ...args] = tail;
  if (
    command === '/bin/sh' &&
    args.length === 3 &&
    args[0] === '-c' &&
    args[2] === 'annex-share-list'
  )
    return listShared(disk, send);

  const [isolated, noSite, inline, , encoded = '', kind, maxBytes = '', maxEntries = ''] = args;
  if (
    command !== '/usr/local/bin/python3' ||
    args.length !== 8 ||
    isolated !== '-I' ||
    noSite !== '-S' ||
    inline !== '-c' ||
    (kind !== 'file' && kind !== 'folder') ||
    !/^\d+$/.test(maxBytes) ||
    !/^\d+$/.test(maxEntries)
  )
    return;

  const name = guestName(Buffer.from(encoded, 'base64'));
  if (!hasShared(disk) || !isName(name)) return 44;
  const path = `${SHARED}/${name}`;
  const data = disk.files.get(path);
  if (kind === 'file') {
    if (!data) return 44;
    if (data.byteLength > Number(maxBytes)) return 45;
    send(data);
    return 0;
  }
  if (data) return 44;
  const tree = treeAt(disk, path);
  if (!tree.size) return 44;
  return downloadFolder(disk, tree, Number(maxBytes), Number(maxEntries), send);
}
