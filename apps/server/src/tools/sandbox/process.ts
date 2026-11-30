/**
 * Child processes for the sandbox runtime. invariant 9: only
 * `tools/sandbox/` spawns processes. Uses `node:child_process`, not `Bun.spawn`, so
 * the code stays portable (invariant 10).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { Writable } from 'node:stream';

export interface ProcessResult {
  code: number | null;
  stdout: Uint8Array;
  stderr: string;
}

export interface StreamingProcess {
  readonly child: ChildProcess;
  /** stdout/stderr chunks in arrival order, ending when both streams close. */
  readonly output: AsyncIterable<{ stream: 'stdout' | 'stderr'; data: Uint8Array }>;
  /** Exit code, or null if killed by a signal. */
  readonly exited: Promise<number | null>;
  /** SIGTERM, then SIGKILL after `graceMs`. */
  kill(graceMs?: number): void;
}

export function spawnStreaming(
  argv: string[],
  env: Record<string, string>,
  stdin?: Uint8Array | ReadableStream<Uint8Array>,
): StreamingProcess {
  const [cmd, ...args] = argv;
  if (cmd === undefined) throw new Error('empty argv');
  const child = spawn(cmd, args, { env, stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  const queue: { stream: 'stdout' | 'stderr'; data: Uint8Array }[] = [];
  let wake: (() => void) | undefined;
  let open = 2;
  let reading = true;
  const push = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
    if (!reading) return;
    queue.push({ stream, data: new Uint8Array(chunk) });
    wake?.();
  };
  const close = () => {
    open--;
    wake?.();
  };
  child.stdout?.on('data', push('stdout')).on('close', close);
  child.stderr?.on('data', push('stderr')).on('close', close);
  if (stdin && child.stdin) {
    const input = child.stdin;
    input.on('error', () => undefined);
    if (stdin instanceof Uint8Array) input.end(Buffer.from(stdin));
    else {
      const abort = new AbortController();
      input.once('close', () => abort.abort());
      const sink = Writable.toWeb(input) as WritableStream<Uint8Array>;
      void stdin.pipeTo(sink, { signal: abort.signal }).catch(() => input.destroy());
    }
  }
  const exited = new Promise<number | null>((resolve) => {
    child.on('error', () => {
      open = 0;
      wake?.();
      resolve(null);
    });
    child.on('close', (code) => {
      resolve(code);
    });
  });
  const output = (async function* () {
    try {
      for (;;) {
        const next = queue.shift();
        if (next) {
          yield next;
          continue;
        }
        if (open <= 0) return;
        await new Promise<void>((r) => (wake = r));
        wake = undefined;
      }
    } finally {
      reading = false;
      queue.length = 0;
    }
  })();
  return {
    child,
    output,
    exited,
    kill(graceMs = 1000) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, graceMs).unref();
    },
  };
}

/** Runs to completion and collects the output. Never throws on a non-zero exit. */
export async function runProcess(
  argv: string[],
  env: Record<string, string>,
  opts: { timeoutMs?: number; stdin?: Uint8Array } = {},
): Promise<ProcessResult> {
  const p = spawnStreaming(argv, env, opts.stdin);
  const timer = setTimeout(() => {
    p.kill(500);
  }, opts.timeoutMs ?? 120_000);
  const out: Uint8Array[] = [];
  let err = '';
  const dec = new TextDecoder();
  for await (const c of p.output) {
    if (c.stream === 'stdout') out.push(c.data);
    else err += dec.decode(c.data, { stream: true });
  }
  const code = await p.exited;
  clearTimeout(timer);
  return { code, stdout: Buffer.concat(out), stderr: err };
}
