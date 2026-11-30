import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { DownloadLimitError, type ReadChunk } from './stream.ts';

const BLOCK = 512;
const CHUNK_SIZE = 64 * 1024;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_METADATA_RECORDS = 8;
const MAX_ZIP_PATH_BYTES = 0xffff;
const SLASH = Buffer.from('/');
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ESCAPED_NAME = '~annex-bytes~';
const WINDOWS_DEVICE = /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/iu;

function invalidTar(message: string): Error {
  return new Error(`Invalid tar: ${message}`);
}

function field(bytes: Buffer): Buffer {
  const end = bytes.indexOf(0);
  return end === -1 ? bytes : bytes.subarray(0, end);
}

function tarNumber(bytes: Buffer): number {
  if (bytes[0] === 0x80) {
    // GNU base-256 encoding for positive sizes that exceed the octal field.
    let value = 0;
    for (const byte of bytes.subarray(1)) value = value * 256 + byte;
    if (Number.isSafeInteger(value)) return value;
  } else {
    const octal = /^ *([0-7]+)[ \0]*$/u.exec(bytes.toString('latin1'))?.[1];
    if (octal !== undefined) return Number.parseInt(octal, 8);
  }
  throw invalidTar('bad numeric field');
}

function parseHeader(block: Buffer) {
  const format = block.toString('latin1', 257, 265);
  const posix = format === 'ustar\0' + '00';
  if (!posix && format !== 'ustar  \0') throw new Error('Unsupported tar: expected a ustar header');

  let checksum = 0;
  for (let i = 0; i < block.length; i++) {
    checksum += i >= 148 && i < 156 ? 32 : block.readUInt8(i);
  }
  if (checksum !== tarNumber(block.subarray(148, 156))) throw invalidTar('bad header checksum');

  const name = field(block.subarray(0, 100));
  // The GNU header uses the POSIX prefix area for other fields.
  const prefix = posix ? field(block.subarray(345, 500)) : null;
  return {
    name: prefix?.length ? Buffer.concat([prefix, SLASH, name]) : name,
    size: tarNumber(block.subarray(124, 136)),
    type: String.fromCharCode(block.readUInt8(156)),
  };
}

interface PaxFields {
  name?: Buffer;
  size?: number;
}

function parsePax(bytes: Buffer): PaxFields {
  const fields: PaxFields = {};
  for (let start = 0; start < bytes.length;) {
    const space = bytes.indexOf(32, start);
    const length = space === -1 ? '' : bytes.toString('latin1', start, space);
    const end = start + Number(length);
    if (!/^\d+$/u.test(length) || end <= space + 2 || end > bytes.length || bytes[end - 1] !== 10) {
      throw invalidTar('bad PAX record length');
    }
    const equals = bytes.indexOf(61, space + 1);
    if (equals <= space + 1 || equals >= end - 1) throw invalidTar('bad PAX record');
    const key = bytes.toString('latin1', space + 1, equals);
    const value = bytes.subarray(equals + 1, end - 1);
    if (key === 'path') fields.name = value;
    if (key === 'size') {
      const decimal = value.toString('latin1');
      const size = Number(decimal);
      if (!/^\d+$/u.test(decimal) || !Number.isSafeInteger(size)) throw invalidTar('bad PAX size');
      fields.size = size;
    }
    if (key.startsWith('GNU.sparse.') || key === 'SCHILY.realsize') {
      throw new Error('Unsupported tar: sparse file metadata');
    }
    start = end;
  }
  return fields;
}

function escapedName(raw: Buffer, text: string): string {
  const escaped = ESCAPED_NAME + text;
  if (Buffer.byteLength(escaped) <= 255) return escaped;
  // Hex can more than double a component's length. Keep it extractable on the host.
  return `${ESCAPED_NAME}sha256-${createHash('sha256').update(raw).digest('hex')}`;
}

function safeName(bytes: Buffer, directory: boolean): Buffer | undefined {
  if (bytes.length > MAX_ZIP_PATH_BYTES) return;
  // Reject ASCII controls and separators that can be interpreted as Windows paths.
  for (const byte of bytes) {
    if (byte < 32 || byte === 127 || byte === 92 || byte === 58) return;
  }

  const parts: string[] = [];
  for (let start = 0; start < bytes.length;) {
    const slash = bytes.indexOf(47, start);
    const end = slash === -1 ? bytes.length : slash;
    const raw = bytes.subarray(start, end);
    start = end + 1;
    if (raw.length === 0) continue;

    let name: string;
    try {
      name = UTF8.decode(raw);
    } catch {
      parts.push(escapedName(raw, raw.toString('hex')));
      continue;
    }
    if (name === '.') continue;
    const windows = name.trimEnd();
    if (
      /^\.*$/u.test(windows) ||
      /\p{Cc}/u.test(name) ||
      WINDOWS_DEVICE.test(windows.split('.', 1)[0]?.trimEnd() ?? '')
    )
      return;
    // Escape literal uses of the marker too, so byte names have distinct encodings.
    parts.push(name.toLowerCase().startsWith(ESCAPED_NAME) ? escapedName(raw, name) : name);
  }

  if (!parts.length) return;
  const name = Buffer.from(parts.join('/') + (directory ? '/' : ''));
  if (name.length <= MAX_ZIP_PATH_BYTES) return name;
}

