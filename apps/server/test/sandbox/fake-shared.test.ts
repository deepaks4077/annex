import { afterEach, expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadArgv, listArgv } from '../../src/files/shared-guest.ts';
import {
  asAgentId,
  type ExecBytesResult,
  type SandboxHandle,
} from '../../src/tools/sandbox/contract.ts';
import {
  createFakeSandboxManager,
  type FakeSandboxManager,
  type FakeSandboxOptions,
} from '../../src/tools/sandbox/fake.ts';

const agent = asAgentId('fake-shared');
const handover = '/work/.in';
const script = 'ignored guest script';
const timeoutMs = 5_000;
const managers: FakeSandboxManager[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.close();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup(options?: FakeSandboxOptions) {
  const hostPath = await mkdtemp(join(tmpdir(), 'annex-fake-shared-'));
  tempDirs.push(hostPath);
  const manager = createFakeSandboxManager(options);
  managers.push(manager);
  const handle = await manager.ensureRunning(agent, {
    network: { allow: [] },
    mounts: [{ hostPath, guestPath: handover, readOnly: true }],
  });
  return { handle, manager, hostPath };
}

async function text(handle: SandboxHandle, tag: string, ...args: string[]) {
  let stdout = '';
  let code: number | null = null;
  for await (const event of handle.exec({
    argv: ['/bin/sh', '-c', script, `annex-share-${tag}`, ...args],
    cwd: '/',
    env: { PATH: '/usr/bin:/bin' },
    timeoutMs,
  })) {
    if (event.type === 'stdout') stdout += event.data;
    if (event.type === 'exit') code = event.code;
  }
  return { code, stdout: stdout.trim() };
}

function copy(handle: SandboxHandle, id: string, neededKiB = 1) {
  return text(handle, 'copy', `${handover}/${id}`, `.annex-in-${id}`, String(neededKiB));
}

async function readOutput({ stdout, exited }: ExecBytesResult) {
  const [bytes, exit] = await Promise.all([new Response(stdout).arrayBuffer(), exited]);
  return { bytes: Buffer.from(bytes), code: exit.code };
}

function list(handle: SandboxHandle) {
  return readOutput(handle.execBytes({ argv: listArgv(), timeoutMs }));
}

function download(
  handle: SandboxHandle,
  name: string | Buffer,
  kind: 'file' | 'folder',
  maxBytes = 100_000,
  maxEntries = 100,
) {
  return readOutput(
    handle.execBytes({
      argv: downloadArgv(Buffer.from(name).toString('base64'), kind, maxBytes, maxEntries),
      timeoutMs,
    }),
  );
}

test('copies, moves without replacing another entry, and cleans up by identity', async () => {
  const { handle, hostPath } = await setup();
  await writeFile(join(hostPath, 'first'), 'first copy');
  await writeFile(join(hostPath, 'second'), 'second copy');

  const first = await copy(handle, 'first');
  expect(first.code).toBe(0);
  expect(first.stdout).toMatch(/^\d+:\d+$/);
  expect(await copy(handle, 'first')).toEqual({ code: 1, stdout: '' });
  expect(await text(handle, 'move', '.annex-in-first', 'report.txt', first.stdout)).toEqual({
    code: 0,
    stdout: 'moved',
  });

  const second = await copy(handle, 'second');
  expect(second.code).toBe(0);
  expect(second.stdout).toMatch(/^\d+:\d+$/);
  expect(second.stdout).not.toBe(first.stdout);
  expect(await text(handle, 'move', '.annex-in-second', 'report.txt', first.stdout)).toEqual({
    code: 1,
    stdout: '',
  });
  expect(await text(handle, 'move', '.annex-in-second', 'report.txt', second.stdout)).toEqual({
    code: 0,
    stdout: 'taken',
  });
  expect(await text(handle, 'remove', '.annex-in-second', 'report.txt', second.stdout)).toEqual({
    code: 0,
    stdout: '',
  });
  expect(Buffer.from(await handle.readFile('shared/report.txt')).toString()).toBe('first copy');
  await rejects(handle.readFile('shared/.annex-in-second'), { code: 'no_such_file' });

  expect(await text(handle, 'remove', '.annex-in-first', 'report.txt', first.stdout)).toEqual({
    code: 0,
    stdout: '',
  });
  await rejects(handle.readFile('shared/report.txt'), { code: 'no_such_file' });
});

test('refuses a copy when the guest has fewer free KiB than requested', async () => {
  const { handle, manager, hostPath } = await setup({ guestFreeBytes: 1025 });
  await writeFile(join(hostPath, 'file'), 'hi');
  expect(await manager.diskHeadroom(agent)).toBe(1025);
  expect(await copy(handle, 'file', 2)).toEqual({ code: 73, stdout: '' });
  await rejects(handle.readFile('shared/.annex-in-file'), { code: 'no_such_file' });
  expect((await copy(handle, 'file')).code).toBe(0);
  expect(await manager.diskHeadroom(agent)).toBe(1023);
});

test('lists byte-exact top-level names and filters out copies in progress', async () => {
  const { handle } = await setup({ now: () => 1234 });
  for await (const event of handle.exec({ argv: ['mkdir', 'shared/folder'], timeoutMs })) {
    if (event.type === 'exit') expect(event.code).toBe(0);
  }
  await handle.writeFile('shared/folder/nested', Uint8Array.of(0));
  await handle.writeFile('shared/.annex-in-hidden', Uint8Array.of(1));
  // A lone low surrogate lets the fake represent a Linux name that macOS cannot create.
  await handle.writeFile('shared/\udcff-é\t\n', Uint8Array.of(2, 3));

  const expected = Buffer.concat([
    Buffer.from('d\t0\t1.2340000000\tfolder\0f\t2\t1.2340000000\t'),
    Buffer.of(0xff),
    Buffer.from('-é\t\n\0'),
  ]);
  expect(await list(handle)).toEqual({ code: 0, bytes: expected });
  const rawName = Buffer.concat([Buffer.of(0xff), Buffer.from('-é\t\n')]);
  expect(await download(handle, rawName, 'file')).toEqual({ code: 0, bytes: Buffer.of(2, 3) });
});

test('downloads regular files or returns a refusal before stdout', async () => {
  const { handle } = await setup();
  const bytes = Buffer.of(0, 240, 255);
  await handle.writeFile('shared/report.txt', bytes);
  await handle.writeFile('outside', bytes);
  expect(await download(handle, 'report.txt', 'file', 3)).toEqual({ code: 0, bytes });
  for (const name of ['missing', '../outside', '../x', '.', '..'])
    expect(await download(handle, name, 'file')).toEqual({ code: 44, bytes: Buffer.alloc(0) });
  expect(await download(handle, 'report.txt', 'folder')).toEqual({
    code: 44,
    bytes: Buffer.alloc(0),
  });
  expect(await download(handle, 'report.txt', 'file', 2)).toEqual({
    code: 45,
    bytes: Buffer.alloc(0),
  });
});

test('refuses Shared downloads with the old Python path', async () => {
  const { handle } = await setup();
  await handle.writeFile('shared/report.txt', Uint8Array.of(42));
  const argv = downloadArgv(Buffer.from('report.txt').toString('base64'), 'file', 100, 1).map(
    (arg) => (arg === '/usr/local/bin/python3' ? '/usr/bin/python3' : arg),
  );
  expect(argv).toContain('/usr/bin/python3');
  const result = handle.execBytes({ argv, timeoutMs });
  expect(await readOutput(result)).toEqual({ code: 127, bytes: Buffer.alloc(0) });
  expect(await result.stderr).toBe('/usr/bin/python3: No such file or directory\n');
});

test('refuses a text exec with a shell path missing from the guest', async () => {
  const { handle } = await setup();
  const events = [];
  for await (const event of handle.exec({ argv: ['/usr/local/bin/sh', '-c', 'true'], timeoutMs }))
    events.push(event);
  expect(events).toEqual([
    { type: 'stderr', data: '/usr/local/bin/sh: No such file or directory\n' },
    { type: 'exit', code: 127 },
  ]);
});

test.each(['/bin/bash', '/usr/bin/bash'])('runs fake Bash through %s', async (path) => {
  const { handle } = await setup();
  const events = [];
  for await (const event of handle.exec({ argv: [path, '-c', 'echo ok'], timeoutMs }))
    events.push(event);
  expect(events).toEqual([
    { type: 'stdout', data: 'ok\n' },
    { type: 'exit', code: 0 },
  ]);
});

function readTar(tar: Buffer) {
  const entries = [];
  let longName: string | undefined;
  let offset = 0;
  while (offset < tar.length && tar[offset] !== 0) {
    const header = tar.subarray(offset, offset + 512);
    const octal = (start: number, end: number) => parseInt(header.toString('ascii', start, end), 8);
    const size = octal(124, 136);
    const data = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    expect(header.toString('ascii', 257, 265)).toBe('ustar  \0');
    expect(octal(148, 156)).toBe(
      header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 0x20 : byte), 0),
    );
    if (header[156] === 0x4c) {
      expect(header.toString('ascii', 0, 13)).toBe('././@LongLink');
      expect(data.at(-1)).toBe(0);
      longName = data.toString('utf8', 0, data.length - 1);
      continue;
    }
    entries.push({
      path: longName ?? header.toString('utf8', 0, 100).split('\0')[0],
      type: header.toString('ascii', 156, 157),
      mode: octal(100, 108),
      mtime: octal(136, 148),
      data,
    });
    longName = undefined;
  }
  expect(longName).toBeUndefined();
  expect(tar.subarray(offset)).toEqual(Buffer.alloc(1024));
  return entries;
}

