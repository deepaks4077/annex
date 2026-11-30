import { expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { DownloadLimitError, limitFileStream, tarToZip } from '../../src/files/zip/index.ts';
import {
  centralHeader,
  dataDescriptor,
  endRecords,
  localHeader,
  needsZip64Sizes,
} from '../../src/files/zip/records.ts';

const BLOCK = 512;
const END = Buffer.alloc(BLOCK * 2);
const CAPS = { maxBytes: 1024 * 1024, maxEntries: 100 };

async function inTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'annex-zip-test-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function checksum(block: Buffer): void {
  block.fill(32, 148, 156);
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
}

function header(name: string | Buffer, type = '0', size = 0): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.set(Buffer.from(name), 0);
  block.write('0000644', 100);
  block.write('0000000', 108);
  block.write('0000000', 116);
  block.write(size.toString(8).padStart(11, '0'), 124);
  block.write('00000000000', 136);
  block.write(type, 156);
  block.write('ustar\0' + '00', 257);
  checksum(block);
  return block;
}

function member(name: string | Buffer, data: string | Buffer = '', type = '0'): Buffer {
  const payload = Buffer.from(data);
  const padding = (BLOCK - (payload.length % BLOCK)) % BLOCK;
  return Buffer.concat([header(name, type, payload.length), payload, Buffer.alloc(padding)]);
}

function pax(key: string, value: string): string {
  const record = ` ${key}=${value}\n`;
  const size = Buffer.byteLength(record);
  let length = size + 1;
  while (length !== size + String(length).length) length = size + String(length).length;
  return `${length}${record}`;
}

function bytes(data: Buffer, chunkSize = data.length || 1): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream(
    {
      pull(controller) {
        if (offset === data.length) {
          controller.close();
          return;
        }
        const chunk = data.subarray(offset, offset + chunkSize);
        offset += chunk.length;
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  return Buffer.from(await new Response(stream).arrayBuffer());
}

function zipNames(zip: Buffer): string[] {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  let cursor = zip.readUInt32LE(end + 16);
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(cursor)).toBe(0x02014b50);
    expect(zip.readUInt16LE(cursor + 8) & 0x800).toBe(0x800);
    const length = zip.readUInt16LE(cursor + 28);
    names.push(zip.toString('utf8', cursor + 46, cursor + 46 + length));
    cursor += 46 + length + zip.readUInt16LE(cursor + 30);
  }
  expect(cursor).toBe(end);
  return names;
}

function command(args: string[]): void {
  const result = Bun.spawnSync(args, { stdout: 'pipe', stderr: 'pipe' });
  if (!result.success) {
    throw new Error(
      `${args[0] ?? ''} exited ${String(result.exitCode)}: ${result.stderr.toString()}`,
    );
  }
}

const gnuTar = Bun.which('gtar');
const nativeTar = Bun.spawnSync(['tar', '--version']).stdout.toString();
const formats: [string, string, string[]][] = [
  ['ustar', 'tar', ['--format=ustar']],
  ['PAX', 'tar', ['--format=pax']],
];
if (nativeTar.includes('GNU tar')) {
  formats.push(['GNU tar default', 'tar', []]);
} else {
  formats.push(['GNU format from bsdtar', 'tar', ['--format=gnutar']]);
  if (gnuTar) formats.push(['GNU tar default', gnuTar, []]);
}

