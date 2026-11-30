export interface DownloadStreamOptions {
  maxBytes: number;
  signal?: AbortSignal;
}

export class DownloadLimitError extends Error {
  readonly limit: 'bytes' | 'entries';

  constructor(limit: 'bytes' | 'entries') {
    super(
      limit === 'bytes'
        ? 'This item is too big to download'
        : 'This folder has too many entries to download',
    );
    this.name = 'DownloadLimitError';
    this.limit = limit;
  }
}

export type ReadChunk = () => Promise<Uint8Array | undefined>;

export function checkLimit(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a nonnegative safe integer`);
  }
}

/** Own the source reader and propagate cancellation in either direction. */
export function downloadStream(
  source: ReadableStream<Uint8Array>,
  { maxBytes, signal }: DownloadStreamOptions,
  convert: (read: ReadChunk, signal: AbortSignal) => AsyncGenerator<Uint8Array, void>,
): ReadableStream<Uint8Array> {
  checkLimit(maxBytes, 'maxBytes');
  const reader = source.getReader();
  const stopSignal = new AbortController();
  let remaining = maxBytes;
  let finished = false;
  let onAbort: () => void;

  const chunks = convert(async () => {
    stopSignal.signal.throwIfAborted();
    const { done, value } = await reader.read();
    stopSignal.signal.throwIfAborted();
    if (done) return;
    remaining -= value.byteLength;
    if (remaining < 0) throw new DownloadLimitError('bytes');
    return value;
  }, stopSignal.signal);

  const release = () => {
    finished = true;
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  };

  const stop = async (reason: unknown) => {
    if (finished) return;
    stopSignal.abort(reason);
    // Cancel before returning the iterator so an outstanding source read can settle.
    const cancelled = reader.cancel(reason);
    release();
    await Promise.allSettled([cancelled, chunks.return()]);
  };

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        onAbort = () => {
          controller.error(signal?.reason);
          void stop(signal?.reason);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      },
      async pull(controller) {
        try {
          const next = await chunks.next();
          if (finished) return;
          if (next.done) {
            release();
            controller.close();
          } else {
            controller.enqueue(next.value);
          }
        } catch (error) {
          if (finished) return;
          controller.error(error);
          void stop(error);
        }
      },
      cancel: stop,
    },
    { highWaterMark: 0 },
  );
}