test('copies a nested folder and downloads a bounded GNU tar with its structure and metadata', async () => {
  const { handle, hostPath } = await setup();
  const root = join(hostPath, 'folder');
  const nested = join(root, 'nested');
  const longName = `${'é'.repeat(50)}.bin`;
  const file = join(nested, longName);
  const bytes = Buffer.of(1, 0, 255);
  const mtime = 1_700_000_000;
  await mkdir(nested, { recursive: true });
  await writeFile(file, bytes);
  for (const [path, mode] of [
    [root, 0o755],
    [nested, 0o751],
    [file, 0o640],
  ] as const) {
    await chmod(path, mode);
    await utimes(path, mtime, mtime);
  }
  const copied = await copy(handle, 'folder');
  expect(copied.code).toBe(0);
  expect(await text(handle, 'move', '.annex-in-folder', 'folder', copied.stdout)).toEqual({
    code: 0,
    stdout: 'moved',
  });
  await rm(root, { recursive: true });
  expect(Buffer.from(await handle.readFile(`shared/folder/nested/${longName}`))).toEqual(bytes);
  const snapshot = await list(handle);
  expect(snapshot.code).toBe(0);
  expect(snapshot.bytes.toString()).toMatch(/^d\t\d+\t1700000000\.0000000000\tfolder\0$/);
  const tar = await download(handle, 'folder', 'folder');
  expect(tar.code).toBe(0);
  expect(readTar(tar.bytes)).toEqual([
    { path: 'folder', type: '5', mode: 0o755, mtime, data: Buffer.alloc(0) },
    { path: 'folder/nested', type: '5', mode: 0o751, mtime, data: Buffer.alloc(0) },
    { path: `folder/nested/${longName}`, type: '0', mode: 0o640, mtime, data: bytes },
  ]);
  expect(await download(handle, 'folder', 'folder', tar.bytes.length, 3)).toEqual(tar);
  expect(await download(handle, 'folder', 'folder', tar.bytes.length, 2)).toEqual({
    code: 45,
    bytes: Buffer.alloc(0),
  });
  expect(await download(handle, 'folder', 'folder', tar.bytes.length - 1)).toEqual({
    code: 45,
    bytes: Buffer.alloc(0),
  });
  expect(await download(handle, 'folder', 'file')).toEqual({ code: 44, bytes: Buffer.alloc(0) });
});

test('leaves binary cat and unrecognized command behavior in place', async () => {
  const { handle } = await setup();
  await handle.writeFile('shared/test', Uint8Array.of(42));
  expect(
    await readOutput(handle.execBytes({ argv: ['cat', '--', 'shared/test'], timeoutMs })),
  ).toEqual({
    code: 0,
    bytes: Buffer.of(42),
  });
  expect(await readOutput(handle.execBytes({ argv: listArgv().slice(5), timeoutMs }))).toEqual({
    code: 127,
    bytes: Buffer.alloc(0),
  });
  expect(await text(handle, 'other', 'some', 'extra', 'args')).toEqual({ code: 127, stdout: '' });
});