test.each(formats)('round-trips %s from tar through unzip', async (format, tar, args) => {
  await inTempDir(async (dir) => {
    const root = 'folder';
    const nested = 'nested-'.repeat(12);
    const leaf =
      format === 'ustar' ? 'document-'.repeat(9) + 'é.txt' : 'document-'.repeat(20) + 'é.txt';
    const source = join(dir, root);
    const data = randomBytes(130_321);
    await mkdir(join(source, nested), { recursive: true });
    await mkdir(join(source, 'empty'));
    await writeFile(join(source, nested, leaf), data);
    await writeFile(join(source, 'zero.txt'), '');
    await writeFile(join(dir, 'source.txt'), 'hard link source');
    await link(join(dir, 'source.txt'), join(dir, 'hardlink.txt'));
    await symlink('source.txt', join(dir, 'symlink.txt'));
    command(['mkfifo', join(dir, 'fifo')]);
    const longLinks: string[] = [];
    if (format !== 'ustar') {
      await symlink('missing-target-'.repeat(12), join(dir, 'longlink.txt'));
      longLinks.push('longlink.txt');
    }

    const child = Bun.spawn(
      [
        tar,
        ...args,
        '-cf',
        '-',
        '-C',
        dir,
        '--',
        root,
        'source.txt',
        'hardlink.txt',
        'symlink.txt',
        'fifo',
        ...longLinks,
      ],
      { env: { ...process.env, COPYFILE_DISABLE: '1' }, stdout: 'pipe', stderr: 'pipe' },
    );
    const stderr = new Response(child.stderr).text();
    const zip = await collect(tarToZip(child.stdout, CAPS));
    expect(await child.exited, await stderr).toBe(0);
    expect(zipNames(zip).toSorted()).toEqual(
      [
        `${root}/`,
        `${root}/empty/`,
        `${root}/${nested}/`,
        `${root}/${nested}/${leaf}`,
        `${root}/zero.txt`,
        'source.txt',
      ].toSorted(),
    );

    const zipPath = join(dir, 'folder.zip');
    const extracted = join(dir, 'unzip');
    await writeFile(zipPath, zip);
    command(['unzip', '-qq', zipPath, '-d', extracted]);
    expect(await readFile(join(extracted, root, nested, leaf))).toEqual(data);
    expect(await readFile(join(extracted, root, 'zero.txt'), 'utf8')).toBe('');
    expect(await readdir(join(extracted, root, 'empty'))).toEqual([]);
    expect((await readdir(extracted)).toSorted()).toEqual([root, 'source.txt']);
    if (process.platform === 'darwin') {
      const ditto = join(dir, 'ditto');
      command(['ditto', '-x', '-k', zipPath, ditto]);
      expect(await readFile(join(ditto, root, nested, leaf))).toEqual(data);
    }
  });
});

test('cleans absolute and dot paths, and skips unsafe paths and special files', async () => {
  const tar = Buffer.concat([
    member('/folder//./keep.txt', 'kept'),
    member('./', '', '5'),
    member('../escape.txt', 'bad'),
    member('folder/../escape.txt', 'bad'),
    member('folder/.. /escape.txt', 'bad'),
    member('folder/\\escape.txt', 'bad'),
    member('C:/escape.txt', 'bad'),
    member('folder/PRN.txt', 'bad'),
    member('', 'bad'),
    member('folder/new\nline', 'bad'),
    member('folder/c1\u0085', 'bad'),
    member('folder/link', '', '1'),
    member('folder/symlink', '', '2'),
    member('folder/char-device', '', '3'),
    member('folder/block-device', '', '4'),
    member('folder/fifo', '', '6'),
    member('pax-metadata', pax('path', '../../outside'), 'x'),
    member('placeholder', 'bad'),
    member('gnu-long-name', 'folder/../../outside\0', 'L'),
    member('placeholder', 'bad'),
    member('folder/last.txt', 'kept'),
    END,
  ]);
  const zip = await collect(tarToZip(bytes(tar, 37), CAPS));
  expect(zipNames(zip)).toEqual(['folder/keep.txt', 'folder/last.txt']);
});

test('encodes non-UTF-8 components as distinct valid UTF-8 ZIP names', async () => {
  const longName = Buffer.concat([Buffer.from('d/'), Buffer.alloc(255, 0xff), Buffer.alloc(1)]);
  const tar = Buffer.concat([
    member(Buffer.from([0x64, 0x2f, 0xff]), 'raw filename'),
    member(Buffer.from([0x64, 0x2f, 0xfe]), 'another raw filename'),
    member('d/~annex-bytes~ff', 'literal escape marker'),
    member('d/�', 'literal replacement character'),
    member('gnu-long-name', longName, 'L'),
    member('placeholder', 'long name contents'),
    END,
  ]);
  const zip = await collect(tarToZip(bytes(tar), CAPS));
  const names = zipNames(zip);
  expect(names.slice(0, 4)).toEqual([
    'd/~annex-bytes~ff',
    'd/~annex-bytes~fe',
    'd/~annex-bytes~~annex-bytes~ff',
    'd/�',
  ]);
  const longEscapedName = names[4];
  if (!longEscapedName) throw new Error('Missing the long byte name');
  expect(longEscapedName).toMatch(/^d\/~annex-bytes~sha256-[0-9a-f]{64}$/u);
  await inTempDir(async (dir) => {
    const path = join(dir, 'bytes.zip');
    await writeFile(path, zip);
    command(['unzip', '-qq', path, '-d', dir]);
    expect(await readFile(join(dir, longEscapedName), 'utf8')).toBe('long name contents');
  });
});

