/**
 * The SandboxManager contract shared by the app and the sandboxing work.
 *
 * Sources: (rev 2), invariants 6 and 14, D19, D21 and
 * This file is jointly owned: change it only with both sides agreeing, and keep
 * `test/contracts/sandbox-manager.contract.ts` in step with it.
 *
 * Key decisions encoded here:
 * - Sandboxes are keyed by **agent id** (D19). For now there is exactly one agent
 *   per conversation and at most one sandbox per agent (invariant 14).
 * - The manager never reads conversation tables. Everything it needs (folders to
 *   attach, network allowlist) arrives in `SandboxNeeds` from the caller.
 * - No VM runtime is named here. The sandboxing work picks one and hides it behind
 * `SandboxRuntime`.
 */

declare const agentIdBrand: unique symbol;
/** An agent id. Branded so a conversation id can't be passed by mistake. */
export type AgentId = string & { readonly [agentIdBrand]: true };
export const asAgentId = (id: string): AgentId => id as AgentId;

export type SandboxState =
  | 'none'
  | 'starting'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'resuming'
  | 'stopping'
  | 'stopped'
  | 'deleting'
  | 'deleted'
  | 'broken';

/**
 * The agent's activity, derived from its conversation ("Agent").
 * - `active`: never paused.
 * - `awaiting-user`: kept awake for `awaitingUserKeepAliveMs`, then may pause.
 * - `idle`: paused after `idlePauseAfterMs`.
 * - `finished`: stopped, then deleted after `finishedGracePeriodMs`.
 */
export type AgentActivity = 'active' | 'awaiting-user' | 'idle' | 'finished';

/** One folder to attach. Built by the ConversationService from its folder grants. */
export interface MountSpec {
  /** Absolute, symlink-resolved path on the Mac (normally a staging copy in STAGING_DIR, outside dataDir). */
  hostPath: string;
  /** Absolute path inside the sandbox, under `/work/`, e.g. `/work/Receipts`. */
  guestPath: string;
  readOnly: boolean;
}

export interface NetworkPolicy {
  /** Allowed host names (e.g. `pypi.org`, `*.wikipedia.org`). Empty = no network. */
  allow: string[];
}

export interface SandboxNeeds {
  /** Default 1024. */
  memoryMb?: number;
  /** Default 2. */
  cpus?: number;
  /**
   * If this differs from what a running or paused sandbox has, it applies at the
   * next fresh start (`pendingRestart.network`), unless the runtime can change it
   * live, in which case `pendingRestart.network` stays false.
   */
  network: NetworkPolicy;
  /**
   * Folders to attach. The manager re-checks each against the forbidden list
   * (`SandboxManagerDeps.forbiddenMounts` plus `dataDir` and `runtimeDir`) and
   * rejects the call with `mount_forbidden`. A changed list applies at the next
   * fresh start (`pendingRestart.mounts`).
   */
  mounts: MountSpec[];
}

export interface ExecRequest {
  argv: string[];
  /** Inside the sandbox. Default `/work`. */
  cwd?: string;
  /** Exactly the variables the command gets; nothing is inherited from the host. */
  env?: Record<string, string>;
  timeoutMs: number;
  stdin?: string;
  /** Aborting kills the command and its children inside the sandbox. */
  signal?: AbortSignal;
  /** For logs, `sandboxes.last_tool_call_id`, and matching cut-off commands at boot. */
  toolCallId?: string;
}

export type ExecEvent =
  | { type: 'stdout'; data: string }
  | { type: 'stderr'; data: string }
  /**
   * Always the last event. `signal` says why the command was killed:
   * `timeout` (timeoutMs), `aborted` (signal, or the consumer stopped iterating),
   * `killed` (destroy, or `close` after its drain deadline).
   */
  | { type: 'exit'; code: number | null; signal?: 'timeout' | 'aborted' | 'killed' };

/** Something the user and the model should be told, in plain language (SR7). */
export interface SandboxNotice {
  /**
   * `reset`: you reset the computer. `unresponsive`: the health check
   * after a step failed twice in a row, and Reset is offered.
   */
  kind: 'cold-start' | 'stopped-low-disk' | 'capacity-wait' | 'reset' | 'unresponsive';
  message: string;
  /** Best effort: commands seen running at the last pause, which are now gone. */
  lostProcesses?: string[];
}

/**
 * Valid only while the sandbox stays running. After it pauses, stops or is destroyed,
 * calls fail with `busy` or `not_found`. Callers get a fresh handle from
 * `ensureRunning` for each tool call and never cache one.
 */
export interface SandboxHandle {
  readonly agentId: AgentId;
  /**
   * Set only on the first handle after the event (e.g. a resume that fell back to a
   * cold start). The ToolRunner adds it to that tool call's result.
   */
  readonly notice?: SandboxNotice;
  /**
   * Runs a command. While any exec is in flight the sandbox is never paused,
   * stopped or snapshotted (invariant 12). If the consumer stops iterating early
   * (`break`/`return`), the command is killed as if aborted.
   */
  exec(req: ExecRequest): AsyncIterable<ExecEvent>;
  /** Fails with `no_such_file` if the path doesn't exist. */
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
}

