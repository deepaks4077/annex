/**
 * Thin CLI drivers for the two candidate runtimes, as the S0 probes use them.
 * This is test code, not the SandboxRuntime adapter (that's built after the ADR).
 */
import type { Subprocess } from 'bun';
import { join } from 'node:path';
import { PINS, RT_ROOT, RT_TMP, SCRATCH, cliPath, must, run, type RunResult } from './lib.ts';

export interface MountOpt {
  host: string;
  guest: string;
  ro: boolean;
}

/** `default` passes no network flags at all, to see what the runtime does on its own. */
export type NetOpt = { kind: 'default' } | { kind: 'none' } | { kind: 'allow'; hosts: string[] };

export interface VmSpec {
  memMb: number;
  cpus: number;
  net: NetOpt;
  mounts: MountOpt[];
  /** smolvm only: add --block-private on top of the allowlist. */
  blockPrivate?: boolean;
  /** microsandbox only: `--net-strict=false` (allow by resolved address, not by inspected name). */
  netStrict?: boolean;
}

export interface Driver {
  readonly runtime: 'smolvm' | 'microsandbox';
  readonly version: string;
  /** The runtime's state root (what the adapter would set to `runtimeDir`). */
  readonly home: string;
  /** A string in the command line of every host process this runtime starts. */
  readonly processNeedle: string;
  readonly env: Record<string, string>;
  cli(args: string[], timeoutMs?: number): Promise<RunResult>;
  /** Create and start; resolves once the VM accepts exec. */
  create(name: string, spec: VmSpec): Promise<RunResult>;
  exec(name: string, argv: string[], timeoutMs?: number): Promise<RunResult>;
  /** Exec as a child process the caller can kill (the cancel test). */
  spawnExec(name: string, argv: string[]): Subprocess<'ignore', 'pipe', 'pipe'>;
  pause(name: string): Promise<RunResult>;
  resume(name: string): Promise<RunResult>;
  remove(name: string): Promise<RunResult>;
  list(): Promise<{ name: string; state: string }[]>;
  /** Native: change the allowlist of a running (or paused) VM. Undefined = no such command. */
  allowHostLive?: (name: string, host: string) => Promise<RunResult>;
  /** Native: attach a folder to a running (or paused) VM. Undefined = no such command. */
  mountLive?: (name: string, m: MountOpt) => Promise<RunResult>;
}

const BASE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const IMAGE = 'alpine';

function pin(r: 'smolvm' | 'microsandbox') {
  const p = PINS.find((x) => x.runtime === r);
  if (!p) throw new Error(`no pin for ${r}`);
  return p;
}