test('applies byte-counted PAX path and size records to one member', async () => {
  const tar = Buffer.concat([
    member(
      'pax-metadata',
      pax('mtime', '1.234') + pax('path', 'folder/multibyte-é.txt') + pax('size', '4'),
      'x',
    ),
    header('fallback'),
    Buffer.from('text'),
    Buffer.alloc(BLOCK - 4),
    member('folder/next.txt', 'next'),
    END,
  ]);
  const zip = await collect(tarToZip(bytes(tar, 7), { ...CAPS, maxEntries: 2 }));
  expect(zipNames(zip)).toEqual(['folder/multibyte-é.txt', 'folder/next.txt']);
});

test('refuses truncated tar, bad checksums, and unsupported record types', () => {
  const bad = header('checksum');
  bad[0] = 0x61;
  const invalid: [Buffer, string][] = [
    [Buffer.concat([header('truncated', '0', 100), Buffer.from('short')]), 'unexpected end'],
    [Buffer.concat([member('text', 'hello'), Buffer.alloc(BLOCK)]), 'unexpected end'],
    [Buffer.concat([bad, END]), 'bad header checksum'],
    [Buffer.concat([header('sparse', 'S'), END]), 'Unsupported tar: entry type'],
    [
      Buffer.concat([member('pax', pax('GNU.sparse.major', '1'), 'x'), END]),
      'sparse file metadata',
    ],
    [Buffer.concat([member('pax', '99 path=foo\n', 'x'), END]), 'bad PAX record length'],
    [Buffer.concat([END, Buffer.from('not padding')]), 'unexpected data after end marker'],
    [Buffer.alloc(BLOCK, 0x61), 'expected a ustar header'],
  ];
  for (const [tar, error] of invalid) {
    expect(collect(tarToZip(bytes(tar, 113), CAPS))).rejects.toThrow(error);
  }
});

test('caps all incoming bytes and counts skipped tar members', async () => {
  const tar = Buffer.concat([
    member('../unsafe'),
    member('link', '', '2'),
    END,
    Buffer.alloc(BLOCK),
  ]);
  expect(
    zipNames(await collect(tarToZip(bytes(tar), { maxBytes: tar.length, maxEntries: 2 }))),
  ).toEqual([]);
  expect(
    collect(tarToZip(bytes(tar, BLOCK), { maxBytes: tar.length - 1, maxEntries: 2 })),
  ).rejects.toMatchObject({ limit: 'bytes' });
  expect(
    collect(tarToZip(bytes(tar, BLOCK), { maxBytes: tar.length, maxEntries: 1 })),
  ).rejects.toMatchObject({ limit: 'entries' });

  const huge = header('large.bin');
  huge.fill(0, 124, 136);
  huge[124] = 0x80;
  huge.writeBigUInt64BE(5_000_000_000n, 128);
  checksum(huge);
  let pulled = 0;
  const input = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (++pulled === 1) controller.enqueue(huge);
      },
    },
    { highWaterMark: 0 },
  );
  expect(tarToZip(input, CAPS).getReader().read()).rejects.toBeInstanceOf(DownloadLimitError);
  expect(pulled).toBe(1);
  expect(input.locked).toBe(false);
});

