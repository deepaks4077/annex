import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createDeflateRaw } from 'node:zlib';
import {
  centralHeader,
  dataDescriptor,
  endRecords,
  localHeader,
  needsZip64Sizes,
} from './records.ts';
import { checkLimit, downloadStream, type DownloadStreamOptions } from './stream.ts';
import { tarMembers, type TarMember } from './tar.ts';

export { DownloadLimitError, type DownloadStreamOptions } from './stream.ts';

export interface TarToZipOptions extends DownloadStreamOptions {
  /** Tar members, including skipped members and excluding format extension headers. */
  maxEntries: number;
}

/**
 * Convert GNU tar and ustar/PAX streams to ZIP. maxBytes includes all source bytes,
 * including tar metadata and padding. Only the ZIP directory records are kept until
 * the end. Links, devices, FIFOs and unsafe names are skipped, and unsupported formats
 * or malformed records error the result stream. Cancel either via signal or the reader.
 */
export function tarToZip(
  tar: ReadableStream<Uint8Array>,
  opts: TarToZipOptions,
): ReadableStream<Uint8Array> {
  const { maxEntries, maxBytes } = opts;
  checkLimit(maxEntries, 'maxEntries');
  return downloadStream(tar, opts, (read, signal) =>
    writeZip(tarMembers(read, maxBytes, maxEntries, signal), signal),
  );
}

/** Pass a single file through unchanged, with the same byte cap and cancellation as tarToZip. */
export function limitFileStream(
  file: ReadableStream<Uint8Array>,
  opts: DownloadStreamOptions,
): ReadableStream<Uint8Array> {
  return downloadStream(file, opts, async function* (read) {
    let chunk: Uint8Array | undefined;
    while ((chunk = await read())) yield chunk;
  });
}

const BUFFER_SIZE = 64 * 1024;

async function* deflate(
  contents: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array, void> {
  const input = Readable.from(contents, { objectMode: false, highWaterMark: BUFFER_SIZE });
  const output = createDeflateRaw({ chunkSize: BUFFER_SIZE });
  const completed = pipeline(input, output, { signal });
  // The pipeline can fail between pulls. Its error also reaches the output iterator.
  void completed.catch(() => undefined);
  try {
    yield* output as AsyncIterable<Uint8Array>;
    await completed;
  } finally {
    output.destroy();
    input.destroy();
  }
}

async function* writeZip(
  members: AsyncIterable<TarMember>,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array, void> {
  const centralDirectory: Uint8Array[] = [];
  let offset = 0n;
  let zip64 = false;

  for await (const { name, size, directory, contents } of members) {
    const entry = { name, size, directory, zip64Sizes: needsZip64Sizes(size) };
    zip64 ||= entry.zip64Sizes;
    const start = offset;
    const header = localHeader(entry);
    offset += BigInt(header.length);
    yield header;

    let checksum = 0;
    let compressedSize = 0n;
    if (!directory) {
      const withChecksum = async function* () {
        for await (const chunk of contents) {
          checksum = crc32(chunk, checksum);
          yield chunk;
        }
      };
      for await (const chunk of deflate(withChecksum(), signal)) {
        compressedSize += BigInt(chunk.length);
        yield chunk;
      }
      const descriptor = dataDescriptor(entry, checksum, compressedSize);
      offset += compressedSize + BigInt(descriptor.length);
      yield descriptor;
    }
    centralDirectory.push(centralHeader(entry, start, checksum, compressedSize));
  }

  let centralSize = 0n;
  for (const record of centralDirectory) {
    centralSize += BigInt(record.length);
    yield record;
  }
  yield endRecords(centralDirectory.length, offset, centralSize, zip64);
}
