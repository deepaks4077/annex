/**
 * Shared helpers for the S0 runtime probes (S0).
 *
 * Everything lives in a scratch folder (`$TMPDIR/alexagent-s0/`) plus the short
 * runtime folder `~/Library/Caches/AlexAgent/rt/` (the real default `runtimeDir`,
 * used here to check socket-path length). Both are removed by `cleanup.ts`.
 *
 * The runtimes are spawned with an explicit, minimal environment: nothing from the
 * host environment reaches them or any guest (invariant 8).
 */
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export const SCRATCH = process.env.S0_SCRATCH ?? join(tmpdir(), 'alexagent-s0');
export const RT_ROOT = process.env.S0_RT_ROOT ?? join(homedir(), 'Library/Caches/AlexAgent/rt');
/** The runtime's own temp folder. Pointing TMPDIR here keeps its leftovers contained. */
export const RT_TMP = join(SCRATCH, 'tmp');
export const WORK = join(SCRATCH, 'work');

export interface Pin {
  runtime: 'smolvm' | 'microsandbox';
  version: string;
  url: string;
  sha256: string;
  /** Folder under SCRATCH/dl the archive is unpacked into. */
  dir: string;
  /** The CLI, relative to that folder. */
  cli: string;
}

export const PINS: Pin[] = [
  {
    runtime: 'smolvm',
    version: '1.34.1',
    url: 'https://github.com/smol-machines/smolvm/releases/download/v1.34.1/smolvm-1.34.1-darwin-arm64.tar.gz',
    sha256: '8ebda502e332c739fdfc13b059be982cca66da9253c5229b4586af02c92781d9',
    dir: 'smolvm',
    cli: 'smolvm-1.34.1-darwin-arm64/smolvm',
  },
  {
    runtime: 'microsandbox',
    version: '0.7.14',
    url: 'https://github.com/superradcompany/microsandbox/releases/download/v0.7.14/microsandbox-darwin-aarch64.tar.gz',
    sha256: '9cc2bd2874cc1aa98cb139429a9482830b1e64b48255aa9f40a25b8979a23a9f',
    dir: 'msb',
    cli: 'msb',
  },
];

export const cliPath = (p: Pin) => join(SCRATCH, 'dl', p.dir, p.cli);

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

/** Runs a command with exactly `env` (nothing inherited). Never throws on a non-zero exit. */
export async function run(
  argv: string[],
  env: Record<string, string>,
  opts: { timeoutMs?: number | undefined } = {},
): Promise<RunResult> {
  const t0 = performance.now();
  const proc = Bun.spawn(argv, { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => proc.kill('SIGKILL'), opts.timeoutMs ?? 120_000);
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code, stdout, stderr, ms: Math.round(performance.now() - t0) };
}

/** Like `run`, but throws with the output when the command fails. */
export async function must(
  argv: string[],
  env: Record<string, string>,
  opts: { timeoutMs?: number | undefined } = {},
): Promise<RunResult> {
  const r = await run(argv, env, opts);
  if (r.code !== 0) {
    throw new Error(`failed (${String(r.code)}): ${argv.join(' ')}\n${r.stdout}\n${r.stderr}`);
  }
  return r;
}

/** Host processes: pid, rss in MB, command. */
export async function hostProcesses(): Promise<{ pid: number; rssMb: number; command: string }[]> {
  const r = await run(['/bin/ps', '-axo', 'pid=,rss=,command='], { PATH: '/usr/bin:/bin' });
  return r.stdout
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({
      pid: Number(m[1]),
      rssMb: Math.round(Number(m[2]) / 1024),
      command: m[3] ?? '',
    }));
}

/** Total RSS of host processes whose command line contains `needle`. */
export async function rssMb(needle: string): Promise<number> {
  const ps = await hostProcesses();
  return ps.filter((p) => p.command.includes(needle)).reduce((s, p) => s + p.rssMb, 0);
}

export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? NaN;
};

export const sleep = (ms: number) => Bun.sleep(ms);

/** Every file and socket under `root`, as paths relative to it. */
export async function listTree(root: string): Promise<string[]> {
  const r = await run(['/usr/bin/find', root, '-mindepth', '1'], { PATH: '/usr/bin:/bin' });
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((p) => p.slice(root.length + 1));
}

/** Sockets under `root` with their byte length (macOS limit: 103 bytes + NUL). */
export async function socketPaths(root: string): Promise<{ path: string; bytes: number }[]> {
  const r = await run(['/usr/bin/find', root, '-type', 's'], { PATH: '/usr/bin:/bin' });
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((p) => ({ path: p, bytes: Buffer.byteLength(p) }));
}

export function log(...parts: unknown[]) {
  console.error(`[s0 ${new Date().toISOString().slice(11, 19)}]`, ...parts);
}
