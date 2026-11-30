/**
 * The real SandboxManager, on a SandboxRuntime (smolvm).
 *
 * - One transition per agent at a time (a per-agent queue). Each transition is written
 *   to `sandboxes.state` before the runtime is called, so `reconcileOnBoot` can tell
 *   what was in progress after a crash.
 * - Capacity is checked under one global lock, so two agents can't both take
 *   the last slot.
 * - Commands in flight are counted by the manager itself; a pause never happens while
 *   one runs (invariant 12).
 */
import { GUEST_PS_ARGV } from './guest-ps.ts';
import { statfs } from 'node:fs/promises';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { TOOL_OUTPUT_CONFIG } from './config.ts';
import {
  MAX_DOWNLOAD_BYTES,
  SandboxError,
  type AgentActivity,
  type AgentId,
  type CreateSandboxManager,
  type ExecBytesRequest,
  type ExecBytesResult,
  type ExecEvent,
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
  type SandboxStatus,
} from './contract.ts';
import { FullOutput, saveFullOutput } from './full-output.ts';
import { SandboxRecords, type SandboxRecord, type StoredState } from './records.ts';
import { ownsVm, type RuntimeProcess, type SandboxRuntime, type VmSpec } from './runtime.ts';
import { sandboxOwnerId } from '../../runtime/sandbox-paths.ts';
import { FETCH_IMAGE_HINT, type BaseImage } from './image.ts';
import { createSmolvmRuntime } from './smolvm.ts';
import { AGENT_GUEST_PATH, AGENT_HOME } from './guest-guards.ts';
import { clearedNotice, resetNotice, unresponsiveNotice } from './notices.ts';

/** The Locked list. The caller passes it in deps; this is the default it should use. */
export const lockedForbiddenMounts = (home = homedir()): string[] => [
  join(home, '.ssh'),
  join(home, '.gnupg'),
  join(home, 'Library', 'Keychains'),
  join(home, 'Library', 'Application Support', 'Google', 'Chrome'),
  join(home, 'Library', 'Application Support', 'Firefox'),
  join(home, 'Library', 'Safari'),
  join(home, 'Library', 'Cookies'),
  join(home, '.aws'),
  join(home, '.config', 'gcloud'),
  join(home, '.azure'),
  join(home, '.kube'),
  join(home, '.docker'),
];

export const DEFAULT_MEMORY_MB = 1024;
export const DEFAULT_CPUS = 2;
/** What a command gets when the caller passes no `env`. Nothing comes from the host. */
export const DEFAULT_GUEST_ENV: Record<string, string> = {
  PATH: AGENT_GUEST_PATH,
  HOME: AGENT_HOME,
  LANG: 'C.UTF-8',
};
/** The manager's own maintenance commands, run as root. */
const ROOT_ENV: Record<string, string> = {
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: '/root',
  LANG: 'C.UTF-8',
};
/** the health probe's time limit, and the steps after which it runs. */
const HEALTH_TIMEOUT_MS = 5_000;
const LONG_STEP_MS = 10_000;
const DISK_PROBE_TIMEOUT_MS = 5_000;
const BUSY_TIMER_RETRY_MS = 100;
const FAILED_TIMER_RETRY_MS = 1_000;
const CLEAR_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

type KillReason = 'timeout' | 'aborted' | 'killed';

interface Box {
  agentId: AgentId;
  rec: SandboxRecord;
  /** The caller's latest mounts and network, compared with `rec` for pendingRestart. */
  desired: { mounts: MountSpec[]; network: NetworkPolicy };
  running: Map<number, { kill: (reason: KillReason) => void }>;
  drained: (() => void)[];
  timer: ReturnType<typeof setTimeout> | undefined;
  clearRetry: { failures: number; at: number } | undefined;
  generation: number;
  noticeUndelivered: boolean;
  /** Set by reconciliation when the record says stopped but the VM is gone. */
  vmMissing: boolean;
  /** Health checks failed in a row; 2 means unresponsive. */
  failedChecks: number;
}