class TarInput {
  #chunk: Uint8Array | undefined;
  #position = 0;
  readonly #read: ReadChunk;
  readonly #maxBytes: number;
  readonly #signal: AbortSignal;

  constructor(read: ReadChunk, maxBytes: number, signal: AbortSignal) {
    this.#read = read;
    this.#maxBytes = maxBytes;
    this.#signal = signal;
  }

  checkSize(length: number): void {
    if (length > this.#maxBytes - this.#position) throw new DownloadLimitError('bytes');
  }

  async next(max: number): Promise<Uint8Array | undefined> {
    this.#signal.throwIfAborted();
    while (!this.#chunk) {
      const next = await this.#read();
      if (!next) return;
      if (next.length) this.#chunk = next;
    }
    const chunk = this.#chunk.subarray(0, max);
    this.#chunk =
      chunk.length < this.#chunk.length ? this.#chunk.subarray(chunk.length) : undefined;
    this.#position += chunk.length;
    return chunk;
  }

  async *chunks(length: number): AsyncGenerator<Uint8Array, void> {
    while (length > 0) {
      const chunk = await this.next(Math.min(length, CHUNK_SIZE));
      if (!chunk) throw invalidTar('unexpected end of stream');
      length -= chunk.length;
      yield chunk;
    }
  }

  async readExactly(length: number): Promise<Buffer> {
    const bytes = Buffer.alloc(length);
    let offset = 0;
    for await (const chunk of this.chunks(length)) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  }

  async skip(length: number): Promise<void> {
    for await (const _ of this.chunks(length)) {
      // Consume the bytes without retaining them.
    }
  }
}

export interface TarMember {
  name: Buffer;
  size: number;
  directory: boolean;
  contents: AsyncIterable<Uint8Array>;
}

/** POSIX ustar and GNU tar headers, with GNU long names and local PAX path/size. */
export async function* tarMembers(
  read: ReadChunk,
  maxBytes: number,
  maxEntries: number,
  signal: AbortSignal,
): AsyncGenerator<TarMember, void> {
  const input = new TarInput(read, maxBytes, signal);
  let members = 0;
  let extensions = 0;
  let pending: PaxFields | undefined;

  for (;;) {
    const block = await input.readExactly(BLOCK);
    if (!block.some((byte) => byte !== 0)) {
      if (pending || (await input.readExactly(BLOCK)).some((byte) => byte !== 0)) {
        throw invalidTar('incomplete end marker');
      }
      // GNU tar pads the final record. Drain to EOF to observe any upstream error.
      let trailing: Uint8Array | undefined;
      while ((trailing = await input.next(CHUNK_SIZE))) {
        if (trailing.some((byte) => byte !== 0))
          throw invalidTar('unexpected data after end marker');
      }
      return;
    }

    const header = parseHeader(block);
    const { type } = header;
    const extension = type === 'x' || type === 'g' || type === 'L' || type === 'K';
    const size = extension ? header.size : (pending?.size ?? header.size);
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;
    input.checkSize(size + padding);

    if (extension) {
      if (++extensions > MAX_METADATA_RECORDS || size > MAX_METADATA_BYTES) {
        throw new Error('Unsupported tar: too much entry metadata');
      }
      const data = await input.readExactly(size);
      if (type === 'x') pending = { ...pending, ...parsePax(data) };
      if (type === 'L') pending = { ...pending, name: field(data) };
      if (type === 'K') pending ??= {};
      if (type === 'g' && Object.keys(parsePax(data)).length) {
        throw new Error('Unsupported tar: global PAX path or size');
      }
      await input.skip(padding);
      continue;
    }

    if (++members > maxEntries) throw new DownloadLimitError('entries');
    const rawName = pending?.name ?? header.name;
    pending = undefined;
    extensions = 0;

    const directory = type === '5';
    if (directory || type === '0' || type === '\0') {
      const name = safeName(rawName, directory);
      if (name && (!directory || size === 0)) {
        yield { name, size, directory, contents: input.chunks(size) };
      } else {
        await input.skip(size);
      }
    } else if (type === '1' || type === '2' || type === '3' || type === '4' || type === '6') {
      // Hard links, symbolic links, character/block devices, and FIFOs.
      await input.skip(size);
    } else {
      throw new Error(`Unsupported tar: entry type 0x${type.charCodeAt(0).toString(16)}`);
    }
    await input.skip(padding);
  }
}