test('streams plain files and propagates byte caps and upstream errors', async () => {
  const input = Buffer.from([0, 4, 200, 255]);
  expect(await collect(limitFileStream(bytes(input, 2), { maxBytes: 4 }))).toEqual(input);
  expect(collect(limitFileStream(bytes(input, 2), { maxBytes: 3 }))).rejects.toMatchObject({
    limit: 'bytes',
  });
  expect(await collect(limitFileStream(bytes(Buffer.alloc(0)), { maxBytes: 0 }))).toHaveLength(0);

  const reason = new Error('guest failed');
  let pulls = 0;
  const failedTar = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++pulls === 1) {
        controller.enqueue(new Uint8Array());
      } else if (pulls === 2) {
        controller.enqueue(END);
      } else {
        controller.error(reason);
      }
    },
  });
  expect(collect(tarToZip(failedTar, CAPS))).rejects.toBe(reason);
});

test('aborting before a pull cancels and unlocks the source', async () => {
  const abort = new AbortController();
  const reason = new Error('download aborted');
  abort.abort(reason);
  const cancelled = Promise.withResolvers<unknown>();
  const input = new ReadableStream<Uint8Array>({ cancel: cancelled.resolve });
  const output = tarToZip(input, { ...CAPS, signal: abort.signal });
  expect(output.getReader().read()).rejects.toBe(reason);
  expect(await cancelled.promise).toBe(reason);
  expect(input.locked).toBe(false);
});

test.each(['abort', 'cancel'] as const)(
  '%s interrupts a source read during compression',
  async (mode) => {
    const abort = new AbortController();
    const waiting = Promise.withResolvers<undefined>();
    const cancelled = Promise.withResolvers<unknown>();
    let pulls = 0;
    const input = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (++pulls === 1) controller.enqueue(header('large.bin', '0', 1024 * 1024));
          else waiting.resolve(undefined);
        },
        cancel: cancelled.resolve,
      },
      { highWaterMark: 0 },
    );
    const reader = tarToZip(input, {
      ...CAPS,
      maxBytes: 2 * CAPS.maxBytes,
      signal: abort.signal,
    }).getReader();
    await reader.read(); // Local file header, before the deflater starts.
    const reading = reader.read();
    await waiting.promise;
    const reason = new Error('download stopped');
    if (mode === 'abort') {
      abort.abort(reason);
      expect(reading).rejects.toBe(reason);
    } else {
      await reader.cancel(reason);
      expect((await reading).done).toBe(true);
    }
    expect(await cancelled.promise).toBe(reason);
    expect(input.locked).toBe(false);
  },
);

test('keeps read-ahead bounded while a ZIP reader is slow or paused', async () => {
  const chunkSize = 64 * 1024;
  const size = 64 * 1024 * 1024;
  // The repeated block exceeds deflate's 32 KiB history and is effectively incompressible.
  const data = randomBytes(chunkSize);
  let read = 0;
  let wasCancelled = false;
  const input = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controller.enqueue(header('large.bin', '0', size));
      },
      pull(controller) {
        if (read === size) {
          controller.enqueue(END);
          controller.close();
        } else {
          read += data.length;
          controller.enqueue(Buffer.from(data));
        }
      },
      cancel() {
        wasCancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const reader = tarToZip(input, { ...CAPS, maxBytes: size + 3 * BLOCK }).getReader();
  try {
    await Bun.sleep(10);
    expect(read).toBe(0);
    await reader.read(); // Local header.
    expect(read).toBe(0);
    let compressedBytes = 0;
    for (let pull = 0; pull < 12; pull++) {
      const result = await reader.read();
      expect(result.done).toBe(false);
      compressedBytes += result.value?.length ?? 0;
      await Bun.sleep(10);
      // Relative to the bytes received, less than sixteen source chunks can be in flight.
      expect(read - compressedBytes).toBeLessThan(1024 * 1024);
    }
    await Bun.sleep(50);
    expect(read - compressedBytes).toBeLessThan(1024 * 1024);
  } finally {
    await reader.cancel();
  }
  expect(wasCancelled).toBe(true);
});

