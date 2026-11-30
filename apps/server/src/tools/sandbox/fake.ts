/**
 * An in-memory SandboxManager, for tests and for running the app without smolvm
 * (`ALEXAGENT_SANDBOX=fake`, or when the real runtime isn't found).
 *
 * It follows the contract in `src/tools/sandbox/contract.ts` and passes the shared
 * suite in `test/contracts/sandbox-manager.contract.ts`. It never spawns a process:
 * `exec` understands a few fixed commands (`echo`, `sleep`, `cat`, `head -c`, `ls`, `true`,
 * `false`), and tests can add more with `commands`. `bash -c "<command>"` runs one of
 * them, split into words (quotes group words); there are no pipes or other shell features. Files under a mount go to the
 * mount's host folder; every other path lives in memory. Stopping drops /tmp
 * (live state in the guest) and keeps disk files.
 */
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { TOOL_OUTPUT_CONFIG, TOOL_OUTPUT_TEMP_AGE_MS } from './config.ts';
import {
  DEFAULT_SANDBOX_CONFIG,
  MAX_DOWNLOAD_BYTES,
  SandboxError,
  type AgentActivity,
  type AgentId,
  type CreateSandboxManager,
  type ExecEvent,
  type ExecBytesRequest,
  type ExecBytesResult,
  type ExecExit,
  type ExecRequest,
  type MountSpec,
  type NetworkPolicy,
  type PauseReason,
  type ReconcileReport,
  type SandboxHandle,
  type SandboxManager,
  type SandboxManagerDeps,
  type SandboxNeeds,
  type SandboxNotice,
  type SandboxState,
  type SandboxStatus,
} from './contract.ts';
import {
  missingGuestProgram,
  noteSharedWrite,
  preserveSharedNameBytes,
  removeDiskTree,
  runSharedBytes,
  runSharedText,
  type FakeSharedState,
} from './fake-shared.ts';
import { FullOutput, fullOutputPath, type FullOutputResult } from './full-output.ts';
import { AGENT_HOME, MIN_GUEST_FREE_BYTES } from './guest-guards.ts';
import { clearedNotice, resetNotice, unresponsiveNotice } from './notices.ts';

export interface FakeCommandContext {
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  list(path: string): Promise<string[]>;
  /** What is at a path: a file (with its size), a folder, a link, or nothing. */
  info(path: string): Promise<{ kind: 'file' | 'dir' | 'symlink'; size: number } | undefined>;
  /** Makes a folder (and its parents). */
  mkdir(path: string): Promise<void>;
  /** Removes a file or a folder with everything in it; nothing there is fine. */
  remove(path: string): Promise<void>;
  /** The command's folder; relative paths start here. */
  cwd: string;
  signal: AbortSignal;
}
export type FakeCommand = (
  args: string[],
  ctx: FakeCommandContext,
) => AsyncIterable<ExecEvent> | Promise<ExecEvent[]>;

export interface FakeSandboxOptions extends Partial<SandboxManagerDeps> {
  config?: SandboxManagerDeps['config'];
  /** Extra or replacement commands, keyed by `argv[0]`. */
  commands?: Record<string, FakeCommand>;
  /** Restore the disks and records from a previous fake instance. */
  savedState?: FakeSandboxSnapshot[];
  /** Free space in each empty guest disk. Defaults to 8 GiB. */
  guestFreeBytes?: number;
  now?: () => number;
  toolOutputForTest?: {
    error?: 'disk_low' | 'failed';
    uuid?: () => string;
    delayMs?: number;
    timeoutMs?: number;
    onSaveStart?: () => void;
  };
}

export interface FakeSandboxManager extends SandboxManager {
  /** Lifecycle operations performed, for assertions. */
  readonly calls: { create: number; resume: number; pause: number; stop: number; destroy: number };
  /** Test hook: the next resume of this agent falls back to a cold start (SR7). */
  simulateColdStart(agentId: AgentId): Promise<void>;
  /** Test hook: the health check failed twice, so Reset is offered. */
  simulateUnresponsive(agentId: AgentId): void;
  /** Copies the records and disks, excluding live commands and timers. Call after close. */
  saveState(): FakeSandboxSnapshot[];
}

type KillReason = NonNullable<ExecExit['signal']>;

interface FakeSandboxSnapshot {
  agentId: AgentId;
  state: SandboxState;
  activity: AgentActivity;
  lastActiveAt: number;
  lastUsedAt: number | null;
  pausedAt: number | null;
  mounts: MountSpec[];
  network: NetworkPolicy;
  pendingRestart: { mounts: boolean; network: boolean };
  files: Map<string, Uint8Array>;
  toolOutputMtimes?: Map<string, number>;
  /** Folders made with `mkdir` outside the mounts. */
  dirs: Set<string>;
  shared?: FakeSharedState;
  notice: SandboxNotice | undefined;
  noticeUndelivered: boolean;
  unresponsive: boolean;
}

interface FakeSandbox extends FakeSandboxSnapshot {
  shared: FakeSharedState;
  toolOutputMtimes: Map<string, number>;
  running: Map<number, (reason: KillReason) => void>;
  drained: (() => void)[];
  timer: ReturnType<typeof setTimeout> | undefined;
  generation: number;
  coldStartNext: boolean;
}

