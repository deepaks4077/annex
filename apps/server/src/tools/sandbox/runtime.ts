/**
 * The VM runtime behind the SandboxManager. Internal to the
 * sandbox work: not part of the shared contract. One implementation: smolvm.ts.
 */
import type { MountSpec } from './contract.ts';
import type { HealthReport } from './guest-guards.ts';

export interface VmSpec {
  memoryMb: number;
  cpus: number;
  /** Allowed host names. Empty = no network. */
  allow: string[];
  mounts: MountSpec[];
}

export interface RuntimeExecRequest {
  argv: string[];
  cwd: string;
  /** The command gets exactly these variables. */
  env: Record<string, string>;
  stdin?: Uint8Array | ReadableStream<Uint8Array>;
  /**
   * Who runs it. `agent` (the default): the ordinary user `alex`, in its
   * own step group, cleaned up when it ends. `root`: only the manager's own maintenance commands.
   */
  user?: 'agent' | 'root';
}

export interface RuntimeProcess {
  readonly output: AsyncIterable<{ stream: 'stdout' | 'stderr'; data: Uint8Array }>;
  /** The command's exit code, or null if it was killed. */
  readonly exited: Promise<number | null>;
  /** Kills the command and its children inside the guest. */
  kill(): void;
}

export type RuntimeState = 'running' | 'paused' | 'stopped' | 'other';
export interface RuntimeVm {
  name: string;
  state: RuntimeState;
  /** The runtime's own word for the state (for diagnostics). */
  raw: string;
}

/** Names in our database also prove ownership of VMs made before owner-marked names. */
export interface RuntimeOwnership {
  ownerId: string;
  recordedNames: readonly string[];
}

export function ownsVm(scope: RuntimeOwnership, name: string): boolean {
  return (
    scope.recordedNames.includes(name) ||
    (name.startsWith(`aa-${scope.ownerId}-`) && /^aa-[0-9a-f]{12}-[0-9a-f]{12}$/.test(name))
  );
}

export interface SandboxRuntime {
  readonly kind: string;
  readonly version: string;
  readonly image: string;
  /** Fails with a plain `runtime` error if the base image is missing or damaged. */
  checkImage(): Promise<void>;
  /** Create and start a new VM, ready for exec. */
  create(name: string, spec: VmSpec): Promise<void>;
  /** Start a stopped VM (a fresh boot from its disk). */
  start(name: string): Promise<void>;
  /** Save live state to disk and free its memory. */
  pause(name: string): Promise<void>;
  resume(name: string): Promise<void>;
  /** Stop, keeping the VM's disk. Works from running or paused (live state is dropped). */
  stop(name: string): Promise<void>;
  /**
   * Fresh boot from the VM's disk with a new spec, dropping any saved live state. Used
   * after a failed resume (SR7) and when mounts or network changed. Leaves it running.
   */
  restartFromDisk(name: string, spec: VmSpec): Promise<void>;
  /**
   * Reset computer: a fresh VM from the image with `spec` (same mounts),
   * dropping the old disk, live state and snapshot. Leaves it running.
   */
  reset(name: string, spec: VmSpec): Promise<void>;
  /** The health probe, as root, within `timeoutMs`. Never throws. */
  health(name: string, timeoutMs: number): Promise<HealthReport>;
  /** Remove the VM, its disk and its snapshot. Idempotent. */
  remove(name: string): Promise<void>;
  exec(name: string, req: RuntimeExecRequest): RuntimeProcess;
  /**
   * After an app crash: kill commands still running from before (exec CLIs left on the
   * host, and the command trees inside the guest). Programs a command detached into the
   * background are left alone. Returns how many host and guest processes were killed.
   */
  killStrayCommands(name: string): Promise<{ host: number; guest: number }>;
  list(): Promise<RuntimeVm[]>;
  diskUsage(name: string): Promise<number>;
  /** Add hosts to a running VM's allowlist. False if this can't be done live. */
  addAllowedHosts(name: string, hosts: string[]): Promise<boolean>;
  /** Remove only proven-owned leftovers. Without ownership, leave everything alone. */
  sweepLeftovers(ownership?: RuntimeOwnership): Promise<string[]>;
  /** Test hook: the files holding a paused VM's saved live state. */
  snapshotFiles(name: string): Promise<string[]>;
}