export function smolvm(): Driver {
  const p = pin('smolvm');
  const bin = cliPath(p);
  const home = join(RT_ROOT, 's');
  // smolvm has no state-dir option on macOS (`--state-dir` is Linux only), so HOME
  // decides where machines, images and sockets go: $HOME/Library/{Application Support,Caches}/smolvm.
  const env = { HOME: home, TMPDIR: `${RT_TMP}/`, PATH: BASE_PATH };
  const cli = (args: string[], timeoutMs?: number) => run([bin, ...args], env, { timeoutMs });
  const vol = (m: MountOpt) => `${m.host}:${m.guest}${m.ro ? ':ro' : ''}`;
  return {
    runtime: 'smolvm',
    version: p.version,
    home,
    processNeedle: join(SCRATCH, 'dl', p.dir),
    env,
    cli,
    async create(name, spec) {
      const args = ['machine', 'create', '--name', name, '--image', IMAGE];
      args.push('--mem', String(spec.memMb), '--cpus', String(spec.cpus));
      if (spec.net.kind === 'allow') for (const h of spec.net.hosts) args.push('--allow-host', h);
      if (spec.blockPrivate) args.push('--block-private');
      for (const m of spec.mounts) args.push('-v', vol(m));
      const t0 = performance.now();
      const c = await must([bin, ...args], env);
      const s = await must([bin, 'machine', 'start', '--name', name], env, { timeoutMs: 60_000 });
      return { ...s, stdout: c.stdout + s.stdout, ms: Math.round(performance.now() - t0) };
    },
    exec: (name, argv, timeoutMs) =>
      cli(['machine', 'exec', '--name', name, '--', ...argv], timeoutMs),
    spawnExec: (name, argv) =>
      Bun.spawn([bin, 'machine', 'exec', '--name', name, '--', ...argv], {
        env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    pause: (name) => cli(['machine', 'pause', '--name', name]),
    resume: (name) => cli(['machine', 'resume', '--name', name]),
    remove: (name) => cli(['machine', 'delete', '--name', name, '--force']),
    async list() {
      const r = await cli(['machine', 'ls', '--json']);
      if (r.code !== 0 || !r.stdout.trim().startsWith('[')) return [];
      const rows = JSON.parse(r.stdout) as { name: string; state: string }[];
      return rows.map((x) => ({ name: x.name, state: x.state }));
    },
    allowHostLive: (name, host) => cli(['machine', 'update', '--name', name, '--allow-host', host]),
    mountLive: (name, m) => cli(['machine', 'mount', 'add', '--name', name, '-v', vol(m)]),
  };
}

export function microsandbox(): Driver {
  const p = pin('microsandbox');
  const bin = cliPath(p);
  const home = join(RT_ROOT, 'm');
  // MSB_HOME moves all state (db, images, run/ sockets). Without it, state goes to
  // $HOME/.microsandbox, and from a long HOME the socket path is over the 104-byte limit.
  const env = { HOME: home, MSB_HOME: home, TMPDIR: `${RT_TMP}/`, PATH: BASE_PATH };
  const cli = (args: string[], timeoutMs?: number) => run([bin, ...args], env, { timeoutMs });
  return {
    runtime: 'microsandbox',
    version: p.version,
    home,
    processNeedle: join(SCRATCH, 'dl', p.dir),
    env,
    cli,
    async create(name, spec) {
      const args = [
        'create',
        '--name',
        name,
        '-m',
        `${String(spec.memMb)}M`,
        '-c',
        String(spec.cpus),
      ];
      if (spec.net.kind === 'none') args.push('--no-net');
      if (spec.net.kind === 'allow') {
        args.push('--no-net');
        for (const h of spec.net.hosts) args.push('--net-rule', `allow@${h}`);
        if (spec.netStrict === false) args.push('--net-strict=false');
      }
      for (const m of spec.mounts) args.push('-v', `${m.host}:${m.guest}${m.ro ? ':ro' : ''}`);
      args.push(IMAGE);
      return must([bin, ...args], env, { timeoutMs: 60_000 });
    },
    exec: (name, argv, timeoutMs) => cli(['exec', '--no-tty', name, '--', ...argv], timeoutMs),
    spawnExec: (name, argv) =>
      Bun.spawn([bin, 'exec', '--no-tty', name, '--', ...argv], {
        env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    pause: (name) => cli(['pause', name]),
    resume: (name) => cli(['resume', name]),
    remove: (name) => cli(['remove', '--force', name]),
    async list() {
      const r = await cli(['ls', '--format', 'json']);
      if (r.code !== 0 || !r.stdout.trim().startsWith('[')) return [];
      const rows = JSON.parse(r.stdout) as { name: string; status: string }[];
      return rows.map((x) => ({ name: x.name, state: x.status }));
    },
    // No live network or mount change: `msb modify` covers cpu, memory, env, ports and
    // secrets only. Network and mounts can be replaced at `restore` (see probe.ts).
  };
}

/** microsandbox's memory-freeing pause: full snapshot, remove, restore under the same name. */
export const msbSnapshot = {
  async save(d: Driver, name: string) {
    return d.cli(['snapshot', 'create', 'p', '--sandbox', name, '--full', '--quiet'], 120_000);
  },
  async restore(d: Driver, name: string, extra: string[] = []) {
    return d.cli(['restore', '--name', name, '--quiet', ...extra, `${name}:p`], 120_000);
  },
  async drop(d: Driver, name: string) {
    return d.cli(['snapshot', 'remove', '--force', '--quiet', `${name}:p`]);
  },
};

export const drivers = { smolvm, microsandbox };