const dec = new TextDecoder();
const GIB = 1024 ** 3;
const SHARED = `${AGENT_HOME}/shared`;
const TIMER_RETRY_MS = 100;
const outputDir = TOOL_OUTPUT_CONFIG.dir;
const inOutputDir = (path: string) => path === outputDir || path.startsWith(`${outputDir}/`);
const protectOutput = (path: string) => {
  if (inOutputDir(path)) throw new SandboxError('runtime', `Read-only: ${path}`);
};

const DEFAULT_FORBIDDEN = [
  join(homedir(), '.ssh'),
  join(homedir(), 'Library', 'Keychains'),
  join(homedir(), '.aws'),
  join(homedir(), '.config', 'gcloud'),
];

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      done();
    });
  });

const absolute = (cwd: string, p: string) =>
  p.startsWith('/')
    ? preserveSharedNameBytes(p, normalize(p))
    : preserveSharedNameBytes(`${cwd}/${p}`, normalize(join(cwd, p)));

const BUILTINS: Record<string, FakeCommand> = {
  /** `test -e|-f|-d PATH`. */
  test: async (args, ctx) => {
    const [flag, path] = args;
    const info = path === undefined ? undefined : await ctx.info(path);
    const yes =
      flag === '-e'
        ? info !== undefined
        : flag === '-f'
          ? info?.kind === 'file'
          : info?.kind === 'dir';
    return yes ? [] : [{ type: 'exit', code: 1 }];
  },
  /** `stat -c FORMAT [--] PATH`, with GNU's `%F` (type), `%s` (size) and `%Y` (modified time). */
  stat: async (args, ctx) => {
    const format = args[0] === '-c' ? (args[1] ?? '') : '%F|%s|%Y';
    const path = args.filter((a) => a !== '--').at(-1) ?? '';
    const info = await ctx.info(path);
    if (!info)
      return [
        { type: 'stderr', data: `stat: cannot statx '${path}': No such file or directory\n` },
        { type: 'exit', code: 1 },
      ];
    const type =
      info.kind === 'file' ? 'regular file' : info.kind === 'dir' ? 'directory' : 'symbolic link';
    const out = format.replace(/%([FsY])/g, (_m, f: string) =>
      f === 'F' ? type : f === 's' ? String(info.size) : '0',
    );
    return [{ type: 'stdout', data: `${out}\n` }];
  },
  /** `realpath [-e] [--] PATH`: the fake has no links among the sandbox's own files. */
  realpath: async (args, ctx) => {
    const path = args.filter((a) => !a.startsWith('-')).at(-1) ?? '';
    if (!(await ctx.info(path)))
      return [
        { type: 'stderr', data: `realpath: ${path}: No such file or directory\n` },
        { type: 'exit', code: 1 },
      ];
    return [{ type: 'stdout', data: `${absolute(ctx.cwd, path)}\n` }];
  },
  mkdir: async (args, ctx) => {
    for (const p of args.filter((a) => !a.startsWith('-'))) await ctx.mkdir(p);
    return [];
  },
  /** `rm [-r] [-f] [--] PATH…`. */
  rm: async (args, ctx) => {
    for (const p of args.filter((a) => !a.startsWith('-'))) await ctx.remove(p);
    return [];
  },
  /** `printf FORMAT [ARGS]`: `%s` and `\n` only. */
  printf: (args) => {
    const [format = '', ...rest] = args;
    let i = 0;
    const out = format.replace(/%s/g, () => rest[i++] ?? '').replace(/\\n/g, '\n');
    return Promise.resolve([{ type: 'stdout', data: out }]);
  },
  /** `head -c N [--] PATH`: the first N bytes (a PDF's `%PDF-` check). */
  head: async (args, ctx) => {
    const n = args[0] === '-c' ? Number(args[1]) : NaN;
    const path = args.filter((a) => a !== '--').at(-1) ?? '';
    if (!Number.isInteger(n) || n < 0)
      return [
        { type: 'stderr', data: 'head: the fake only supports head -c N PATH\n' },
        { type: 'exit', code: 2 },
      ];
    const info = await ctx.info(path);
    if (info?.kind !== 'file')
      return [
        { type: 'stderr', data: `head: cannot open '${path}' for reading\n` },
        { type: 'exit', code: 1 },
      ];
    return [{ type: 'stdout', data: dec.decode((await ctx.readFile(path)).subarray(0, n)) }];
  },
  echo: (args) => Promise.resolve([{ type: 'stdout', data: `${args.join(' ')}\n` }]),
  true: () => Promise.resolve([]),
  false: () => Promise.resolve([{ type: 'exit', code: 1 }]),
  sleep: async (args, ctx) => {
    await sleep(Number(args[0] ?? 0) * 1000, ctx.signal);
    return [];
  },
  cat: async (args, ctx) => {
    const out: ExecEvent[] = [];
    for (const p of args) out.push({ type: 'stdout', data: dec.decode(await ctx.readFile(p)) });
    return out;
  },
  ls: async (args, ctx) => {
    const names = await ctx.list(args[0] ?? ctx.cwd);
    return names.length ? [{ type: 'stdout', data: `${names.join('\n')}\n` }] : [];
  },
};