test('ZIP64 encodes large files, offsets, directory sizes and entry counts', () => {
  const limit = 0xffffffffn;
  const entry = {
    name: Buffer.from('large'),
    directory: false,
    size: Number(limit + 15n),
    zip64Sizes: true,
  };
  expect(needsZip64Sizes(1_000_000_000)).toBe(false);
  expect(needsZip64Sizes(Number(limit - 10n))).toBe(true);
  expect(needsZip64Sizes(entry.size)).toBe(true);
  const local = localHeader(entry);
  expect(local.readUInt16LE(4)).toBe(45);
  expect(local.readUInt32LE(18)).toBe(Number(limit));
  expect(local.readUInt32LE(22)).toBe(Number(limit));
  expect(local.readUInt16LE(35)).toBe(1);
  expect(local.readUInt16LE(37)).toBe(16);
  expect(local.readBigUInt64LE(39)).toBe(0n);
  expect(local.readBigUInt64LE(47)).toBe(0n);

  const compressed = limit + 35n;
  const descriptor = dataDescriptor(entry, 42, compressed);
  expect(descriptor.readUInt32LE(0)).toBe(0x08074b50);
  expect(descriptor.readUInt32LE(4)).toBe(42);
  expect(descriptor.readBigUInt64LE(8)).toBe(compressed);
  expect(descriptor.readBigUInt64LE(16)).toBe(BigInt(entry.size));

  const offset = limit + 100n;
  const central = centralHeader(entry, offset, 42, compressed);
  expect(central.readUInt32LE(20)).toBe(Number(limit));
  expect(central.readUInt32LE(24)).toBe(Number(limit));
  expect(central.readUInt32LE(42)).toBe(Number(limit));
  expect(central.readUInt16LE(51)).toBe(1);
  expect(central.readUInt16LE(53)).toBe(24);
  expect(central.readBigUInt64LE(55)).toBe(BigInt(entry.size));
  expect(central.readBigUInt64LE(63)).toBe(compressed);
  expect(central.readBigUInt64LE(71)).toBe(offset);

  const offsetOnly = centralHeader({ ...entry, size: 1, zip64Sizes: false }, limit, 42, 1n);
  expect(offsetOnly.readUInt32LE(20)).toBe(1);
  expect(offsetOnly.readUInt32LE(24)).toBe(1);
  expect(offsetOnly.readUInt32LE(42)).toBe(Number(limit));
  expect(offsetOnly.readUInt16LE(53)).toBe(8);
  expect(offsetOnly.readBigUInt64LE(55)).toBe(limit);

  expect(endRecords(65534, limit - 1n, limit - 1n)).toHaveLength(22);
  expect(endRecords(1, 0n, limit).readBigUInt64LE(40)).toBe(limit);
  expect(endRecords(1, limit, 0n).readBigUInt64LE(48)).toBe(limit);
  expect(endRecords(65535, 0n, 0n).readBigUInt64LE(32)).toBe(65535n);
  const end = endRecords(65536, offset, limit);
  expect(end.readUInt32LE(0)).toBe(0x06064b50);
  expect(end.readBigUInt64LE(32)).toBe(65536n);
  expect(end.readBigUInt64LE(40)).toBe(limit);
  expect(end.readBigUInt64LE(48)).toBe(offset);
  expect(end.readUInt32LE(56)).toBe(0x07064b50);
  expect(end.readBigUInt64LE(64)).toBe(offset + limit);
  expect(end.readUInt32LE(76)).toBe(0x06054b50);
  expect(end.readUInt16LE(86)).toBe(65535);
});

test('unzip opens a small archive with ZIP64 entry records', async () => {
  await inTempDir(async (dir) => {
    const data = Buffer.from('ZIP64 format test');
    const compressed = deflateRawSync(data);
    const entry = {
      name: Buffer.from('example.txt'),
      directory: false,
      size: data.length,
      zip64Sizes: true,
    };
    const local = localHeader(entry);
    const descriptor = dataDescriptor(entry, crc32(data), BigInt(compressed.length));
    const central = centralHeader(entry, 0n, crc32(data), BigInt(compressed.length));
    const offset = BigInt(local.length + compressed.length + descriptor.length);
    const end = endRecords(1, offset, BigInt(central.length), true);
    const path = join(dir, 'zip64.zip');
    await writeFile(path, Buffer.concat([local, compressed, descriptor, central, end]));
    command(['unzip', '-qq', path, '-d', dir]);
    expect(await readFile(join(dir, 'example.txt'))).toEqual(data);
    if (process.platform === 'darwin') {
      const ditto = join(dir, 'ditto');
      command(['ditto', '-x', '-k', path, ditto]);
      expect(await readFile(join(ditto, 'example.txt'))).toEqual(data);
    }
  });
});
