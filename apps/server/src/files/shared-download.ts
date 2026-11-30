import { NotFound, ShareRefused } from '../conversations/errors.ts';
import {
  MAX_DOWNLOAD_BYTES,
  type ExecBytesResult,
  type ExecExit,
  type SandboxHandle,
} from '../tools/sandbox/contract.ts';
import { downloadArgv, DOWNLOAD_MISSING, DOWNLOAD_TOO_BIG } from './shared-guest.ts';
import type { SnapshotEntry } from './shared-snapshot.ts';
import { limitFileStream } from './zip/index.ts';

export type ZipConverter = (
  tar: ReadableStream<Uint8Array>,
  options: { maxBytes: number; maxEntries: number; signal: AbortSignal },
) => ReadableStream<Uint8Array>;

const MAX_DOWNLOAD_ENTRIES = 50_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const TOO_BIG = 'This item is too big to download for now.';
const MISSING = 'This item is no longer in Shared.';

export type SharedDownload = { body: ReadableStream<Uint8Array>; filename: string };

export class SharedDownloadFailed extends Error {}

type LogFailure = (exit: ExecExit, stderr: string) => void;

async function checkExit(result: ExecBytesResult, logFailure?: LogFailure): Promise<void> {
  const exit = await result.exited;
  if (exit.code === 0 && !exit.signal) return;
  if (exit.code === DOWNLOAD_TOO_BIG) throw new ShareRefused(TOO_BIG);
  if (exit.code === DOWNLOAD_MISSING) throw new NotFound(MISSING);
  if (logFailure && exit.signal !== 'aborted') {
    const stderr = await result.stderr.catch(() => '');
    logFailure(exit, stderr.trim().slice(-2000));
  }
  throw new SharedDownloadFailed(
    exit.code === 127
      ? "Alex's computer couldn't start the download."
      : 'The download stopped before finishing.',
  );
}

export async function startDownload(
  handle: SandboxHandle,
  entry: SnapshotEntry,
  zip: ZipConverter,
  requestSignal: AbortSignal,
  logFailure?: LogFailure,
): Promise<SharedDownload> {
  if (entry.size > MAX_DOWNLOAD_BYTES) throw new ShareRefused(TOO_BIG);
  const abort = new AbortController();
  const signal = AbortSignal.any([requestSignal, abort.signal]);
  const result = handle.execBytes({
    argv: downloadArgv(entry.rawName, entry.kind, MAX_DOWNLOAD_BYTES, MAX_DOWNLOAD_ENTRIES),
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    signal,
  });
  // Drain/observe both promises even on cancellation or an early converter error.
  void result.exited.catch(() => undefined);
  void result.stderr.catch(() => undefined);
  const source = result.stdout.getReader();
  try {
    // The guest checks for links and limits before writing. Wait for that check before sending HTTP
    // headers, including for empty regular files. Keep at most the first chunk here.
    let next: Awaited<ReturnType<typeof source.read>> | undefined = await source.read();
    if (next.done) await checkExit(result, logFailure);
    const checked = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const chunk = next ?? (await source.read());
            next = undefined;
            if (chunk.done) {
              await checkExit(result, logFailure);
              source.releaseLock();
              controller.close();
            } else {
              controller.enqueue(chunk.value);
            }
          } catch (error) {
            abort.abort(error);
            await source.cancel(error).catch(() => undefined);
            source.releaseLock();
            controller.error(error);
          }
        },
        async cancel(reason: unknown) {
          abort.abort(reason);
          await source.cancel(reason).catch(() => undefined);
          source.releaseLock();
        },
      },
      { highWaterMark: 0 },
    );
    const output =
      entry.kind === 'folder'
        ? zip(checked, { maxBytes: MAX_DOWNLOAD_BYTES, maxEntries: MAX_DOWNLOAD_ENTRIES, signal })
        : limitFileStream(checked, { maxBytes: MAX_DOWNLOAD_BYTES, signal });
    return {
      body: output,
      filename: entry.kind === 'folder' ? `${entry.name}.zip` : entry.name,
    };
  } catch (error) {
    abort.abort(error);
    await source.cancel(error).catch(() => undefined);
    source.releaseLock();
    throw error;
  }
}
