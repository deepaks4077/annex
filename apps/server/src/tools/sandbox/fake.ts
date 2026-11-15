/**
 * An in-memory SandboxManager, for tests and for running the app without smolvm
 * (`ALEXAGENT_SANDBOX=fake`, or when the real runtime isn't found).
 *
 * It follows the contract in `src/tools/sandbox/contract.ts` and passes the shared
 * suite in `test/contracts/sandbox-manager.contract.ts`. It never spawns a process:
 * `exec` understands a few fixed commands (`echo`, `sleep`, `cat`, `head -c`, `ls`, `true`,
 * `false`), and tests can add more with `commands`. `bash -c "<command>"` runs one of
 * them, split into words (quotes group words); there are no pipes or other shell features. Files under a mount go to the
 * mount's host folder; every other path lives in memory and is lost on stop.
 */
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import {
  DEFAULT_SANDBOX_CONFIG,
  SandboxError,
  type AgentActivity,
  type AgentId,
  type CreateSandboxManager,
  type ExecEvent,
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
import { resetNotice, unresponsiveNotice } from './notices.ts';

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
}

export interface FakeSandboxManager extends SandboxManager {
  /** Lifecycle operations performed, for assertions. */
  readonly calls: { create: number; resume: number; pause: number; stop: number; destroy: number };
  /** Test hook: the next resume of this agent falls back to a cold start (SR7). */
  simulateColdStart(agentId: AgentId): Promise<void>;
  /** Test hook: the health check failed twice, so Reset is offered. */
  simulateUnresponsive(agentId: AgentId): void;
}

type KillReason = 'timeout' | 'aborted' | 'killed';

interface FakeSandbox {
  agentId: AgentId;
  state: SandboxState;
  activity: AgentActivity;
  lastActiveAt: number;
  mounts: MountSpec[];
  network: NetworkPolicy;
  pendingRestart: { mounts: boolean; network: boolean };
  files: Map<string, Uint8Array>;
  /** Folders made with `mkdir` outside the mounts. */
  dirs: Set<string>;
  running: Map<number, { argv: string[]; kill: (reason: KillReason) => void }>;
  drained: (() => void)[];
  timer: ReturnType<typeof setTimeout> | undefined;
  generation: number;
  coldStartNext: boolean;
  notice: SandboxNotice | undefined;
  noticeUndelivered: boolean;
  unresponsive: boolean;
}

const dec = new TextDecoder();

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