export interface RealSandboxOptions {
  /** A ready runtime (tests). Otherwise smolvm at `cliPath`. */
  runtime?: SandboxRuntime;
  cliPath?: string;
  /**
   * The local pinned base image (`baseImage`). It lives here,
   * not in `SandboxManagerConfig`, because that type is the shared contract.
   */
  baseImage?: BaseImage;
  /** Free bytes on the runtime folder's disk; replaceable to test the low-disk path. */
  freeDiskBytes?: (dir: string) => Promise<number>;
  /** Use a smaller stdout limit without transferring 1 GB (tests only). */
  maxDownloadBytesForTest?: number;
  /** Shorten the save deadline without changing the command deadline (tests only). */
  saveToolOutputTimeoutMsForTest?: number;
  /** Structured log line (the app's logger). Default: a JSON line on stdout. */
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface RealSandboxManager extends SandboxManager {
  readonly runtime: SandboxRuntime;
  /** The runtime's name for this agent's VM (for tests and diagnostics). */
  runtimeNameOf(agentId: AgentId): string | undefined;
  /**
   * Tool calls whose command was cut off by an app crash, found by the last
   * `reconcileOnBoot`. Their commands were killed, never re-run; the ToolRunner reports
   * them `interrupted` (its own `tool_processes` sweep is the source of truth).
   */
  interruptedAtBoot(): { agentId: AgentId; toolCallId: string }[];
  /**
   * Warnings about the Mac itself, found at startup, for the UI to show. Today: the free
   * disk minus `minFreeHostDiskGb` is less than `totalDiskLimitGb`. The manager
   * still starts; sandboxes are stopped instead of paused when space runs short.
   */
  hostWarnings(): HostWarning[];
}

export interface HostWarning {
  kind: 'low-host-disk';
  message: string;
}

const sortedMounts = (mounts: MountSpec[]) =>
  JSON.stringify(
    [...mounts]
      .map((m) => ({ hostPath: m.hostPath, guestPath: m.guestPath, readOnly: m.readOnly }))
      .sort((x, y) => x.guestPath.localeCompare(y.guestPath)),
  );
const sortedHosts = (n: NetworkPolicy) => [...new Set(n.allow.map((h) => h.toLowerCase()))].sort();
const sameNetwork = (a: NetworkPolicy, b: NetworkPolicy) =>
  JSON.stringify(sortedHosts(a)) === JSON.stringify(sortedHosts(b));

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const HOST_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Resolves symlinks along the longest existing prefix; the rest is kept as written. */
async function resolveReal(p: string): Promise<string> {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(await realpath(cur), ...rest.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

const within = (path: string, folder: string) =>
  path === folder || path.startsWith(folder.endsWith('/') ? folder : `${folder}/`);

const statfsFree = async (dir: string) => {
  const s = await statfs(dir);
  return s.bavail * s.bsize;
};

const coldStartNotice = (lost: string[]): SandboxNotice => ({
  kind: 'cold-start',
  message:
    "Your sandbox couldn't be resumed where it left off, so it was started fresh from its disk. " +
    'Files in shared folders are safe; programs that were running have stopped.',
  ...(lost.length ? { lostProcesses: lost } : {}),
});

const lowDiskNotice = (): SandboxNotice => ({
  kind: 'stopped-low-disk',
  message:
    'Your Mac is low on disk space, so the sandbox was stopped instead of paused. Its files are kept; programs that were running have stopped.',
});

export async function createRealSandboxManager(
  deps: SandboxManagerDeps,
  opts: RealSandboxOptions = {},
): Promise<RealSandboxManager> {
  const { config, dataDir, runtimeDir } = deps;
  const ownerId = sandboxOwnerId(dataDir);
  const runtime =
    opts.runtime ??
    (await createSmolvmRuntime({
      cliPath: opts.cliPath ?? defaultCliPath(),
      runtimeDir,
      ownerId,
      image: opts.baseImage ?? defaultBaseImage(),
    }));
  const freeDisk = opts.freeDiskBytes ?? statfsFree;
  const maxDownloadBytes = opts.maxDownloadBytesForTest ?? MAX_DOWNLOAD_BYTES;
  const log =
    opts.log ??
    ((msg: string, extra: Record<string, unknown> = {}) => {
      console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...extra }));
    });
  const warnings: HostWarning[] = [];
  // the 10 GB allowance should fit in the free disk minus the space kept free.
  // Owner decision 2026-11-12: warn, never refuse to start.
  const free = await freeDisk(runtimeDir).catch(() => undefined);
  if (free !== undefined) {
    const usable = free - config.minFreeHostDiskGb * GIB;
    if (usable < config.totalDiskLimitGb * GIB) {
      const gb = (n: number) => String(Math.max(0, Math.floor(n / GIB)));
      warnings.push({
        kind: 'low-host-disk',
        message:
          `Your Mac has ${gb(free)} GB free. Annex always leaves ${String(config.minFreeHostDiskGb)} GB free, ` +
          `so sandboxes can use ${gb(usable)} GB of their ${String(config.totalDiskLimitGb)} GB. ` +
          'When that runs out, a sandbox is stopped instead of paused: its files are kept, but programs that were running stop.',
      });
      log('sandbox: low host disk', {
        freeBytes: free,
        minFreeHostDiskGb: config.minFreeHostDiskGb,
        totalDiskLimitGb: config.totalDiskLimitGb,
      });
    }
  }
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dataDir, { recursive: true });
  const records = new SandboxRecords(join(dataDir, 'sandboxes.sqlite'));

  const forbiddenRaw = [...deps.forbiddenMounts, dataDir, runtimeDir];
  const forbidden = [
    ...new Set([
      ...forbiddenRaw.map((p) => resolve(p)),
      ...(await Promise.all(forbiddenRaw.map(resolveReal))),
    ]),
  ];

  const boxes = new Map<AgentId, Box>();
  for (const rec of records.all()) {
    const agentId = rec.agentId as AgentId;
    boxes.set(agentId, newBox(agentId, rec));
  }
  const listeners = new Set<(s: SandboxStatus) => void>();
  const pendingUse = new Map<AgentId, number>();
  let nextExecId = 0;
  const interrupted: { agentId: AgentId; toolCallId: string }[] = [];
  let closed = false;

  function newBox(agentId: AgentId, rec: SandboxRecord): Box {
    return {
      agentId,
      rec,
      desired: { mounts: rec.mounts, network: rec.network },
      running: new Map(),
      drained: [],
      timer: undefined,
      clearRetry: undefined,
      generation: 0,
      noticeUndelivered: false,
      vmMissing: false,
      failedChecks: 0,
    };
  }

  const statusOf = (box: Box): SandboxStatus => ({
    agentId: box.agentId,
    state: box.rec.state,
    lastActiveAt: box.rec.lastActiveAt,
    lastUsedAt: box.rec.lastUsedAt,
    clearsAt:
      box.rec.lastUsedAt === null || box.rec.clearFailed
        ? null
        : box.rec.lastUsedAt + config.unusedClearAfterMs,
    activity: box.rec.activity,
    diskBytes: box.rec.diskBytes,
    pendingRestart: {
      mounts: sortedMounts(box.rec.mounts) !== sortedMounts(box.desired.mounts),
      network: !sameNetwork(box.rec.network, box.desired.network),
    },
    ...(box.rec.notice && box.rec.state !== 'deleting' ? { notice: box.rec.notice } : {}),
    ...(box.failedChecks >= 2 ? { unresponsive: true } : {}),
  });

  const emit = (status: SandboxStatus) => {
    for (const l of listeners) {
      try {
        l(status);
      } catch {
        // a listener's failure isn't ours
      }
    }
  };

  /** Writes the state (before the runtime is called) and tells listeners. */
  const setState = (box: Box, state: StoredState) => {
    if (box.rec.state === 'running' && state !== 'running') box.generation++;
    const now = Date.now();
    if (state === 'paused') box.rec.pausedAt ??= now;
    else if (state !== 'resuming' && state !== 'stopping') box.rec.pausedAt = null;
    box.rec.state = state;
    box.rec.stateChangedAt = now;
    records.save(box.rec);
    emit(statusOf(box));
  };

  const save = (box: Box) => {
    records.save(box.rec);
  };

  const markBroken = (box: Box, err: unknown) => {
    box.rec.error = errText(err);
    setState(box, 'broken');
    schedule(box);
  };

  const refreshDisk = async (box: Box, trim = false) => {
    if (trim) {
      // The Mac keeps the allocation for deleted files until the guest sends a discard.
      await rawExec(box, ['timeout', '-k', '1s', '3s', 'fstrim', '-a'], {
        user: 'root',
        timeoutMs: DISK_PROBE_TIMEOUT_MS,
      }).catch(() => undefined);
    }
    const bytes = await runtime.diskUsage(box.rec.runtimeName);
    box.rec.diskBytes = bytes;
    save(box);
    return bytes;
  };

  // ---- Per-agent queue and the global capacity lock --------------------------------

  const queues = new Map<AgentId, Promise<unknown>>();
  const serial = <T>(agentId: AgentId, op: () => Promise<T>): Promise<T> => {
    const prev = queues.get(agentId) ?? Promise.resolve();
    const next = prev.then(op, op);
    queues.set(
      agentId,
      next.catch(() => undefined),
    );
    return next;
  };

  let capacityChain: Promise<void> = Promise.resolve();
  const slotsUsed = () =>
    [...boxes.values()].filter((b) => ['running', 'starting', 'resuming'].includes(b.rec.state))
      .length;

  /** Takes a slot (pausing an idle sandbox if needed) and marks the box under the lock. */
  const withSlot = async (agentId: AgentId, mark: () => void) => {
    const prev = capacityChain;
    let release: () => void = () => undefined;
    capacityChain = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      const deadline = Date.now() + config.capacityWaitTimeoutMs;
      const failed = new Set<AgentId>(); // a pause that didn't work isn't retried in this wait
      while (slotsUsed() >= config.maxRunning) {
        const victim = [...boxes.values()]
          .filter(
            (b) =>
              b.agentId !== agentId &&
              !failed.has(b.agentId) &&
              b.rec.state === 'running' &&
              b.running.size === 0,
          )
          .sort(
            (a, b) =>
              Number(a.rec.activity === 'active') - Number(b.rec.activity === 'active') ||
              a.rec.lastActiveAt - b.rec.lastActiveAt,
          )[0];
        if (victim) {
          await manager.pause(victim.agentId, 'capacity').catch(() => undefined);
          if (victim.rec.state === 'running' && victim.running.size === 0)
            failed.add(victim.agentId);
        }
        if (slotsUsed() < config.maxRunning) break;
        if (Date.now() >= deadline) {
          throw new SandboxError(
            'capacity',
            `All ${String(config.maxRunning)} sandboxes are busy. Try again when one finishes.`,
          );
        }
        await sleep(Math.min(50, Math.max(1, deadline - Date.now())));
      }
      mark();
    } finally {
      release();
    }
  };

  // ---- Checks ------------------------------------------------------------------------

  const checkMounts = async (mounts: MountSpec[]) => {
    for (const m of mounts) {
      if (m.hostPath.includes(':') || m.guestPath.includes(':'))
        throw new SandboxError('mount_forbidden', `Folder paths can't contain ':' (${m.hostPath})`);
      const guest = posix.normalize(m.guestPath);
      if (
        !m.guestPath.startsWith('/work/') ||
        !guest.startsWith('/work/') ||
        guest !== m.guestPath.replace(/\/+$/, '')
      )
        throw new SandboxError(
          'mount_forbidden',
          `Folders must be attached under /work/: ${m.guestPath}`,
        );
      const host = [resolve(m.hostPath), await resolveReal(m.hostPath)];
      for (const h of host) {
        for (const f of forbidden) {
          if (within(h, f) || within(f, h))
            throw new SandboxError(
              'mount_forbidden',
              `Can't attach ${m.hostPath}: it is or holds a protected folder`,
            );
        }
      }
    }
  };

  const checkNetwork = (network: NetworkPolicy) => {
    for (const h of network.allow) {
      if (!HOST_RE.test(h)) throw new SandboxError('runtime', `Not a site name: ${h}`);
    }
  };

  const specOf = async (box: Box, needs: SandboxNeeds): Promise<VmSpec> => ({
    memoryMb: needs.memoryMb ?? box.rec.memoryMb,
    cpus: needs.cpus ?? box.rec.cpus,
    allow: sortedHosts(needs.network),
    // The runtime gets the real path (e.g. /private/var/..., not /var/...).
    mounts: await Promise.all(
      needs.mounts.map(async (m) => ({ ...m, hostPath: await resolveReal(m.hostPath) })),
    ),
  });

  // ---- Timers ------------------------------------------------------------------------

  const clearTimer = (box: Box) => {
    if (box.timer) clearTimeout(box.timer);
    box.timer = undefined;
  };
  const clearNoticeOf = (box: Box) =>
    box.rec.notice?.kind === 'cleared' ? box.rec.notice : undefined;

  const clearDueAt = (box: Box) => {
    const { state, stateChangedAt, lastUsedAt } = box.rec;
    if (box.rec.clearFailed) return Infinity;
    if (state === 'deleting' && clearNoticeOf(box))
      return Math.max(stateChangedAt, box.clearRetry?.at ?? stateChangedAt);
    if (!['running', 'paused', 'stopped', 'broken'].includes(state) || lastUsedAt === null)
      return Infinity;
    return lastUsedAt + config.unusedClearAfterMs;
  };

  const stopDueAt = (box: Box) =>
    box.rec.state === 'paused' && box.rec.pausedAt !== null
      ? box.rec.pausedAt + config.pausedToStoppedAfterMs
      : Infinity;

  const idleDueAt = (box: Box) => {
    const { state, activity, lastActiveAt } = box.rec;
    if (state !== 'running' || activity === 'active') return Infinity;
    return (
      lastActiveAt +
      (activity === 'awaiting-user' ? config.awaitingUserKeepAliveMs : config.idlePauseAfterMs)
    );
  };

  const schedule = (box: Box, retryMs = 0) => {
    clearTimer(box);
    if (closed) return;
    const deadline = Math.min(clearDueAt(box), stopDueAt(box), idleDueAt(box));
    if (!Number.isFinite(deadline)) return;
    const delay = deadline - Date.now();
    const busyRetry = delay <= 0 && box.running.size > 0 ? BUSY_TIMER_RETRY_MS : 0;
    box.timer = setTimeout(
      () => {
        box.timer = undefined;
        void serial(box.agentId, () => runTimers(box)).catch((err: unknown) => {
          log('sandbox: lifecycle timer failed', { agentId: box.agentId, error: errText(err) });
        });
      },
      Math.min(2 ** 31 - 1, Math.max(delay, retryMs, busyRetry)),
    );
    box.timer.unref();
  };

  // ---- Commands ----------------------------------------------------------------------

  const waitForDrain = (box: Box) =>
    box.running.size === 0 ? Promise.resolve() : new Promise<void>((r) => box.drained.push(r));
  const killAll = (box: Box, reason: KillReason) => {
    for (const r of box.running.values()) r.kill(reason);
  };
  const track = (box: Box, kill: (reason: KillReason) => void) => {
    const id = nextExecId++;
    box.running.set(id, { kill });
    const updateActivity = () => {
      box.rec.lastActiveAt = Date.now();
      save(box);
      schedule(box);
    };
    updateActivity();
    return () => {
      box.running.delete(id);
      if (box.running.size === 0) for (const r of box.drained.splice(0)) r();
      updateActivity();
    };
  };

  const guestEnv = (env: Record<string, string> | undefined) => {
    const e = env ?? DEFAULT_GUEST_ENV;
    for (const k of Object.keys(e)) {
      if (!ENV_KEY_RE.test(k)) throw new SandboxError('runtime', `Bad variable name: ${k}`);
    }
    return e;
  };

  async function* run(box: Box, req: ExecRequest): AsyncGenerator<ExecEvent> {
    const startedAt = Date.now();
    const proc: RuntimeProcess = runtime.exec(box.rec.runtimeName, {
      argv: req.argv,
      cwd: req.cwd ?? AGENT_HOME,
      env: guestEnv(req.env),
      user: 'agent',
      ...(req.stdin !== undefined ? { stdin: new TextEncoder().encode(req.stdin) } : {}),
    });
    let exitCode: number | null = null;
    let reason: KillReason | undefined;
    let finished = false;
    let commandEndedAt: number | undefined;
    const output = req.keepFullOutput && new FullOutput(req.keepFullOutput);
    const saveCancel = output && new AbortController();
    const kill = (why: KillReason) => {
      if (commandEndedAt !== undefined) {
        saveCancel?.abort('cancelled');
        return;
      }
      reason ??= why;
      proc.kill();
    };
    const untrack = track(box, kill);
    const toolCallId = req.toolCallId;
    if (toolCallId) {
      box.rec.runningToolCalls = [...box.rec.runningToolCalls, toolCallId];
      save(box);
    }
    const timer = setTimeout(() => {
      kill('timeout');
    }, req.timeoutMs);
    const onAbort = () => {
      kill('aborted');
    };
    if (req.signal?.aborted) onAbort();
    req.signal?.addEventListener('abort', onAbort);
    // The process may finish while the consumer is still draining the final output.
    // Make every kill path save-only as soon as the command and its cleanup end.
    const exited = output
      ? proc.exited.then((code) => {
          commandEndedAt = Date.now();
          clearTimeout(timer);
          return code;
        })
      : proc.exited;
    try {
      const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
      let notFound = false;
      for await (const c of proc.output) {
        const data = decoders[c.stream].decode(c.data, { stream: true });
        if (c.stream === 'stderr' && data.includes('not found in $PATH')) notFound = true;
        if (data) {
          output?.append(data);
          yield { type: c.stream, data };
        }
      }
      for (const s of ['stdout', 'stderr'] as const) {
        const tail = decoders[s].decode();
        if (tail) {
          output?.append(tail);
          yield { type: s, data: tail };
        }
      }
      const code = await exited;
      exitCode = code;
      finished = true;
      if (req.toolCallId) box.rec.lastToolCallId = req.toolCallId;
      const saved =
        output?.exceeded &&
        saveCancel &&
        !saveCancel.signal.aborted &&
        !req.signal?.aborted &&
        (!reason || reason === 'timeout')
          ? await saveFullOutput(
              output.contents(reason === 'timeout'),
              saveCancel,
              opts.saveToolOutputTimeoutMsForTest ?? TOOL_OUTPUT_CONFIG.saveTimeoutMs,
              (argv, stdin, signal) => rawExec(box, argv, { stdin, user: 'root', signal }),
            )
          : undefined;
      if (reason) yield { type: 'exit', code: null, signal: reason, ...saved };
      // smolvm reports a missing program as 255; shells use 127.
      else yield { type: 'exit', code: code === 255 && notFound ? 127 : code, ...saved };
    } finally {
      if (!finished) kill('aborted');
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
      await Promise.race([proc.exited, sleep(3000)]);
      // G6: after a step that failed, was cut off or ran long, check the computer still
      // responds. Still counted as in flight, so no pause happens in between.
      if (reason || exitCode !== 0 || (commandEndedAt ?? Date.now()) - startedAt > LONG_STEP_MS)
        await checkHealth(box).catch(() => undefined);
      if (toolCallId) {
        box.rec.runningToolCalls = box.rec.runningToolCalls.filter((t) => t !== toolCallId);
        if (boxes.get(box.agentId) === box) save(box);
      }
      untrack();
    }
  }

  const runBytes = (box: Box, req: ExecBytesRequest): ExecBytesResult => {
    const proc = runtime.exec(box.rec.runtimeName, {
      argv: req.argv,
      cwd: AGENT_HOME,
      env: DEFAULT_GUEST_ENV,
      user: 'agent',
      ...(req.stdin ? { stdin: req.stdin } : {}),
    });
    let reason: KillReason | undefined;
    let done = false;
    const kill = (why: KillReason) => {
      if (done || reason) return;
      reason = why;
      proc.kill();
    };
    const untrack = track(box, kill);
    const timer = setTimeout(() => kill('timeout'), req.timeoutMs);
    const onAbort = () => kill('aborted');
    req.signal?.addEventListener('abort', onAbort);
    if (req.signal?.aborted) onAbort();

    let output!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        output = controller;
      },
      cancel() {
        cancelled = true;
        kill('aborted');
      },
    });
    const collect = async (): Promise<{ exit: ExecExit; stderr: string }> => {
      let stderr = '';
      let size = 0;
      let failed = false;
      const dec = new TextDecoder();
      try {
        for await (const chunk of proc.output) {
          if (reason) break;
          if (chunk.stream === 'stderr') {
            stderr += dec.decode(chunk.data, { stream: true });
            continue;
          }
          size += chunk.data.byteLength;
          if (size > maxDownloadBytes)
            throw new SandboxError(
              'runtime',
              'This item is too big to download for now (1 GB limit)',
            );
          // Without backpressure, the stdout queue is unbounded below the 1 GB cap.
          output.enqueue(chunk.data);
        }
      } catch (err) {
        failed = true;
        if (!cancelled) output.error(err);
        kill('killed');
      }
      try {
        const code = await proc.exited;
        return {
          exit: reason ? { code: null, signal: reason } : { code },
          stderr: stderr + dec.decode(),
        };
      } finally {
        done = true;
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        // If the command was cancelled before starting, no child took ownership of stdin.
        if (req.stdin && !req.stdin.locked) void req.stdin.cancel().catch(() => undefined);
        if (!cancelled && !failed) output.close();
        untrack();
      }
    };
    const result = collect();
    return { stdout, exited: result.then((r) => r.exit), stderr: result.then((r) => r.stderr) };
  };

  /** An internal command with raw output, counted as in flight. */
  const rawExec = async (
    box: Box,
    argv: string[],
    {
      stdin,
      user = 'agent',
      timeoutMs,
      signal,
    }: {
      stdin?: Uint8Array;
      user?: 'agent' | 'root';
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ) => {
    const proc = runtime.exec(box.rec.runtimeName, {
      argv,
      cwd: '/',
      env: user === 'root' ? ROOT_ENV : DEFAULT_GUEST_ENV,
      user,
      ...(stdin ? { stdin } : {}),
    });
    let killed = false;
    const kill = () => {
      if (killed) return;
      killed = true;
      proc.kill();
    };
    const untrack = track(box, kill);
    const timer = timeoutMs === undefined ? undefined : setTimeout(kill, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted) kill();
    try {
      const out: Uint8Array[] = [];
      let err = '';
      const dec = new TextDecoder();
      for await (const c of proc.output) {
        if (c.stream === 'stdout') out.push(c.data);
        else err += dec.decode(c.data, { stream: true });
      }
      return { code: await proc.exited, stdout: Buffer.concat(out), stderr: err.trim() };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      untrack();
    }
  };

  /**
   * the health probe. Two failures in a row mark the computer unresponsive: the sandbox bar
   * offers Reset computer, and the next tool result says so. Never resets by itself.
   */
  const checkHealth = async (box: Box) => {
    if (box.rec.state !== 'running') return;
    const report = await runtime.health(box.rec.runtimeName, HEALTH_TIMEOUT_MS);
    if (report.ok) {
      if (box.failedChecks >= 2 && box.rec.notice?.kind === 'unresponsive') {
        box.rec.notice = null;
        box.noticeUndelivered = false;
      }
      const was = box.failedChecks;
      box.failedChecks = 0;
      if (was >= 2) {
        save(box);
        emit(statusOf(box));
      }
      return;
    }
    log('sandbox: health check failed', {
      agentId: box.agentId,
      problem: report.problem,
      processes: report.processes,
      freeBytes: report.freeBytes,
    });
    box.failedChecks++;
    if (box.failedChecks === 1) {
      // One more try before offering Reset ("fails twice in a row").
      const again = await runtime.health(box.rec.runtimeName, HEALTH_TIMEOUT_MS);
      if (again.ok) {
        box.failedChecks = 0;
        return;
      }
      box.failedChecks++;
    }
    if (box.failedChecks === 2) {
      box.rec.notice = unresponsiveNotice(report.problem);
      box.noticeUndelivered = true;
      save(box);
      emit(statusOf(box));
    }
  };

  const guestPath = (p: string) =>
    posix.normalize(p.startsWith('/') ? p : posix.join(AGENT_HOME, p));

  const READ = '[ -e "$1" ] || exit 44; [ -d "$1" ] && exit 45; exec cat -- "$1"';
  const WRITE = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';

  const makeHandle = (box: Box): SandboxHandle => {
    const generation = box.generation;
    const check = () => {
      if (boxes.get(box.agentId) !== box || box.generation !== generation)
        throw new SandboxError('not_found', 'This sandbox handle is no longer valid');
      if (box.rec.state !== 'running')
        throw new SandboxError('busy', `Sandbox is ${box.rec.state}`);
      return box;
    };
    const notice = box.noticeUndelivered || box.rec.clearNoticePending ? box.rec.notice : null;
    box.noticeUndelivered = false;
    if (box.rec.clearNoticePending) {
      box.rec.clearNoticePending = false;
      save(box);
    }
    return {
      agentId: box.agentId,
      ...(notice ? { notice } : {}),
      exec: async function* (req: ExecRequest) {
        yield* run(check(), req);
      },
      execBytes: (req) => runBytes(check(), req),
      readFile: async (p) => {
        const r = await rawExec(check(), ['sh', '-c', READ, 'sh', guestPath(p)]);
        if (r.code === 44) throw new SandboxError('no_such_file', `No such file: ${p}`);
        if (r.code === 45) throw new SandboxError('runtime', `${p} is a folder`);
        if (r.code !== 0) throw new SandboxError('runtime', `Couldn't read ${p}: ${r.stderr}`);
        return new Uint8Array(r.stdout);
      },
      writeFile: async (p, data) => {
        const r = await rawExec(check(), ['sh', '-c', WRITE, 'sh', guestPath(p)], { stdin: data });
        if (r.code !== 0) throw new SandboxError('runtime', `Couldn't write ${p}: ${r.stderr}`);
      },
    };
  };

  /** Best effort: the commands running in the guest, for the cold-start notice. */
  const guestProcesses = async (box: Box): Promise<string[]> => {
    try {
      const r = await Promise.race([
        rawExec(box, GUEST_PS_ARGV, { user: 'root' }),
        sleep(3000).then(() => undefined),
      ]);
      if (r?.code !== 0) return [];
      const rows = new TextDecoder()
        .decode(r.stdout)
        .split('\n')
        .slice(1)
        .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
        .filter((m): m is RegExpExecArray => m !== null);
      // Skip init and kernel threads (the listing leaves itself out).
      return rows
        .filter(
          ([, pid, ppid, args]) =>
            pid !== '1' && ppid !== '2' && pid !== '2' && args && !args.startsWith('['),
        )
        .map(([, , , args]) => (args ?? '').trim())
        .filter((a) => !a.includes('smolvm') && a !== '')
        .slice(0, 20);
    } catch {
      return [];
    }
  };

  // ---- Transitions -------------------------------------------------------------------

  const freshName = () => {
    const taken = new Set([...boxes.values()].map((b) => b.rec.runtimeName));
    for (;;) {
      const n = `aa-${ownerId}-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      if (!taken.has(n)) return n;
    }
  };

  /** Fresh boot from disk with `needs`; records them as the last fresh start. */
  const bootFromDisk = async (box: Box, needs: SandboxNeeds, notice?: SandboxNotice) => {
    const spec = await specOf(box, needs);
    try {
      await runtime.restartFromDisk(box.rec.runtimeName, spec);
    } catch (err) {
      markBroken(box, err);
      throw new SandboxError('broken', `The sandbox couldn't be started: ${errText(err)}`);
    }
    box.rec.mounts = needs.mounts;
    box.rec.network = needs.network;
    box.rec.memoryMb = spec.memoryMb;
    box.rec.cpus = spec.cpus;
    box.rec.error = null;
    box.rec.clearFailed = false;
    box.vmMissing = false;
    if (notice) {
      box.rec.notice = notice;
      box.noticeUndelivered = true;
    }
    setState(box, 'running');
  };

  /** Applies network additions live where the runtime can; the rest waits (step 6). */
  const tryLiveNetwork = async (box: Box) => {
    const have = sortedHosts(box.rec.network);
    const want = sortedHosts(box.desired.network);
    const removed = have.filter((h) => !want.includes(h));
    const added = want.filter((h) => !have.includes(h));
    // A VM started with no allowlist can't get one live; removals aren't reliable live.
    if (added.length === 0 || removed.length > 0 || have.length === 0) return;
    if (await runtime.addAllowedHosts(box.rec.runtimeName, added)) {
      box.rec.network = box.desired.network;
      save(box);
    }
  };

  const doEnsure = async (agentId: AgentId, needs: SandboxNeeds): Promise<SandboxHandle> => {
    if (closed) throw new SandboxError('runtime', 'The sandbox manager is shutting down');
    await checkMounts(needs.mounts);
    checkNetwork(needs.network);
    let box = boxes.get(agentId);
    // Anything that boots from the image checks it first, before any record changes.
    if (!box || ['stopped', 'broken', 'deleted'].includes(box.rec.state))
      await runtime.checkImage();

    if (!box || box.rec.state === 'deleted') {
      const notice = box ? clearNoticeOf(box) : undefined;
      const now = Date.now();
      const created: Box = newBox(agentId, {
        agentId,
        runtime: runtime.kind,
        runtimeName: freshName(),
        state: 'starting',
        stateChangedAt: now,
        imageDigest: null,
        memoryMb: needs.memoryMb ?? DEFAULT_MEMORY_MB,
        cpus: needs.cpus ?? DEFAULT_CPUS,
        mounts: needs.mounts,
        network: needs.network,
        activity: 'active',
        lastActiveAt: now,
        lastUsedAt: null,
        pausedAt: null,
        awaitingUserUntil: null,
        lastToolCallId: null,
        notice: notice ?? null,
        clearNoticePending: notice !== undefined,
        clearFailed: false,
        diskBytes: 0,
        error: null,
        pausedProcesses: [],
        runningToolCalls: [],
      });
      await withSlot(agentId, () => {
        const usedAt = pendingUse.get(agentId);
        if (usedAt !== undefined) created.rec.lastUsedAt = Math.max(usedAt, Date.now());
        boxes.set(agentId, created);
        setState(created, 'starting');
        pendingUse.delete(agentId);
      });
      box = created;
      try {
        await runtime.create(box.rec.runtimeName, await specOf(box, needs));
      } catch (err) {
        if (notice) await doDestroy(box, notice).catch(() => undefined);
        else markBroken(box, err);
        throw new SandboxError('runtime', `The sandbox couldn't be created: ${errText(err)}`);
      }
      setState(box, 'running');
    } else {
      const b = box;
      const changed =
        sortedMounts(b.rec.mounts) !== sortedMounts(needs.mounts) ||
        !sameNetwork(b.rec.network, needs.network);
      switch (b.rec.state) {
        case 'running':
          break;
        case 'paused': {
          await withSlot(agentId, () => {
            setState(b, 'resuming');
          });
          try {
            await runtime.resume(b.rec.runtimeName);
            setState(b, 'running');
          } catch {
            // SR7: the saved live state is unusable. Start fresh from the VM's disk.
            const lost = b.rec.pausedProcesses;
            b.rec.pausedProcesses = [];
            await bootFromDisk(
              b,
              { ...needs, mounts: b.rec.mounts, network: b.rec.network },
              coldStartNotice(lost),
            );
          }
          break;
        }
        case 'stopped':
        case 'broken': {
          const wasBroken = b.rec.state === 'broken';
          await withSlot(agentId, () => {
            setState(b, 'starting');
          });
          if (wasBroken || changed || b.vmMissing) {
            await bootFromDisk(b, needs, wasBroken ? coldStartNotice([]) : undefined);
          } else {
            try {
              await runtime.start(b.rec.runtimeName);
              setState(b, 'running');
            } catch {
              await bootFromDisk(b, needs);
            }
          }
          break;
        }
        default:
          // Only reachable if a transition was cut off; the queue normally prevents it.
          throw new SandboxError('busy', `Sandbox is ${b.rec.state}`);
      }
    }

    box.desired = { mounts: needs.mounts, network: needs.network };
    if (!sameNetwork(box.rec.network, box.desired.network)) await tryLiveNetwork(box);
    box.rec.lastActiveAt = Date.now();
    save(box);
    emit(statusOf(box));
    schedule(box);
    return makeHandle(box);
  };

  const doStop = async (box: Box, notice?: SandboxNotice) => {
    const wasRunning = box.rec.state === 'running';
    clearTimer(box);
    setState(box, 'stopping');
    await waitForDrain(box);
    // A paused VM was already trimmed before its snapshot.
    if (wasRunning) await refreshDisk(box, true).catch(() => undefined);
    try {
      await runtime.stop(box.rec.runtimeName);
    } catch (err) {
      markBroken(box, err);
      throw new SandboxError('runtime', `The sandbox couldn't be stopped: ${errText(err)}`);
    }
    if (notice) {
      box.rec.notice = notice;
      box.noticeUndelivered = true;
    }
    box.rec.pausedProcesses = [];
    await refreshDisk(box).catch(() => undefined); // report the size after dropping live state
    setState(box, 'stopped');
    schedule(box);
  };

  const doPause = async (box: Box, reason: PauseReason) => {
    if (box.running.size > 0 && (reason === 'idle' || reason === 'capacity')) {
      if (reason === 'idle') schedule(box);
      return;
    }
    clearTimer(box);
    setState(box, 'pausing');
    await waitForDrain(box);
    await refreshDisk(box, true).catch(() => undefined);
    // SR8: a pause writes up to the VM's memory to disk. If that won't fit, stop instead.
    const need = box.rec.memoryMb * MIB * 1.2 + config.minFreeHostDiskGb * GIB;
    const free = await freeDisk(runtimeDir).catch(() => Number.POSITIVE_INFINITY);
    if (free < need) {
      await doStop(box, lowDiskNotice());
      return;
    }
    box.rec.pausedProcesses = await guestProcesses(box);
    try {
      await runtime.pause(box.rec.runtimeName);
    } catch (err) {
      const now = (await runtime.list()).find((v) => v.name === box.rec.runtimeName)?.state;
      if (now === 'running') {
        setState(box, 'running');
        schedule(box, FAILED_TIMER_RETRY_MS);
      } else markBroken(box, err);
      if (reason === 'user' || reason === 'shutdown')
        throw new SandboxError('runtime', `The sandbox couldn't be paused: ${errText(err)}`);
      return;
    }
    await refreshDisk(box).catch(() => undefined); // include the snapshot
    setState(box, 'paused');
    schedule(box);
  };

  const doDestroy = async (box: Box, notice?: SandboxNotice) => {
    clearTimer(box);
    if (box.rec.state !== 'deleted') {
      // Keep the reason in the deleting row so reboot can finish an interrupted clear-away.
      box.rec.notice = notice ?? null;
      setState(box, 'deleting');
      killAll(box, 'killed');
      await waitForDrain(box);
      try {
        await runtime.remove(box.rec.runtimeName);
      } catch (err) {
        if (notice) retryClear(box, err);
        throw err;
      }
    }
    box.rec.diskBytes = 0;
    box.rec.lastUsedAt = null;
    box.rec.notice = notice ?? null;
    box.rec.clearNoticePending = false;
    box.rec.clearFailed = false;
    box.clearRetry = undefined;
    box.failedChecks = 0;
    if (notice) {
      box.rec.mounts = [];
      box.rec.network = { allow: [] };
      box.desired = { mounts: box.rec.mounts, network: box.rec.network };
      box.rec.pausedProcesses = [];
      box.rec.error = null;
      setState(box, 'deleted');
    } else {
      records.remove(box.agentId);
      boxes.delete(box.agentId);
      emit({ ...statusOf(box), state: 'deleted' });
    }
  };

  const retryClear = (box: Box, err: unknown) => {
    const failures = box.clearRetry?.failures ?? 0;
    const delay = CLEAR_RETRY_DELAYS_MS[failures];
    if (delay === undefined) {
      // Persist the failure so the next boot does not start another round of retries.
      box.rec.clearFailed = true;
      box.rec.notice = null;
      box.rec.clearNoticePending = false;
      box.clearRetry = undefined;
      markBroken(box, err);
      return;
    }
    box.clearRetry = { failures: failures + 1, at: Date.now() + delay };
    schedule(box);
  };

  const runTimers = async (box: Box) => {
    if (closed || boxes.get(box.agentId) !== box) return;
    const now = Date.now();
    if (box.running.size > 0) schedule(box);
    else if (clearDueAt(box) <= now) await doDestroy(box, clearedNotice());
    else if (stopDueAt(box) <= now) await doStop(box);
    else if (idleDueAt(box) <= now) await doPause(box, 'idle');
    else schedule(box);
  };

  const settle = async (name: string) => {
    try {
      await runtime.resume(name);
    } catch {
      await runtime.stop(name).catch(() => undefined);
    }
    return (await runtime.list()).find((v) => v.name === name)?.state;
  };

  const manager: RealSandboxManager = {
    runtime,
    runtimeNameOf: (agentId) => {
      const box = boxes.get(agentId);
      if (box?.rec.state !== 'deleted') return box?.rec.runtimeName;
    },
    interruptedAtBoot: () => [...interrupted],
    hostWarnings: () => [...warnings],

    ensureRunning: (agentId, needs) => serial(agentId, () => doEnsure(agentId, needs)),

    noteActivity(agentId, activity: AgentActivity) {
      if (closed) return;
      try {
        const box = boxes.get(agentId);
        if (!box || box.rec.state === 'deleting' || box.rec.state === 'deleted') return;
        const now = Date.now();
        box.rec.activity = activity;
        box.rec.lastActiveAt = now;
        box.rec.awaitingUserUntil =
          activity === 'awaiting-user' ? now + config.awaitingUserKeepAliveMs : null;
        save(box);
        schedule(box);
      } catch {
        // never throws
      }
    },

    noteUse(agentId, at) {
      if (closed || !Number.isFinite(at)) return;
      try {
        const box = boxes.get(agentId);
        if (!box || box.rec.state === 'deleting' || box.rec.state === 'deleted') {
          pendingUse.set(agentId, Math.max(at, pendingUse.get(agentId) ?? at));
          return;
        }
        box.rec.lastUsedAt = Math.max(at, box.rec.lastUsedAt ?? at);
        save(box);
        schedule(box);
        emit(statusOf(box));
      } catch {
        // never throws
      }
    },

    diskHeadroom: (agentId) =>
      serial(agentId, async () => {
        const box = boxes.get(agentId);
        if (box?.rec.state !== 'running')
          throw new SandboxError('busy', 'The sandbox is not running');
        const ownBytes = await refreshDisk(box, true);
        const others = [...boxes.values()].filter((b) => b !== box && b.rec.state !== 'deleted');
        // Other running sandboxes may have grown since the last time we saved their sizes.
        const [df, otherBytes] = await Promise.all([
          rawExec(box, ['df', '-B1', '--output=avail', AGENT_HOME], {
            user: 'root',
            timeoutMs: DISK_PROBE_TIMEOUT_MS,
          }),
          Promise.all(others.map((b) => runtime.diskUsage(b.rec.runtimeName))),
        ]);
        const guestFree = Number(new TextDecoder().decode(df.stdout).trim().split('\n')[1]);
        if (df.code !== 0 || !Number.isSafeInteger(guestFree) || guestFree < 0)
          throw new SandboxError('runtime', "Couldn't measure free space inside Alex's computer");
        const used = otherBytes.reduce((total, bytes) => total + bytes, ownBytes);
        return Math.max(0, Math.min(config.totalDiskLimitGb * GIB - used, guestFree));
      }),

    pause: (agentId, reason: PauseReason) =>
      serial(agentId, async () => {
        const box = boxes.get(agentId);
        if (box?.rec.state === 'running') await doPause(box, reason);
      }),

    stop: (agentId) =>
      serial(agentId, async () => {
        const box = boxes.get(agentId);
        if (!box || ['stopped', 'deleting', 'deleted'].includes(box.rec.state)) return;
        await doStop(box);
      }),

    destroy: (agentId) =>
      serial(agentId, async () => {
        const box = boxes.get(agentId);
        pendingUse.delete(agentId);
        if (box) await doDestroy(box);
      }),

    // (G5): only on your click; never while a step runs.
    reset: (agentId) => {
      const now = boxes.get(agentId);
      if (!now || now.rec.state === 'deleting' || now.rec.state === 'deleted')
        return Promise.reject(new SandboxError('not_found', 'No sandbox for this agent'));
      if (now.running.size > 0)
        return Promise.reject(new SandboxError('busy', 'Stop the running step first'));
      return serial(agentId, async () => {
        if (closed) throw new SandboxError('runtime', 'The sandbox manager is shutting down');
        const box = boxes.get(agentId);
        if (!box || box.rec.state === 'deleting' || box.rec.state === 'deleted')
          throw new SandboxError('not_found', 'No sandbox for this agent');
        if (box.running.size > 0) throw new SandboxError('busy', 'Stop the running step first');
        await runtime.checkImage();
        const start = () => {
          clearTimer(box);
          setState(box, 'starting');
        };
        if (box.rec.state === 'running') start();
        else await withSlot(agentId, start);
        // The latest folders and sites: a reset is a fresh start.
        const needs: SandboxNeeds = {
          mounts: box.desired.mounts,
          network: box.desired.network,
          memoryMb: box.rec.memoryMb,
          cpus: box.rec.cpus,
        };
        try {
          await runtime.reset(box.rec.runtimeName, await specOf(box, needs));
        } catch (err) {
          markBroken(box, err);
          throw new SandboxError('broken', `The sandbox couldn't be reset: ${errText(err)}`);
        }
        log('sandbox: reset by the user', { agentId });
        box.rec.mounts = needs.mounts;
        box.rec.network = needs.network;
        box.rec.error = null;
        box.rec.clearFailed = false;
        box.rec.pausedProcesses = [];
        box.vmMissing = false;
        box.failedChecks = 0;
        box.rec.notice = resetNotice();
        box.noticeUndelivered = true;
        box.generation++;
        box.rec.lastActiveAt = Date.now();
        setState(box, 'running');
        await refreshDisk(box).catch(() => undefined);
        schedule(box);
      });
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

    // An operation cut off by a crash can leave smolvm in between (e.g. `pausing`, with
    // the VM still alive). `resume` brings it back to running with its live state; if
    // that fails, `stop` keeps its disk. Then ask the runtime again.
    reconcileOnBoot: async (): Promise<ReconcileReport> => {
      const report: ReconcileReport = { adopted: [], removedOrphans: [], broken: [] };
      const ownership = { ownerId, recordedNames: records.all().map((r) => r.runtimeName) };
      const vms = new Map((await runtime.list()).map((v) => [v.name, v.state]));
      for (const box of [...boxes.values()]) {
        if (box.rec.state === 'deleted') continue;
        for (const toolCallId of box.rec.runningToolCalls)
          interrupted.push({ agentId: box.agentId, toolCallId });
        box.rec.runningToolCalls = [];
        save(box);
        const name = box.rec.runtimeName;
        let vm = vms.get(name);
        vms.delete(name);
        const to = (state: StoredState) => {
          if (box.rec.state !== state) setState(box, state);
        };
        try {
          if (box.rec.state === 'deleting') {
            await doDestroy(box, clearNoticeOf(box));
            continue;
          }
          if (vm === 'other') vm = await settle(name);
          switch (box.rec.state) {
            case 'starting':
            case 'resuming':
            case 'running':
            case 'pausing':
            case 'paused':
            case 'stopping':
            case 'stopped':
              if (vm === 'running') {
                // Commands from before the crash may still run: kill them (not re-run).
                await runtime.killStrayCommands(name);
                to('running');
              } else if (vm === 'paused') {
                // A crash during a pause can leave only the transition's timestamp.
                box.rec.pausedAt ??= box.rec.stateChangedAt;
                to('paused');
              } else if (vm === 'stopped') to('stopped');
              else if (vm === undefined) {
                if (box.rec.state === 'starting' && box.rec.diskBytes === 0) {
                  if (box.rec.clearNoticePending) await doDestroy(box, clearNoticeOf(box));
                  else {
                    records.remove(box.agentId);
                    boxes.delete(box.agentId);
                  }
                  continue;
                }
                box.vmMissing = true;
                to('stopped');
              } else {
                markBroken(box, new Error(`runtime reports ${vm}`));
                report.broken.push(box.agentId);
                continue;
              }
              break;
            case 'broken':
              report.broken.push(box.agentId);
              continue;
          }
          report.adopted.push(box.agentId);
        } catch (err) {
          if (box.rec.state !== 'deleting') markBroken(box, err);
          report.broken.push(box.agentId);
        }
      }
      let unownedVms = 0;
      for (const name of vms.keys()) {
        if (!ownsVm(ownership, name)) {
          unownedVms++;
          continue;
        }
        await runtime.remove(name).catch(() => undefined);
        report.removedOrphans.push(name);
      }
      await runtime.sweepLeftovers(ownership).catch(() => []);
      // Catch up before the caller can resume any conversation. The same deadlines drive live timers.
      for (const box of boxes.values()) {
        try {
          await serial(box.agentId, () => runTimers(box));
        } catch (err) {
          log('sandbox: lifecycle timer failed', { agentId: box.agentId, error: errText(err) });
          if (!report.broken.includes(box.agentId)) report.broken.push(box.agentId);
        }
      }
      report.adopted = report.adopted.filter((id) => boxes.get(id)?.rec.state !== 'deleted');
      log('sandbox: runtime reconciled', { runtimeDir, unownedVms });
      return report;
    },

    close: async (opts) => {
      if (closed) return;
      closed = true;
      const drainMs = opts?.drainMs ?? 10_000;
      for (const b of boxes.values()) clearTimer(b);
      const live = [...boxes.values()].filter((b) => b.rec.state === 'running');
      await Promise.all(
        live.map(async (b) => {
          const deadline = new Promise<'late'>((r) => setTimeout(() => r('late'), drainMs));
          if ((await Promise.race([waitForDrain(b), deadline])) === 'late') killAll(b, 'killed');
          await manager.pause(b.agentId, 'shutdown').catch(() => undefined);
        }),
      );
      await Promise.all([...queues.values()]);
      records.close();
    },
  };

  return manager;
}

/** Where the packaged smolvm lives. Set by the app (packaging is S6). */
export const defaultCliPath = () => {
  const p = process.env.ALEXAGENT_SMOLVM_CLI;
  if (!p)
    throw new SandboxError('runtime', 'No VM runtime configured (ALEXAGENT_SMOLVM_CLI is unset)');
  return p;
};

/** The real manager behind the shared factory signature. */
export const createSandboxManager: CreateSandboxManager = (deps) => createRealSandboxManager(deps);

/** The base image from the environment (the app sets these; packaging is S6). */
export const defaultBaseImage = (): BaseImage => {
  const path = process.env.ALEXAGENT_BASE_IMAGE;
  const sha256 = process.env.ALEXAGENT_BASE_IMAGE_SHA256;
  if (!path || !sha256)
    throw new SandboxError(
      'runtime',
      `No sandbox base image configured (ALEXAGENT_BASE_IMAGE and ALEXAGENT_BASE_IMAGE_SHA256). ${FETCH_IMAGE_HINT}`,
    );
  return { path, sha256, ref: process.env.ALEXAGENT_BASE_IMAGE_REF ?? path };
};