/** Splits a command line into words; single or double quotes group words. */
const splitWords = (line: string): string[] =>
  [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');

/**
 * Test helper: `bash -c "<command>"` (or `sh -c`) runs one fake command, optionally with its output
 * sent to a file (`... > file`). Not a real shell: no pipes, `&&` or variables.
 */
const fakeBash = (commands: Record<string, FakeCommand>, shell = 'bash'): FakeCommand =>
  async function* (args, ctx) {
    const line = args[0] === '-c' ? args[1] : undefined;
    if (line === undefined) {
      yield { type: 'stderr', data: `${shell}: the fake only supports ${shell} -c "<command>"\n` };
      yield { type: 'exit', code: 2 };
      return;
    }
    let words = splitWords(line);
    let into: string | undefined;
    const at = words.indexOf('>');
    if (at !== -1) {
      into = words[at + 1];
      words = words.slice(0, at);
    }
    const [name, ...rest] = words;
    const cmd = name === undefined ? undefined : commands[name];
    if (!cmd) {
      yield { type: 'stderr', data: `${shell}: ${name ?? ''}: command not found\n` };
      yield { type: 'exit', code: 127 };
      return;
    }
    const out = cmd(rest, ctx);
    const events: AsyncIterable<ExecEvent> | Iterable<ExecEvent> =
      Symbol.asyncIterator in out ? out : await out;
    let written = '';
    for await (const ev of events) {
      if (into !== undefined && ev.type === 'stdout') written += ev.data;
      else yield ev;
      if (ev.type === 'exit') return;
    }
    if (into !== undefined) await ctx.writeFile(into, new TextEncoder().encode(written));
  };

const sortedJson = (mounts: MountSpec[]) =>
  JSON.stringify([...mounts].sort((x, y) => x.guestPath.localeCompare(y.guestPath)));
const sameNetwork = (a: NetworkPolicy, b: NetworkPolicy) =>
  JSON.stringify([...a.allow].sort()) === JSON.stringify([...b.allow].sort());

const isMissing = (err: unknown) =>
  typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';

export function createFakeSandboxManager(options: FakeSandboxOptions = {}): FakeSandboxManager {
  const config = options.config ?? DEFAULT_SANDBOX_CONFIG;
  const now = options.now ?? Date.now;
  const guestFreeBytes = options.guestFreeBytes ?? 8 * GIB;
  const commands: Record<string, FakeCommand> = { ...BUILTINS, ...options.commands };
  if (!('bash' in commands)) commands.bash = fakeBash(commands);
  if (!('/bin/bash' in commands)) commands['/bin/bash'] = commands.bash;
  if (!('/usr/bin/bash' in commands)) commands['/usr/bin/bash'] = commands.bash;
  if (!('sh' in commands)) commands.sh = fakeBash(commands, 'sh');
  const forbidden = [
    ...(options.forbiddenMounts ?? DEFAULT_FORBIDDEN),
    ...(options.dataDir ? [options.dataDir] : []),
    ...(options.runtimeDir ? [options.runtimeDir] : []),
  ].map((p) => resolve(p));
  const boxes = new Map<AgentId, FakeSandbox>();
  const pendingUse = new Map<AgentId, number>();
  const listeners = new Set<(s: SandboxStatus) => void>();
  const calls = { create: 0, resume: 0, pause: 0, stop: 0, destroy: 0 };
  let nextExecId = 0;
  let closed = false;

  const loadBox = (saved: FakeSandboxSnapshot): FakeSandbox => ({
    ...saved,
    shared: saved.shared ?? { entries: new Map(), nextInode: 1 },
    dirs: new Set([...saved.dirs, outputDir]),
    toolOutputMtimes: saved.toolOutputMtimes ?? new Map<string, number>(),
    running: new Map(),
    drained: [],
    timer: undefined,
    generation: 0,
    coldStartNext: false,
  });
  for (const saved of structuredClone(options.savedState ?? []))
    boxes.set(saved.agentId, loadBox(saved));

  const diskBytesOf = (box: FakeSandbox) => {
    let diskBytes = 0;
    for (const v of box.files.values()) diskBytes += v.byteLength;
    return diskBytes;
  };
  const guestHeadroom = (box: FakeSandbox) => Math.max(0, guestFreeBytes - diskBytesOf(box));

  const clearsAt = (box: FakeSandbox) =>
    box.state === 'deleted' || box.lastUsedAt === null
      ? null
      : box.lastUsedAt + config.unusedClearAfterMs;

  const statusOf = (box: FakeSandbox): SandboxStatus => ({
    agentId: box.agentId,
    state: box.state,
    lastActiveAt: box.lastActiveAt,
    lastUsedAt: box.lastUsedAt,
    clearsAt: clearsAt(box),
    activity: box.activity,
    diskBytes: diskBytesOf(box),
    pendingRestart: { ...box.pendingRestart },
    ...(box.notice ? { notice: box.notice } : {}),
    ...(box.unresponsive ? { unresponsive: true } : {}),
  });

  const emit = (box: FakeSandbox) => {
    const s = statusOf(box);
    for (const l of listeners) {
      try {
        l(s);
      } catch {
        // A listener's failure isn't ours.
      }
    }
  };

  const setState = (box: FakeSandbox, state: SandboxState) => {
    if (state === 'paused') box.pausedAt = now();
    else if (box.state === 'paused') box.pausedAt = null;
    box.state = state;
    emit(box);
  };

  const checkMounts = (mounts: MountSpec[]) => {
    for (const m of mounts) {
      const host = resolve(m.hostPath);
      if (forbidden.some((f) => host === f || host.startsWith(`${f}/`) || f.startsWith(`${host}/`)))
        throw new SandboxError('mount_forbidden', `Can't attach ${m.hostPath}`);
      if (!m.guestPath.startsWith('/work/'))
        throw new SandboxError('mount_forbidden', `Mounts must be under /work/: ${m.guestPath}`);
    }
  };

  /** Maps a guest path to a host file under a mount, or to an in-memory key. */
  const locate = (box: FakeSandbox, path: string, cwd = AGENT_HOME) => {
    const guest = absolute(cwd, path);
    for (const m of box.mounts) {
      const rel = relative(m.guestPath, guest);
      if (rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'))) {
        return { mount: m, host: join(m.hostPath, rel) };
      }
    }
    return { mount: undefined, key: guest };
  };

  const fileOps = (box: FakeSandbox, cwd = AGENT_HOME) => ({
    readFile: async (path: string): Promise<Uint8Array> => {
      const loc = locate(box, path, cwd);
      if (loc.mount) {
        try {
          return new Uint8Array(await readFile(loc.host));
        } catch (err) {
          if (isMissing(err)) throw new SandboxError('no_such_file', `No such file: ${path}`);
          throw err;
        }
      }
      const data = box.files.get(loc.key);
      if (!data) throw new SandboxError('no_such_file', `No such file: ${path}`);
      return inOutputDir(loc.key) ? new Uint8Array(data) : data;
    },
    writeFile: async (path: string, data: Uint8Array): Promise<void> => {
      const loc = locate(box, path, cwd);
      if (loc.mount) {
        if (loc.mount.readOnly) throw new SandboxError('runtime', `Read-only: ${path}`);
        await mkdir(dirname(loc.host), { recursive: true });
        await writeFile(loc.host, data);
        return;
      }
      protectOutput(loc.key);
      box.files.set(loc.key, data);
      noteSharedWrite(box, loc.key, 'file', now);
    },
    list: async (path: string): Promise<string[]> => {
      const loc = locate(box, path, cwd);
      if (loc.mount) return (await readdir(loc.host)).sort();
      const prefix = loc.key.endsWith('/') ? loc.key : `${loc.key}/`;
      const fromDisk = [...box.files.keys(), ...box.dirs]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length).split('/')[0] ?? '');
      const fromMounts = box.mounts
        .filter((m) => dirname(m.guestPath) === loc.key)
        .map((m) => m.guestPath.slice(prefix.length));
      return [...new Set([...fromDisk, ...fromMounts])].filter(Boolean).sort();
    },
    info: async (
      path: string,
    ): Promise<{ kind: 'file' | 'dir' | 'symlink'; size: number } | undefined> => {
      const loc = locate(box, path, cwd);
      if (loc.mount) {
        try {
          const st = await lstat(loc.host);
          if (st.isSymbolicLink()) return { kind: 'symlink', size: 0 };
          return { kind: st.isDirectory() ? 'dir' : 'file', size: st.size };
        } catch (err) {
          if (isMissing(err)) return undefined;
          throw err;
        }
      }
      const data = box.files.get(loc.key);
      if (data) return { kind: 'file', size: data.byteLength };
      const prefix = loc.key.endsWith('/') ? loc.key : `${loc.key}/`;
      const isDir =
        ['/', '/work', '/tmp', '/root'].includes(loc.key) ||
        box.dirs.has(loc.key) ||
        [...box.files.keys()].some((k) => k.startsWith(prefix)) ||
        box.mounts.some((m) => `${m.guestPath}/`.startsWith(prefix));
      return isDir ? { kind: 'dir', size: 0 } : undefined;
    },
    mkdir: async (path: string): Promise<void> => {
      const loc = locate(box, path, cwd);
      if (loc.mount) await mkdir(loc.host, { recursive: true });
      else if (!box.dirs.has(loc.key)) {
        protectOutput(loc.key);
        box.dirs.add(loc.key);
        noteSharedWrite(box, loc.key, 'dir', now);
      }
    },
    remove: async (path: string): Promise<void> => {
      const loc = locate(box, path, cwd);
      if (loc.mount) {
        await rm(loc.host, { recursive: true, force: true });
        return;
      }
      protectOutput(loc.key);
      if (`${outputDir}/`.startsWith(`${loc.key.replace(/\/$/, '')}/`))
        throw new SandboxError('runtime', `Read-only: ${path}`);
      removeDiskTree(box, loc.key);
    },
    cwd,
  });

  const clearTimer = (box: FakeSandbox) => {
    if (box.timer) clearTimeout(box.timer);
    box.timer = undefined;
  };

  const idleAt = (box: FakeSandbox) => {
    if (box.state !== 'running' || box.activity === 'active') return Infinity;
    return (
      box.lastActiveAt +
      (box.activity === 'awaiting-user' ? config.awaitingUserKeepAliveMs : config.idlePauseAfterMs)
    );
  };

  const stopAt = (box: FakeSandbox) =>
    box.pausedAt === null ? Infinity : box.pausedAt + config.pausedToStoppedAfterMs;

  const schedule = (box: FakeSandbox) => {
    clearTimer(box);
    if (closed) return;
    const deadline = Math.min(clearsAt(box) ?? Infinity, idleAt(box), stopAt(box));
    if (!Number.isFinite(deadline)) return;
    const delay = deadline - now();
    box.timer = setTimeout(
      () => {
        box.timer = undefined;
        void serial(box.agentId, () => runTimers(box)).catch(() => undefined);
      },
      Math.min(
        2 ** 31 - 1,
        delay <= 0 && box.running.size > 0 ? TIMER_RETRY_MS : Math.max(0, delay),
      ),
    );
    box.timer.unref();
  };

  const waitForDrain = (box: FakeSandbox) =>
    box.running.size === 0 ? Promise.resolve() : new Promise<void>((r) => box.drained.push(r));

  const killAll = (box: FakeSandbox, reason: KillReason) => {
    for (const kill of box.running.values()) kill(reason);
  };

  const trackExec = (box: FakeSandbox, req: ExecRequest | ExecBytesRequest) => {
    const id = nextExecId++;
    const local = new AbortController();
    let reason: KillReason | undefined;
    let onKill = (why: KillReason) => {
      reason ??= why;
      local.abort();
    };
    const kill = (why: KillReason) => {
      onKill(why);
    };
    box.running.set(id, kill);
    box.lastActiveAt = now();
    const timer = setTimeout(() => {
      kill('timeout');
    }, req.timeoutMs);
    const onAbort = () => {
      kill('aborted');
    };
    if (req.signal?.aborted) onAbort();
    req.signal?.addEventListener('abort', onAbort);
    return {
      signal: local.signal,
      reason: () => reason,
      kill,
      fixResult(cancelSave: () => void) {
        clearTimeout(timer);
        onKill = cancelSave;
      },
      done() {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        box.running.delete(id);
        box.lastActiveAt = now();
        if (box.running.size === 0) for (const r of box.drained.splice(0)) r();
        if (box.state === 'running') schedule(box);
      },
    };
  };

  const trimOutput = (box: FakeSandbox, latest: string, at: number) => {
    const entries = [...box.files].filter(([path]) => inOutputDir(path));
    let size = entries.reduce((total, [, data]) => total + data.byteLength, 0);
    const modified = (path: string) => box.toolOutputMtimes.get(path) ?? 0;
    for (const [path, data] of entries.sort(([a], [b]) => modified(a) - modified(b))) {
      if (size <= TOOL_OUTPUT_CONFIG.maxTotalBytes) break;
      if (path === latest) continue;
      if (path.startsWith(`${outputDir}/.call-`) && at - modified(path) < TOOL_OUTPUT_TEMP_AGE_MS)
        continue;
      box.files.delete(path);
      box.toolOutputMtimes.delete(path);
      size -= data.byteLength;
    }
  };

  const saveOutput = async (
    box: FakeSandbox,
    data: Uint8Array,
    cancel: AbortController,
  ): Promise<FullOutputResult> => {
    const hooks = options.toolOutputForTest;
    const timer = setTimeout(
      () => cancel.abort('timeout'),
      hooks?.timeoutMs ?? TOOL_OUTPUT_CONFIG.saveTimeoutMs,
    );
    try {
      hooks?.onSaveStart?.();
      if (hooks?.delayMs && !cancel.signal.aborted) await sleep(hooks.delayMs, cancel.signal);
      if (cancel.signal.aborted)
        return { fullOutputError: cancel.signal.reason === 'timeout' ? 'timeout' : 'cancelled' };
      if (hooks?.error) return { fullOutputError: hooks.error };
      if (guestHeadroom(box) - data.byteLength < MIN_GUEST_FREE_BYTES)
        return { fullOutputError: 'disk_low' };
      const path = fullOutputPath(hooks?.uuid?.());
      if (box.files.has(path)) return { fullOutputError: 'failed' };
      const at = now();
      box.files.set(path, new Uint8Array(data));
      box.toolOutputMtimes.set(path, at);
      trimOutput(box, path, at);
      return { fullOutputPath: path };
    } catch {
      return { fullOutputError: 'failed' };
    } finally {
      clearTimeout(timer);
    }
  };

  async function* run(box: FakeSandbox, req: ExecRequest): AsyncGenerator<ExecEvent> {
    const step = trackExec(box, req);
    const output = req.keepFullOutput && new FullOutput(req.keepFullOutput);
    let finished = false;
    try {
      const aborted = step.reason();
      if (aborted) {
        finished = true;
        yield { type: 'exit', code: null, signal: aborted };
        return;
      }
      const missing = missingGuestProgram(req.argv, 'text');
      const [name, ...args] = req.argv;
      const cmd = name === undefined ? undefined : commands[name];
      let exitCode = 0;
      try {
        const command = missing
          ? undefined
          : (runSharedText(
              req,
              box,
              (path) => locate(box, path, '/').host,
              () => guestHeadroom(box),
              step.signal,
            ) ?? cmd?.(args, { ...fileOps(box, req.cwd), signal: step.signal }));
        const out =
          command ??
          ([
            { type: 'stderr', data: missing ?? `${name ?? ''}: command not found\n` },
            { type: 'exit', code: 127 },
          ] satisfies ExecEvent[]);
        const events: AsyncIterable<ExecEvent> | Iterable<ExecEvent> =
          Symbol.asyncIterator in out ? out : await out;
        for await (const ev of events) {
          if (step.signal.aborted) break;
          if (ev.type === 'exit') {
            exitCode = ev.code ?? 1;
            break;
          }
          output?.append(ev.data);
          yield ev;
        }
      } catch (err) {
        if (!step.signal.aborted) {
          const data = `${err instanceof Error ? err.message : String(err)}\n`;
          output?.append(data);
          yield { type: 'stderr', data };
          exitCode = 1;
        }
      }
      finished = true;
      const reason = step.reason();
      const cancel = new AbortController();
      step.fixResult(() => cancel.abort('cancelled'));
      const saved =
        output?.exceeded && (!reason || reason === 'timeout') && !req.signal?.aborted
          ? await saveOutput(box, output.contents(reason === 'timeout'), cancel)
          : undefined;
      yield reason
        ? { type: 'exit', code: null, signal: reason, ...saved }
        : { type: 'exit', code: exitCode, ...saved };
    } finally {
      // The consumer stopped iterating early: kill the command as if aborted.
      if (!finished) step.kill('aborted');
      step.done();
    }
  }

  const runBytes = (box: FakeSandbox, req: ExecBytesRequest): ExecBytesResult => {
    // Get the reader before tracking the command, in case the caller's stream is locked.
    const input = req.stdin?.getReader();
    const step = trackExec(box, req);
    let output!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        output = controller;
      },
      cancel() {
        cancelled = true;
        step.kill('aborted');
      },
    });
    const cancelInput = () => {
      void input?.cancel().catch(() => undefined);
    };
    step.signal.addEventListener('abort', cancelInput, { once: true });

    const complete = async (): Promise<{ exit: ExecExit; stderr: string }> => {
      let code = 0;
      let stderr = '';
      let written = 0;
      const outputState = { failed: false };
      const limit = (size: number) => {
        if (written + size <= MAX_DOWNLOAD_BYTES) return;
        outputState.failed = true;
        throw new SandboxError('runtime', 'This item is too big to download for now (1 GB limit)');
      };
      const send = (bytes: Uint8Array) => {
        if (step.signal.aborted) return;
        limit(bytes.byteLength);
        written += bytes.byteLength;
        // Copy chunks so the reader cannot change the fake disk through stdout.
        for (let offset = 0; offset < bytes.length; offset += 64 * 1024)
          output.enqueue(new Uint8Array(bytes.subarray(offset, offset + 64 * 1024)));
      };
      try {
        if (!step.reason()) {
          const [name, ...args] = req.argv;
          const missing = missingGuestProgram(req.argv, 'bytes');
          const sharedExit = missing ? undefined : runSharedBytes(req.argv, box, send);
          if (missing) {
            code = 127;
            stderr = missing;
          } else if (sharedExit !== undefined) {
            code = sharedExit;
          } else if (name !== 'cat') {
            code = 127;
            stderr = `${name ?? ''}: the fake only supports cat for binary execs\n`;
          } else {
            const paths = args[0] === '--' ? args.slice(1) : args;
            const files = fileOps(box);
            for (const path of paths.length === 0 ? ['-'] : paths) {
              if (step.reason()) break;
              if (path === '-' && input) {
                while (!step.reason()) {
                  const chunk = await input.read();
                  if (chunk.done) break;
                  send(chunk.value);
                }
              } else if (path !== '-') {
                const info = await files.info(path);
                if (info?.kind === 'file') limit(info.size);
                send(await files.readFile(path));
              }
            }
          }
        }
      } catch (err) {
        if (!step.signal.aborted) {
          code = 1;
          stderr = `${err instanceof Error ? err.message : String(err)}\n`;
          if (outputState.failed) output.error(err);
        }
      } finally {
        step.signal.removeEventListener('abort', cancelInput);
        cancelInput();
        input?.releaseLock();
        if (!cancelled && !outputState.failed) output.close();
        step.done();
      }
      const reason = step.reason();
      return { exit: reason ? { code: null, signal: reason } : { code }, stderr };
    };
    const done = complete();
    return { stdout, exited: done.then((r) => r.exit), stderr: done.then((r) => r.stderr) };
  };

  const makeHandle = (box: FakeSandbox, generation: number): SandboxHandle => {
    const check = () => {
      if (box.generation !== generation || box.state === 'deleted')
        throw new SandboxError('not_found', 'This sandbox handle is no longer valid');
      if (box.state !== 'running') throw new SandboxError('busy', `Sandbox is ${box.state}`);
      return box;
    };
    const notice = box.noticeUndelivered ? box.notice : undefined;
    box.noticeUndelivered = false;
    return {
      agentId: box.agentId,
      ...(notice ? { notice } : {}),
      exec: async function* (req: ExecRequest) {
        yield* run(check(), req);
      },
      execBytes: (req) => runBytes(check(), req),
      readFile: async (p) => fileOps(check()).readFile(p),
      writeFile: async (p, d) => fileOps(check()).writeFile(p, d),
    };
  };

  const transitions = new Map<AgentId, Promise<unknown>>();
  /** Serializes lifecycle operations per agent, like the real manager must. */
  const serial = <T>(agentId: AgentId, op: () => Promise<T>): Promise<T> => {
    const prev = transitions.get(agentId) ?? Promise.resolve();
    const next = prev.then(op, op);
    transitions.set(
      agentId,
      next.catch(() => undefined),
    );
    return next;
  };

  const runningCount = () => [...boxes.values()].filter((b) => b.state === 'running').length;

  /** Frees a slot by pausing the longest-idle running sandbox with nothing running. */
  const makeRoom = async (except: AgentId) => {
    // The injected clock is for saved timestamps, not for a live capacity wait.
    const deadline = Date.now() + config.capacityWaitTimeoutMs;
    while (runningCount() >= config.maxRunning) {
      const victim = [...boxes.values()]
        .filter((b) => b.agentId !== except && b.state === 'running' && b.running.size === 0)
        .sort(
          (a, b) =>
            Number(a.activity === 'active') - Number(b.activity === 'active') ||
            a.lastActiveAt - b.lastActiveAt,
        )[0];
      if (victim) {
        await manager.pause(victim.agentId, 'capacity');
        continue;
      }
      if (Date.now() >= deadline)
        throw new SandboxError('capacity', `All ${String(config.maxRunning)} sandboxes are busy`);
      await Bun.sleep(Math.min(50, Math.max(1, deadline - Date.now())));
    }
  };

  const freshBox = (agentId: AgentId, needs: SandboxNeeds, previous?: FakeSandbox): FakeSandbox => {
    const usedAt = pendingUse.get(agentId);
    pendingUse.delete(agentId);
    return loadBox({
      agentId,
      state: 'none',
      activity: 'active',
      lastActiveAt: now(),
      lastUsedAt: usedAt === undefined ? null : Math.max(usedAt, now()),
      pausedAt: null,
      mounts: needs.mounts,
      network: needs.network,
      pendingRestart: { mounts: false, network: false },
      files: new Map(),
      dirs: new Set([AGENT_HOME, SHARED]),
      notice: previous?.notice,
      noticeUndelivered: previous?.noticeUndelivered ?? false,
      unresponsive: false,
    });
  };

  const doPause = async (box: FakeSandbox) => {
    clearTimer(box);
    setState(box, 'pausing');
    await waitForDrain(box);
    setState(box, 'paused');
    calls.pause++;
    schedule(box);
  };

  const doStop = async (box: FakeSandbox) => {
    clearTimer(box);
    setState(box, 'stopping');
    await waitForDrain(box);
    await fileOps(box).remove('/tmp');
    setState(box, 'stopped');
    calls.stop++;
    schedule(box);
  };

  const doDestroy = async (box: FakeSandbox, notice?: SandboxNotice) => {
    clearTimer(box);
    setState(box, 'deleting');
    killAll(box, 'killed');
    await waitForDrain(box);
    box.files.clear();
    box.toolOutputMtimes.clear();
    box.dirs.clear();
    box.shared.entries.clear();
    box.generation++;
    box.lastUsedAt = null;
    box.notice = notice;
    box.noticeUndelivered = notice !== undefined;
    box.unresponsive = false;
    if (!notice) boxes.delete(box.agentId);
    setState(box, 'deleted');
    calls.destroy++;
  };

  const runTimers = async (box: FakeSandbox) => {
    if (closed || boxes.get(box.agentId) !== box) return;
    const at = now();
    if (box.running.size === 0) {
      if ((clearsAt(box) ?? Infinity) <= at) {
        await doDestroy(box, clearedNotice());
        return;
      }
      if (stopAt(box) <= at) {
        await doStop(box);
        return;
      }
      if (idleAt(box) <= at) {
        await doPause(box);
        return;
      }
    }
    schedule(box);
  };

  const checkOpen = () => {
    if (closed) throw new SandboxError('runtime', 'The sandbox manager is shutting down');
  };

  const manager: FakeSandboxManager = {
    calls,

    ensureRunning: (agentId, needs) =>
      serial(agentId, async () => {
        checkOpen();
        checkMounts(needs.mounts);
        let box = boxes.get(agentId);
        if (box?.state === 'broken')
          throw new SandboxError('broken', `Sandbox for ${agentId} is broken`);
        if (box?.state !== 'running') await makeRoom(agentId);
        checkOpen();
        if (!box || box.state === 'deleted') {
          box = freshBox(agentId, needs, box);
          boxes.set(agentId, box);
          calls.create++;
          setState(box, 'running');
        } else if (box.state === 'stopped') {
          box.dirs.add(SHARED);
          box.mounts = needs.mounts; // a fresh start picks up the new lists
          box.network = needs.network;
          box.pendingRestart = { mounts: false, network: false };
          box.generation++;
          calls.create++;
          setState(box, 'running');
        } else if (box.state === 'paused') {
          box.generation++;
          calls.resume++;
          if (box.coldStartNext) {
            await fileOps(box).remove('/tmp');
            checkOpen();
            box.coldStartNext = false;
            box.dirs.add(SHARED);
            box.mounts = needs.mounts;
            box.network = needs.network;
            box.pendingRestart = { mounts: false, network: false };
            box.notice = {
              kind: 'cold-start',
              message:
                "Your sandbox couldn't be resumed where it left off, so it was started fresh. " +
                'Files in ~/shared are safe. Programs that were running have stopped.',
            };
            box.noticeUndelivered = true;
          }
          setState(box, 'running');
        }
        if (sortedJson(box.mounts) !== sortedJson(needs.mounts)) box.pendingRestart.mounts = true;
        if (!sameNetwork(box.network, needs.network)) box.pendingRestart.network = true;
        box.lastActiveAt = now();
        schedule(box);
        return makeHandle(box, box.generation);
      }),

    noteActivity(agentId, activity) {
      const box = boxes.get(agentId);
      if (closed || !box || box.state === 'deleted') return;
      box.activity = activity;
      box.lastActiveAt = now();
      schedule(box);
    },

    noteUse(agentId, at) {
      if (closed || !Number.isFinite(at)) return;
      const box = boxes.get(agentId);
      if (!box || box.state === 'deleted' || box.state === 'deleting') {
        pendingUse.set(agentId, Math.max(at, pendingUse.get(agentId) ?? at));
        return;
      }
      box.lastUsedAt = Math.max(at, box.lastUsedAt ?? at);
      schedule(box);
      emit(box);
    },

    diskHeadroom(agentId) {
      const box = boxes.get(agentId);
      if (box?.state !== 'running')
        return Promise.reject(new SandboxError('busy', 'The sandbox is not running'));
      const used = [...boxes.values()].reduce((total, box) => total + diskBytesOf(box), 0);
      return Promise.resolve(
        Math.max(0, Math.min(config.totalDiskLimitGb * GIB - used, guestHeadroom(box))),
      );
    },

    pause: (agentId, reason: PauseReason) =>
      serial(agentId, async () => {
        const box = boxes.get(agentId);
        if (box?.state !== 'running') return;
        if (box.running.size > 0 && (reason === 'idle' || reason === 'capacity')) {
          if (reason === 'idle') schedule(box); // try again later
          return;
        }
        await doPause(box);
      }),

    stop: (agentId) =>
      serial(agentId, async () => {
        const box = boxes.get(agentId);
        if (!box || box.state === 'stopped' || box.state === 'deleted') return;
        await doStop(box);
      }),

    destroy: (agentId) =>
      serial(agentId, async () => {
        const box = boxes.get(agentId);
        pendingUse.delete(agentId);
        if (!box) return;
        if (box.state === 'deleted') boxes.delete(agentId);
        else await doDestroy(box);
      }),

    reset: (agentId) => {
      // Refused at once while a command runs: the button is disabled then.
      const current = boxes.get(agentId);
      if (!current || current.state === 'deleted')
        return Promise.reject(new SandboxError('not_found', 'No sandbox for this agent'));
      if (current.running.size > 0)
        return Promise.reject(new SandboxError('busy', 'Stop the running step first'));
      return serial(agentId, () => {
        checkOpen();
        const box = boxes.get(agentId);
        if (!box || box.state === 'deleted')
          throw new SandboxError('not_found', 'No sandbox for this agent');
        if (box.running.size > 0) throw new SandboxError('busy', 'Stop the running step first');
        clearTimer(box);
        box.files.clear(); // everything outside the mounts
        box.toolOutputMtimes.clear();
        box.dirs.clear();
        box.shared.entries.clear();
        box.dirs.add(AGENT_HOME).add(SHARED).add(outputDir);
        box.generation++;
        box.coldStartNext = false;
        box.unresponsive = false;
        box.notice = resetNotice();
        box.noticeUndelivered = true;
        calls.create++;
        setState(box, 'running');
        schedule(box);
        return Promise.resolve();
      });
    },

    simulateUnresponsive(agentId) {
      const box = boxes.get(agentId);
      if (!box) return;
      box.unresponsive = true;
      box.notice = unresponsiveNotice();
      box.noticeUndelivered = true;
      emit(box);
    },

    status: (agentId) => {
      const box = boxes.get(agentId);
      return box ? statusOf(box) : undefined;
    },
    list: () => [...boxes.values()].map(statusOf),
    onStatusChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reconcileOnBoot: async (): Promise<ReconcileReport> => {
      await Promise.all(
        [...boxes.values()].map((box) => serial(box.agentId, () => runTimers(box))),
      );
      const adopted = [...boxes.values()].filter((box) => box.state !== 'deleted');
      return { adopted: adopted.map((box) => box.agentId), removedOrphans: [], broken: [] };
    },

    close: async (opts) => {
      if (closed) return;
      closed = true;
      const drainMs = opts?.drainMs ?? 10_000;
      const live = [...boxes.values()].filter((b) => b.state === 'running' || b.running.size > 0);
      for (const b of boxes.values()) clearTimer(b);
      await Promise.all(
        live.map(async (b) => {
          const drained = waitForDrain(b);
          const deadline = new Promise<'late'>((r) => setTimeout(() => r('late'), drainMs));
          if ((await Promise.race([drained, deadline])) === 'late') killAll(b, 'killed');
          await manager.pause(b.agentId, 'shutdown');
        }),
      );
      await Promise.all([...transitions.values()]);
    },

    saveState: () =>
      structuredClone(
        [...boxes.values()].map(
          ({ running, drained, timer, generation, coldStartNext, ...saved }) => saved,
        ),
      ),

    simulateColdStart: (agentId) => {
      const box = boxes.get(agentId);
      if (box) box.coldStartNext = true;
      return Promise.resolve();
    },
  };

  return manager;
}

/** The fake behind the shared factory signature. */
export const createFakeSandboxManagerFromDeps: CreateSandboxManager = (deps) =>
  Promise.resolve(createFakeSandboxManager(deps));