const absolute = (cwd: string, p: string) => normalize(p.startsWith('/') ? p : join(cwd, p));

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
    const names = await ctx.list(args[0] ?? '/work');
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
  const commands: Record<string, FakeCommand> = { ...BUILTINS, ...options.commands };
  if (!('bash' in commands)) commands.bash = fakeBash(commands);
  if (!('sh' in commands)) commands.sh = fakeBash(commands, 'sh');
  const forbidden = [
    ...(options.forbiddenMounts ?? DEFAULT_FORBIDDEN),
    ...(options.dataDir ? [options.dataDir] : []),
    ...(options.runtimeDir ? [options.runtimeDir] : []),
  ].map((p) => resolve(p));
  const boxes = new Map<AgentId, FakeSandbox>();
  const listeners = new Set<(s: SandboxStatus) => void>();
  const calls = { create: 0, resume: 0, pause: 0, stop: 0, destroy: 0 };
  let nextExecId = 0;

  const statusOf = (box: FakeSandbox): SandboxStatus => {
    let diskBytes = 0;
    for (const v of box.files.values()) diskBytes += v.byteLength;
    return {
      agentId: box.agentId,
      state: box.state,
      lastActiveAt: box.lastActiveAt,
      activity: box.activity,
      diskBytes,
      pendingRestart: { ...box.pendingRestart },
      ...(box.notice ? { notice: box.notice } : {}),
      ...(box.unresponsive ? { unresponsive: true } : {}),
    };
  };

  const setState = (box: FakeSandbox, state: SandboxState) => {
    box.state = state;
    const s = statusOf(box);
    for (const l of listeners) l(s);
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
  const locate = (box: FakeSandbox, path: string, cwd = '/work') => {
    const guest = absolute(cwd, path);
    for (const m of box.mounts) {
      const rel = relative(m.guestPath, guest);
      if (rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'))) {
        return { mount: m, host: join(m.hostPath, rel) };
      }
    }
    return { mount: undefined, key: guest };
  };

  const fileOps = (box: FakeSandbox, cwd = '/work') => ({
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
      return data;
    },
    writeFile: async (path: string, data: Uint8Array): Promise<void> => {
      const loc = locate(box, path, cwd);
      if (loc.mount) {
        if (loc.mount.readOnly) throw new SandboxError('runtime', `Read-only: ${path}`);
        await mkdir(dirname(loc.host), { recursive: true });
        await writeFile(loc.host, data);
        return;
      }
      box.files.set(loc.key, data);
    },
    list: async (path: string): Promise<string[]> => {
      const loc = locate(box, path, cwd);
      if (loc.mount) return (await readdir(loc.host)).sort();
      const prefix = loc.key.endsWith('/') ? loc.key : `${loc.key}/`;
      const fromFiles = [...box.files.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length).split('/')[0] ?? '');
      const fromMounts = box.mounts
        .filter((m) => dirname(m.guestPath) === loc.key)
        .map((m) => m.guestPath.slice(prefix.length));
      return [...new Set([...fromFiles, ...fromMounts])].filter(Boolean).sort();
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
      else box.dirs.add(loc.key);
    },
    remove: async (path: string): Promise<void> => {
      const loc = locate(box, path, cwd);
      if (loc.mount) {
        await rm(loc.host, { recursive: true, force: true });
        return;
      }
      const prefix = `${loc.key}/`;
      for (const k of [...box.files.keys()])
        if (k === loc.key || k.startsWith(prefix)) box.files.delete(k);
      for (const d of [...box.dirs]) if (d === loc.key || d.startsWith(prefix)) box.dirs.delete(d);
    },
    cwd,
  });

  const clearTimer = (box: FakeSandbox) => {
    if (box.timer) clearTimeout(box.timer);
    box.timer = undefined;
  };

  const schedule = (box: FakeSandbox) => {
    clearTimer(box);
    if (box.activity === 'finished') {
      box.timer = setTimeout(() => void manager.stop(box.agentId, 'finished'), 0);
      return;
    }
    const after =
      box.activity === 'idle'
        ? config.idlePauseAfterMs
        : box.activity === 'awaiting-user'
          ? config.awaitingUserKeepAliveMs
          : undefined;
    if (after !== undefined)
      box.timer = setTimeout(() => void manager.pause(box.agentId, 'idle'), after);
  };

  const waitForDrain = (box: FakeSandbox) =>
    box.running.size === 0 ? Promise.resolve() : new Promise<void>((r) => box.drained.push(r));

  const killAll = (box: FakeSandbox, reason: KillReason) => {
    for (const r of box.running.values()) r.kill(reason);
  };

  async function* run(box: FakeSandbox, req: ExecRequest): AsyncGenerator<ExecEvent> {
    const id = nextExecId++;
    const local = new AbortController();
    let reason: KillReason | undefined;
    let finished = false;
    const kill = (why: KillReason) => {
      reason ??= why;
      local.abort();
    };
    box.running.set(id, { argv: req.argv, kill });
    box.lastActiveAt = Date.now();
    const timer = setTimeout(() => {
      kill('timeout');
    }, req.timeoutMs);
    const onAbort = () => {
      kill('aborted');
    };
    if (req.signal?.aborted) onAbort();
    req.signal?.addEventListener('abort', onAbort);
    try {
      const [name, ...args] = req.argv;
      const cmd = name === undefined ? undefined : commands[name];
      if (!cmd) {
        yield { type: 'stderr', data: `${name ?? ''}: command not found\n` };
        finished = true;
        yield { type: 'exit', code: 127 };
        return;
      }
      let exitCode = 0;
      try {
        const out = cmd(args, { ...fileOps(box, req.cwd ?? '/work'), signal: local.signal });
        const events: AsyncIterable<ExecEvent> | Iterable<ExecEvent> =
          Symbol.asyncIterator in out ? out : await out;
        for await (const ev of events) {
          if (reason) break;
          if (ev.type === 'exit') {
            exitCode = ev.code ?? 1;
            break;
          }
          yield ev;
        }
      } catch (err) {
        if (!reason) {
          yield { type: 'stderr', data: `${err instanceof Error ? err.message : String(err)}\n` };
          exitCode = 1;
        }
      }
      finished = true;
      if (reason) yield { type: 'exit', code: null, signal: reason };
      else yield { type: 'exit', code: exitCode };
    } finally {
      // The consumer stopped iterating early: kill the command as if aborted.
      if (!finished) kill('aborted');
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
      box.running.delete(id);
      box.lastActiveAt = Date.now();
      if (box.running.size === 0) for (const r of box.drained.splice(0)) r();
    }
  }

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

  const freshBox = (agentId: AgentId, needs: SandboxNeeds): FakeSandbox => ({
    agentId,
    state: 'none',
    activity: 'active',
    lastActiveAt: Date.now(),
    mounts: needs.mounts,
    network: needs.network,
    pendingRestart: { mounts: false, network: false },
    files: new Map(),
    dirs: new Set(),
    running: new Map(),
    drained: [],
    timer: undefined,
    generation: 0,
    coldStartNext: false,
    notice: undefined,
    noticeUndelivered: false,
    unresponsive: false,
  });

  const manager: FakeSandboxManager = {
    calls,

    ensureRunning: (agentId, needs) =>
      serial(agentId, async () => {
        checkMounts(needs.mounts);
        let box = boxes.get(agentId);
        if (box?.state === 'broken')
          throw new SandboxError('broken', `Sandbox for ${agentId} is broken`);
        if (box?.state !== 'running') await makeRoom(agentId);
        if (!box) {
          box = freshBox(agentId, needs);
          boxes.set(agentId, box);
          calls.create++;
          setState(box, 'running');
        } else if (box.state === 'stopped') {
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
            box.coldStartNext = false;
            box.files.clear();
            box.mounts = needs.mounts;
            box.network = needs.network;
            box.pendingRestart = { mounts: false, network: false };
            box.notice = {
              kind: 'cold-start',
              message:
                "Your sandbox couldn't be resumed where it left off, so it was started fresh. " +
                'Files in shared folders are safe; programs that were running have stopped.',
            };
            box.noticeUndelivered = true;
          }
          setState(box, 'running');
        }
        if (sortedJson(box.mounts) !== sortedJson(needs.mounts)) box.pendingRestart.mounts = true;
        if (!sameNetwork(box.network, needs.network)) box.pendingRestart.network = true;
        box.lastActiveAt = Date.now();
        return makeHandle(box, box.generation);
      }),

    noteActivity(agentId, activity) {
      const box = boxes.get(agentId);
      if (!box || box.state === 'deleted') return;
      box.activity = activity;
      box.lastActiveAt = Date.now();
      schedule(box);
    },

    pause: (agentId, reason: PauseReason) =>
      serial(agentId, async () => {
        const box = boxes.get(agentId);
        if (box?.state !== 'running') return;
        if (box.running.size > 0 && (reason === 'idle' || reason === 'capacity')) {
          if (reason === 'idle') schedule(box); // try again later
          return;
        }
        setState(box, 'pausing');
        await waitForDrain(box);
        setState(box, 'paused');
        calls.pause++;
      }),

    stop: (agentId) =>
      serial(agentId, async () => {
        const box = boxes.get(agentId);
        if (!box || box.state === 'stopped' || box.state === 'deleted') return;
        setState(box, 'stopping');
        await waitForDrain(box);
        clearTimer(box);
        box.files.clear(); // live state and in-memory files are gone; mounts keep theirs
        setState(box, 'stopped');
        calls.stop++;
      }),

    destroy: (agentId) =>
      serial(agentId, async () => {
        const box = boxes.get(agentId);
        if (!box || box.state === 'deleted') return;
        clearTimer(box);
        setState(box, 'deleting');
        killAll(box, 'killed');
        await waitForDrain(box);
        box.files.clear();
        box.generation++;
        setState(box, 'deleted');
        boxes.delete(agentId);
        calls.destroy++;
      }),

    reset: (agentId) => {
      // Refused at once while a command runs: the button is disabled then.
      const now = boxes.get(agentId);
      if (!now || now.state === 'deleted')
        return Promise.reject(new SandboxError('not_found', 'No sandbox for this agent'));
      if (now.running.size > 0)
        return Promise.reject(new SandboxError('busy', 'Stop the running step first'));
      return serial(agentId, () => {
        const box = boxes.get(agentId);
        if (!box) throw new SandboxError('not_found', 'No sandbox for this agent');
        if (box.running.size > 0) throw new SandboxError('busy', 'Stop the running step first');
        clearTimer(box);
        box.files.clear(); // everything outside the mounts
        box.dirs.clear();
        box.generation++;
        box.coldStartNext = false;
        box.unresponsive = false;
        box.notice = resetNotice();
        box.noticeUndelivered = true;
        calls.create++;
        setState(box, 'running');
        return Promise.resolve();
      });
    },

    simulateUnresponsive(agentId) {
      const box = boxes.get(agentId);
      if (!box) return;
      box.unresponsive = true;
      box.notice = unresponsiveNotice();
      box.noticeUndelivered = true;
      const status = statusOf(box);
      for (const l of listeners) l(status);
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
    reconcileOnBoot: (): Promise<ReconcileReport> =>
      Promise.resolve({ adopted: [...boxes.keys()], removedOrphans: [], broken: [] }),

    close: async (opts) => {
      const drainMs = opts?.drainMs ?? 10_000;
      const live = [...boxes.values()].filter((b) => b.state === 'running');
      for (const b of live) clearTimer(b);
      await Promise.all(
        live.map(async (b) => {
          const drained = waitForDrain(b);
          const deadline = new Promise<'late'>((r) => setTimeout(() => r('late'), drainMs));
          if ((await Promise.race([drained, deadline])) === 'late') killAll(b, 'killed');
          await manager.pause(b.agentId, 'shutdown');
        }),
      );
    },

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