export interface SandboxStatus {
  agentId: AgentId;
  state: SandboxState;
  /** Epoch ms. */
  lastActiveAt: number;
  activity: AgentActivity;
  diskBytes: number;
  /** What differs from the last fresh start and will apply at the next one. */
  pendingRestart: { mounts: boolean; network: boolean };
  /** The latest notice, for the UI. Also handed once to the next handle. */
  notice?: SandboxNotice;
  /**
   * The health check after a step failed twice in a row: the UI offers
   * Reset computer. Cleared by a passing check or a reset.
   */
  unresponsive?: boolean;
}

export interface ReconcileReport {
  /** Sandboxes found in both the records and the runtime, now in a known state. */
  adopted: AgentId[];
  /** Runtime leftovers with no record, removed. */
  removedOrphans: string[];
  /** Records whose sandbox couldn't be brought to a known state. */
  broken: AgentId[];
}

export type SandboxErrorCode =
  | 'not_found' // no such sandbox, or a stale handle
  | 'no_such_file'
  | 'broken'
  | 'capacity' // every slot busy for longer than capacityWaitTimeoutMs
  | 'disk_full'
  | 'mount_forbidden'
  | 'busy' // the sandbox isn't running (paused, stopping, ...)
  | 'runtime';

export class SandboxError extends Error {
  readonly code: SandboxErrorCode;
  constructor(code: SandboxErrorCode, message: string) {
    super(message);
    this.name = 'SandboxError';
    this.code = code;
  }
}

/** Owner-visible defaults (item 2). */
export interface SandboxManagerConfig {
  idlePauseAfterMs: number;
  awaitingUserKeepAliveMs: number;
  finishedGracePeriodMs: number;
  pausedToStoppedAfterMs: number;
  maxRunning: number;
  /** How long `ensureRunning` waits for a free slot before failing with `capacity`. */
  capacityWaitTimeoutMs: number;
  totalDiskLimitGb: number;
  minFreeHostDiskGb: number;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export const DEFAULT_SANDBOX_CONFIG: SandboxManagerConfig = {
  idlePauseAfterMs: 15 * MINUTE, // Q2
  awaitingUserKeepAliveMs: 15 * MINUTE, // SR14 [assumption]: same as the idle pause, never shorter
  finishedGracePeriodMs: 3 * DAY, // Q3
  pausedToStoppedAfterMs: 7 * DAY, // Q3
  maxRunning: 3, // the sandboxing slice [assumption]
  capacityWaitTimeoutMs: 60_000,
  totalDiskLimitGb: 10, // Q4, owner decision 2026-11-11
  minFreeHostDiskGb: 100, // owner decision 2026-11-12 (item 30): free space always left on the Mac
};

export interface SandboxManagerDeps {
  config: SandboxManagerConfig;
  /**
   * The app's data folder. The real manager keeps its records in `sandboxes.sqlite`
   * here (D21). It and everything inside it are always forbidden to mount.
   */
  dataDir: string;
  /** Short path for runtime state (macOS limits socket paths to 104 bytes). Always forbidden to mount. */
  runtimeDir: string;
  /** The Locked forbidden list (`~/.ssh`, keychains, cloud credentials, ...). */
  forbiddenMounts: string[];
}

/** One signature for the fake and the real manager, so a single setting picks either. */
export type CreateSandboxManager = (deps: SandboxManagerDeps) => Promise<SandboxManager>;

export type PauseReason = 'idle' | 'capacity' | 'user' | 'shutdown';

export interface SandboxManager {
  /**
   * Create, start or resume the agent's sandbox. Waits for any transition already
   * under way. If `maxRunning` sandboxes are running, pauses the longest-idle one
   * with no command running; if there is none, waits up to `capacityWaitTimeoutMs`,
   * then fails with `capacity`.
   */
  ensureRunning(agentId: AgentId, needs: SandboxNeeds): Promise<SandboxHandle>;
  /** Drives the idle, keep-alive and cleanup timers. Never throws; unknown agents are ignored. */
  noteActivity(agentId: AgentId, activity: AgentActivity): void;
  /**
   * `user` and `shutdown` wait for running commands to finish (invariant 12).
   * `idle` and `capacity` give up if a command is running (and `idle` re-arms its
   * timer). No-op if not running.
   */
  pause(agentId: AgentId, reason: PauseReason): Promise<void>;
  /** Waits for running commands, then keeps mounted files and drops live state. No-op if stopped. */
  stop(agentId: AgentId, reason: string): Promise<void>;
  /** Kills running commands (`killed`), removes the sandbox and its snapshot. Idempotent. */
  destroy(agentId: AgentId): Promise<void>;
  /**
   * Reset computer (G5): only ever on your click. Fails with `busy` while a
   * command runs and `not_found` for an unknown agent. Drops the computer's disk, live state and
   * snapshot and starts a fresh one from the image with the same folders: files in the mounts
   * (`/work/*`) are kept; the home folder, `/tmp` and anything installed are lost. The next handle
   * carries a `reset` notice. Leaves it running.
   */
  reset(agentId: AgentId): Promise<void>;
  status(agentId: AgentId): SandboxStatus | undefined;
  list(): SandboxStatus[];
  /** Called after every state change, including ones no caller asked for (idle, capacity). */
  onStatusChange(listener: (status: SandboxStatus) => void): () => void;
  /** Runs once at startup, before any conversation resumes. */
  reconcileOnBoot(): Promise<ReconcileReport>;
  /**
   * For app shutdown: waits up to `drainMs` (default 10 s) for running commands, kills
   * the rest (they're reported as interrupted), then pauses every running sandbox.
   */
  close(opts?: { drainMs?: number }): Promise<void>;
}
