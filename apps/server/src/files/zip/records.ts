import { Buffer } from 'node:buffer';

// PKWARE APPNOTE sections 4.3–4.5: https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
const MAX_16 = 0xffff;
const MAX_32 = 0xffffffff;
const MAX_32_BIG = BigInt(MAX_32);
const UTF8 = 1 << 11;
const DATA_DESCRIPTOR = 1 << 3;
const DOS_DATE = (1 << 5) | 1; // 1980-01-01
const VERSION = 20;
const ZIP64_VERSION = 45;
const UNIX = 3 << 8;

export interface ZipMember {
  name: Buffer;
  directory: boolean;
  size: number;
  zip64Sizes: boolean;
}

/** Reserve ZIP64 before starting a file whose deflated size might reach the limit. */
export function needsZip64Sizes(size: number): boolean {
  // A conservative upper bound for zlib's raw deflate, including expansion for incompressible data.
  const bound = size + Math.ceil(size / 8) + Math.ceil(size / 64) + 32;
  return bound >= MAX_32;
}

function flags(directory: boolean): number {
  return directory ? UTF8 : UTF8 | DATA_DESCRIPTOR;
}

function zip64Extra(record: Buffer, offset: number, values: bigint[]): void {
  if (!values.length) return;
  record.writeUInt16LE(1, offset);
  record.writeUInt16LE(values.length * 8, offset + 2);
  for (const [index, value] of values.entries()) {
    record.writeBigUInt64LE(value, offset + 4 + index * 8);
  }
}

export function localHeader({ name, directory, zip64Sizes }: ZipMember): Buffer {
  const extraLength = zip64Sizes ? 20 : 0;
  const record = Buffer.alloc(30 + name.length + extraLength);
  record.writeUInt32LE(0x04034b50, 0);
  record.writeUInt16LE(zip64Sizes ? ZIP64_VERSION : VERSION, 4);
  record.writeUInt16LE(flags(directory), 6);
  record.writeUInt16LE(directory ? 0 : 8, 8); // stored directory or deflated file
  record.writeUInt16LE(DOS_DATE, 12);
  if (zip64Sizes) {
    record.writeUInt32LE(MAX_32, 18);
    record.writeUInt32LE(MAX_32, 22);
    zip64Extra(record, 30 + name.length, [0n, 0n]); // sizes follow in the descriptor
  }
  record.writeUInt16LE(name.length, 26);
  record.writeUInt16LE(extraLength, 28);
  record.set(name, 30);
  return record;
}

export function dataDescriptor(entry: ZipMember, checksum: number, compressedSize: bigint): Buffer {
  const record = Buffer.alloc(entry.zip64Sizes ? 24 : 16);
  record.writeUInt32LE(0x08074b50, 0);
  record.writeUInt32LE(checksum, 4);
  if (entry.zip64Sizes) {
    record.writeBigUInt64LE(compressedSize, 8);
    record.writeBigUInt64LE(BigInt(entry.size), 16);
  } else {
    record.writeUInt32LE(Number(compressedSize), 8);
    record.writeUInt32LE(entry.size, 12);
  }
  return record;
}

export function centralHeader(
  { name, directory, size, zip64Sizes }: ZipMember,
  offset: bigint,
  checksum: number,
  compressedSize: bigint,
): Buffer {
  const zip64Offset = offset >= MAX_32_BIG;
  const version = zip64Sizes || zip64Offset ? ZIP64_VERSION : VERSION;
  const extra = zip64Sizes ? [BigInt(size), compressedSize] : [];
  if (zip64Offset) extra.push(offset);
  const extraLength = extra.length ? 4 + extra.length * 8 : 0;
  const record = Buffer.alloc(46 + name.length + extraLength);
  record.writeUInt32LE(0x02014b50, 0);
  record.writeUInt16LE(UNIX | version, 4);
  record.writeUInt16LE(version, 6);
  record.writeUInt16LE(flags(directory), 8);
  record.writeUInt16LE(directory ? 0 : 8, 10);
  record.writeUInt16LE(DOS_DATE, 14);
  record.writeUInt32LE(checksum, 16);
  record.writeUInt32LE(zip64Sizes ? MAX_32 : Number(compressedSize), 20);
  record.writeUInt32LE(zip64Sizes ? MAX_32 : size, 24);
  record.writeUInt16LE(name.length, 28);
  record.writeUInt16LE(extraLength, 30);
  // Use ordinary permissions and never preserve executable or special permission bits.
  record.writeUInt32LE(directory ? 0o40755 * 0x10000 + 0x10 : 0o100644 * 0x10000, 38);
  record.writeUInt32LE(zip64Offset ? MAX_32 : Number(offset), 42);
  record.set(name, 46);
  zip64Extra(record, 46 + name.length, extra);
  return record;
}

export function endRecords(
  count: number,
  offset: bigint,
  size: bigint,
  zip64Entries = false,
): Buffer {
  const zip64 = zip64Entries || count >= MAX_16 || offset >= MAX_32_BIG || size >= MAX_32_BIG;
  const record = Buffer.alloc(zip64 ? 56 + 20 + 22 : 22);
  let end = 0;
  if (zip64) {
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(UNIX | ZIP64_VERSION, 12);
    record.writeUInt16LE(ZIP64_VERSION, 14);
    record.writeBigUInt64LE(BigInt(count), 24);
    record.writeBigUInt64LE(BigInt(count), 32);
    record.writeBigUInt64LE(size, 40);
    record.writeBigUInt64LE(offset, 48);
    record.writeUInt32LE(0x07064b50, 56);
    record.writeBigUInt64LE(offset + size, 64);
    record.writeUInt32LE(1, 72); // total disks
    end = 76;
  }
  const classicCount = Math.min(count, MAX_16);
  record.writeUInt32LE(0x06054b50, end);
  record.writeUInt16LE(classicCount, end + 8);
  record.writeUInt16LE(classicCount, end + 10);
  record.writeUInt32LE(size >= MAX_32_BIG ? MAX_32 : Number(size), end + 12);
  record.writeUInt32LE(offset >= MAX_32_BIG ? MAX_32 : Number(offset), end + 16);
  return record;
}
