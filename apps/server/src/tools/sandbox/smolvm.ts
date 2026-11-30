/**
 * SandboxRuntime on smolvm 1.34.1 (accepted 2026-11-12), driven through its CLI.
 *
 * "What the adapter must add", as built here:
 * 1. The CLI gets exactly HOME=<runtimeDir>, TMPDIR=<runtimeDir>/tmp/ and a fixed PATH.
 *    smolvm has no state-dir option on macOS, so HOME decides where everything goes.
 * 2. Socket budget: byteLength(runtimeDir) + 56 ≤ 103, checked when the runtime is created.
 * 3. Network: `--allow-host` per host; none = no network flag. Hosts can be *added* live
 *    to a VM started with an allowlist. Removing one live doesn't work (its resolved
 *    addresses stay allowed), so removals wait for a fresh start.
 * 4. Folders: `-v` at create. Changes apply at a fresh start (restartFromDisk).
 * 5. Exec: `machine exec --stream -- env -i K=V… argv`; cancel = kill the CLI child.
 * 6. Pause/resume: native (`machine pause` frees the VM's memory).
 * 7–8. State after a crash comes from `machine ls`; leftovers are swept.
 * Also: /tmp is a tmpfs mounted at every fresh boot, so it's live state (kept across a
 * pause, gone after a stop), and /work holds mounts.
 * Guards (G1 and G6): the agent's commands run as the ordinary user `alex` in
 * a per-step cgroup that is emptied when the step ends (guest-guards.ts). Root runs only the
 * runtime's own maintenance (boot setup, clean-up, the health probe, the cold-start `ps`).
 */
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SandboxError } from './contract.ts';
import { GUEST_PS_ARGV } from './guest-ps.ts';
import {
  agentUid,
  GUEST_SETUP,
  HEALTH_PROBE,
  parseHealth,
  STEP_CLEANUP,
  STEP_WRAPPER,
  type HealthReport,
} from './guest-guards.ts';
import { verifyBaseImage, type BaseImage } from './image.ts';
import { runProcess, spawnStreaming } from './process.ts';
import { ownsVm, type RuntimeState, type SandboxRuntime, type VmSpec } from './runtime.ts';

export const SMOLVM_PIN = {
  version: '1.34.1',
  url: 'https://github.com/smol-machines/smolvm/releases/download/v1.34.1/smolvm-1.34.1-darwin-arm64.tar.gz',
  sha256: '8ebda502e332c739fdfc13b059be982cca66da9253c5229b4586af02c92781d9',
  /** sha256 of the tarball's own checksums.txt, to verify an unpacked copy later. */
  checksumsSha256: 'ad2f28c662cf588c744b5231ad1cfca11add83fb53d03ae9cdba80bd141ada81',
} as const;

/** `<runtimeDir>/Library/Caches/smolvm/vms/<16 hex>/control.sock` is runtimeDir + 56 bytes. */
export const SMOLVM_SOCKET_OVERHEAD = 56;
/** macOS: 104 bytes including the terminating NUL. */
export const MAX_SOCKET_PATH = 103;

const PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
/** Disk files kept by restartFromDisk (the VM's own files; not live state). */
const DISK_FILES = [
  'storage.raw',
  'overlay.raw',
  'storage.formatted',
  'overlay.formatted',
  'storage.seed',
];

type CleanupMode = 'cgroup' | 'uid';

export interface SmolvmOptions {
  /** The `smolvm` wrapper script from the unpacked tarball. */
  cliPath: string;
  runtimeDir: string;
  /** Data-folder identity. Unmarked shared temp files are never swept. */
  ownerId?: string;
  /** The local, pinned base image (never a registry reference). */
  image: BaseImage;
  /** The uid the agent's user gets inside the VM. Default: the Mac user's (guest-guards.ts). */
  agentUid?: number;
  /** Exercise the no-cgroup cleanup path on the pinned guest (tests only). */
  forceUidCleanupForTest?: boolean;
}

/** Where the prepared ("packed") base image lives for a runtime folder. */
export const basePackPath = (runtimeDir: string, image: BaseImage): string =>
  join(runtimeDir, 'images', `${image.sha256}.smolmachine`);

export async function createSmolvmRuntime(
  opts: SmolvmOptions,
): Promise<SandboxRuntime & { prepare(): Promise<string> }> {
  const { cliPath, runtimeDir } = opts;
  const { image } = opts;
  const budget = Buffer.byteLength(runtimeDir) + SMOLVM_SOCKET_OVERHEAD;
  if (budget > MAX_SOCKET_PATH) {
    throw new SandboxError(
      'runtime',
      `The sandbox folder path is too long (${runtimeDir}): its sockets would be ${String(budget)} bytes, over macOS's ${String(MAX_SOCKET_PATH)}. Use a shorter runtimeDir.`,
    );
  }
  try {
    await stat(cliPath);
  } catch {
    throw new SandboxError('runtime', `smolvm isn't installed at ${cliPath}`);
  }
  if (opts.ownerId && !/^[0-9a-f]{12}$/.test(opts.ownerId))
    throw new SandboxError('runtime', 'Invalid sandbox owner id');
  const tmp = join(runtimeDir, opts.ownerId ? `tmp-${opts.ownerId}` : 'tmp');
  const rescueRoot = join(runtimeDir, 'rescue');
  const vmsDir = join(runtimeDir, 'Library', 'Caches', 'smolvm', 'vms');
  await mkdir(tmp, { recursive: true });
  const env = { HOME: runtimeDir, TMPDIR: `${tmp}/`, PATH };

  const cli = (args: string[], timeoutMs = 120_000, stdin?: Uint8Array) =>
    runProcess([cliPath, ...args], env, { timeoutMs, ...(stdin ? { stdin } : {}) });
  const must = async (args: string[], timeoutMs?: number) => {
    const r = await cli(args, timeoutMs);
    if (r.code !== 0) {
      throw new SandboxError(
        'runtime',
        `smolvm ${args.slice(0, 2).join(' ')} failed: ${(r.stderr || new TextDecoder().decode(r.stdout)).trim().slice(0, 400)}`,
      );
    }
    return r;
  };
  const dataDir = async (name: string) => {
    const r = await cli(['machine', 'data-dir', '--name', name]);
    return r.code === 0 ? new TextDecoder().decode(r.stdout).trim() : undefined;
  };
  // The base image goes archive → pack (once per runtime folder) → machines. A machine
  // made straight from a local archive can't pause (smolvm: "the initial portable
  // checkpoint profile does not support host-backed image layers"); one made from a
  // pack can. Packing is local: no registry is contacted.
  const imagesDir = join(runtimeDir, 'images');
  const packPath = basePackPath(runtimeDir, image);
  let packing: Promise<string> | undefined;
  const ensurePack = (): Promise<string> => {
    packing ??= (async () => {
      await verifyBaseImage(image);
      try {
        await stat(packPath);
        return packPath;
      } catch {
        // not built yet
      }
      const build = join(
        imagesDir,
        `.build-${opts.ownerId ?? 'unowned'}-${String(process.pid)}-${crypto.randomUUID()}`,
      );
      await mkdir(build, { recursive: true });
      try {
        const out = join(build, 'base');
        await must(['pack', 'create', '--image', image.path, '--no-sign', '-o', out], 600_000);
        await rename(`${out}.smolmachine`, packPath);
      } finally {
        await rm(build, { recursive: true, force: true });
      }
      return packPath;
    })().catch((err: unknown) => {
      packing = undefined;
      throw err;
    });
    return packing;
  };

  const createArgs = (name: string, spec: VmSpec, pack: string) => {
    const args = ['machine', 'create', '--name', name, '--from', pack];
    args.push('--mem', String(spec.memoryMb), '--cpus', String(spec.cpus));
    for (const h of spec.allow) args.push('--allow-host', h);
    for (const m of spec.mounts)
      args.push('-v', `${m.hostPath}:${m.guestPath}${m.readOnly ? ':ro' : ''}`);
    return args;
  };
  const boot = async (name: string) => {
    ready.delete(name);
    await must(['machine', 'start', '--name', name], 120_000);
    await ensureGuest(name);
  };
  const state = async (name: string) => (await runtime.list()).find((v) => v.name === name)?.state;

  // G1: the user, its home and the step cgroup, made by root. At every boot, and once per app run
  // before the first agent command (a VM paused or running from before this app started).
  const uid = String(opts.agentUid ?? agentUid());
  const ready = new Map<string, Promise<CleanupMode>>();
  const uidExecs = new Map<string, Promise<void>>();
  const setUp = async (name: string) => {
    const r = await cli([
      'machine',
      'exec',
      '--name',
      name,
      '--',
      'sh',
      '-c',
      GUEST_SETUP,
      'sh',
      uid,
    ]);
    const mode = new TextDecoder().decode(r.stdout).trim().split('\n').at(-1);
    if (r.code !== 0 || (mode !== 'cgroup' && mode !== 'uid'))
      throw new SandboxError(
        'runtime',
        `preparing the sandbox failed: ${(r.stderr || new TextDecoder().decode(r.stdout)).trim().slice(0, 400)}`,
      );
    return opts.forceUidCleanupForTest ? 'uid' : mode;
  };
  const ensureGuest = (name: string): Promise<CleanupMode> => {
    let p = ready.get(name);
    if (!p) {
      p = setUp(name).catch((err: unknown) => {
        ready.delete(name);
        throw err;
      });
      ready.set(name, p);
    }
    return p;
  };
  let stepSeq = 0;
  const stepId = () =>
    `s${String(process.pid)}-${String(++stepSeq)}-${crypto.randomUUID().slice(0, 8)}`;

  const runtime: SandboxRuntime & { prepare(): Promise<string> } = {
    kind: 'smolvm',
    version: SMOLVM_PIN.version,
    image: image.ref,
    checkImage: () => verifyBaseImage(image),
    /** Setup step 3: check the image and pack it once, before any conversation needs it. */
    prepare: () => ensurePack(),

    async create(name, spec) {
      const pack = await ensurePack();
      await must(createArgs(name, spec, pack));
      await boot(name);
    },
    start: (name) => boot(name),
    async pause(name) {
      await must(['machine', 'pause', '--name', name]);
    },
    async resume(name) {
      await must(['machine', 'resume', '--name', name]);
    },
    async stop(name) {
      ready.delete(name);
      const s = await state(name);
      if (s === 'stopped' || s === undefined) return;
      // smolvm refuses to stop a paused machine ("has saved execution"): wake it first.
      if (s === 'paused') await must(['machine', 'resume', '--name', name]);
      await must(['machine', 'stop', '--name', name]);
    },

    async restartFromDisk(name, spec) {
      const pack = await ensurePack(); // before anything is removed
      // smolvm can't drop saved execution or change mounts in place, so: keep the disk
      // images (APFS clones, so nearly free), recreate the machine, put them back, boot.
      const dir = await dataDir(name);
      const keep = join(rescueRoot, name);
      await rm(keep, { recursive: true, force: true });
      await mkdir(keep, { recursive: true });
      const kept: string[] = [];
      if (dir) {
        for (const f of DISK_FILES) {
          const r = await runProcess(['/bin/cp', '-c', join(dir, f), join(keep, f)], { PATH });
          if (r.code === 0) kept.push(f);
        }
      }
      await runtime.remove(name);
      await must(createArgs(name, spec, pack));
      const fresh = await dataDir(name);
      // Both disks are needed; the marker files vary (pack-based machines have no storage.seed).
      if (fresh && kept.includes('storage.raw') && kept.includes('overlay.raw')) {
        await mkdir(fresh, { recursive: true });
        for (const f of kept) await rename(join(keep, f), join(fresh, f));
      }
      await rm(keep, { recursive: true, force: true });
      await boot(name);
    },

    async reset(name, spec) {
      const pack = await ensurePack(); // before anything is removed
      await runtime.remove(name);
      await must(createArgs(name, spec, pack));
      await boot(name);
    },

    async health(name, timeoutMs): Promise<HealthReport> {
      const r = await cli(
        ['machine', 'exec', '--name', name, '--', 'sh', '-c', HEALTH_PROBE, 'sh', uid],
        timeoutMs,
      ).catch(() => undefined);
      return parseHealth(r?.code ?? null, r ? new TextDecoder().decode(r.stdout) : '');
    },

    async remove(name) {
      ready.delete(name);
      const r = await cli(['machine', 'delete', '--name', name, '--force']);
      const err = r.stderr.toLowerCase();
      if (r.code !== 0 && !err.includes('not found')) {
        throw new SandboxError('runtime', `smolvm delete failed: ${r.stderr.trim()}`);
      }
      await removeLocks(name);
    },

    exec(name, req) {
      const kv = Object.entries(req.env).map(([k, v]) => `${k}=${v}`);
      const argv = [cliPath, 'machine', 'exec', '--stream'];
      if (req.stdin) argv.push('-i');
      argv.push('--name', name, '-w', req.cwd, '--');
      const command = ['env', '-i', ...kv, ...req.argv];
      if (req.user === 'root') {
        const p = spawnStreaming([...argv, ...command], env, req.stdin);
        return { output: p.output, exited: p.exited, kill: () => p.kill(1000) };
      }
      // G1 + G6: as `alex`, in its own step group, emptied when the command ends.
      const step = stepId();
      const cut = { killed: false };
      let p: ReturnType<typeof spawnStreaming> | undefined;
      let releaseUid: (() => void) | undefined;
      let endWait!: () => void;
      const cancelled = new Promise<undefined>((resolve) => {
        endWait = () => resolve(undefined);
      });
      const started = (async () => {
        const mode = await Promise.race([ensureGuest(name), cancelled]);
        if (!mode) return undefined;
        if (mode === 'uid') {
          // UID cleanup kills every alex process. Hold the slot through host-side cleanup too.
          const previous = uidExecs.get(name);
          const done = new Promise<void>((resolve) => {
            releaseUid = resolve;
          });
          const tail = Promise.resolve(previous).then(() => done);
          uidExecs.set(name, tail);
          void tail.then(() => {
            if (uidExecs.get(name) === tail) uidExecs.delete(name);
          });
          await Promise.race([previous, cancelled]);
        }
        if (cut.killed) return undefined;
        p = spawnStreaming(
          [...argv, 'sh', '-c', STEP_WRAPPER, 'sh', step, uid, mode, ...command],
          env,
          req.stdin,
        );
        return { output: p.output, exited: p.exited, mode };
      })();
      const output = (async function* () {
        const proc = await started.catch((err: unknown) => {
          const text = `The sandbox isn't ready: ${err instanceof Error ? err.message : String(err)}\n`;
          return { output: [{ stream: 'stderr' as const, data: new TextEncoder().encode(text) }] };
        });
        if (proc) yield* proc.output;
      })();
      const exited = (async () => {
        try {
          const proc = await started.catch(() => undefined);
          if (!proc) return cut.killed ? null : 125;
          const code = await proc.exited;
          // Cut off from the Mac side: the wrapper may not have cleaned up, so do it here.
          if (code === null || cut.killed)
            await cli(
              [
                'machine',
                'exec',
                '--name',
                name,
                '--',
                'sh',
                '-c',
                STEP_CLEANUP,
                'sh',
                step,
                uid,
                proc.mode,
              ],
              10_000,
            ).catch(() => undefined);
          return code;
        } finally {
          releaseUid?.();
        }
      })();
      return {
        output,
        exited,
        kill: () => {
          cut.killed = true;
          endWait();
          p?.kill(1000);
        },
      };
    },

    async killStrayCommands(name) {
      // 1. Host: `smolvm-bin machine exec … --name <name>` processes not started by us.
      const bin = join(dirname(cliPath), 'smolvm-bin');
      const ps = await runProcess(['/bin/ps', '-axo', 'pid=,ppid=,command='], { PATH });
      let host = 0;
      for (const line of new TextDecoder().decode(ps.stdout).split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (!m) continue;
        const [, pid, ppid, command = ''] = m;
        if (Number(ppid) === process.pid) continue;
        if (!command.startsWith(`${bin} machine exec `)) continue;
        if (!command.includes(` --name ${name} `)) continue;
        try {
          process.kill(Number(pid), 'SIGKILL');
          host++;
        } catch {
          // already gone
        }
      }
      // 2. Guest: exec'd commands are the trees under PID 0 (detached ones are under PID 1).
      const list = await cli(['machine', 'exec', '--name', name, '--', ...GUEST_PS_ARGV]);
      if (list.code !== 0) return { host, guest: 0 };
      const rows = new TextDecoder()
        .decode(list.stdout)
        .split('\n')
        .map((l) => /^\s*(\d+)\s+(\d+)(\s|$)/.exec(l))
        .filter((r): r is RegExpExecArray => r !== null)
        .map((r) => ({ pid: Number(r[1]), ppid: Number(r[2]) }));
      const doomed = new Set(rows.filter((r) => r.ppid === 0 && r.pid !== 1).map((r) => r.pid));
      for (let grew = true; grew;) {
        grew = false;
        for (const r of rows) {
          if (doomed.has(r.ppid) && !doomed.has(r.pid)) {
            doomed.add(r.pid);
            grew = true;
          }
        }
      }
      if (doomed.size === 0) return { host, guest: 0 };
      const pids = [...doomed].map(String);
      // The shell's own kill: Debian slim has no /bin/kill (procps).
      await cli([
        'machine',
        'exec',
        '--name',
        name,
        '--',
        'sh',
        '-c',
        'kill -9 "$@" 2>/dev/null; true',
        'sh',
        ...pids,
      ]);
      return { host, guest: Math.max(0, doomed.size - 1) };
    },

    async list() {
      const r = await cli(['machine', 'ls', '--json']);
      const text = new TextDecoder().decode(r.stdout).trim();
      if (r.code !== 0 || !text.startsWith('[')) return [];
      const rows = JSON.parse(text) as { name: string; state: string }[];
      const map = (s: string): RuntimeState =>
        s === 'running' || s === 'paused' || s === 'stopped' ? s : 'other';
      return rows.map((v) => ({ name: v.name, state: map(v.state.toLowerCase()), raw: v.state }));
    },

    async diskUsage(name) {
      const dir = await dataDir(name);
      if (!dir) return 0;
      const r = await runProcess(['/usr/bin/du', '-sk', dir], { PATH });
      const kib = Number.parseInt(new TextDecoder().decode(r.stdout), 10);
      if (r.code !== 0 || !Number.isSafeInteger(kib) || kib < 0)
        throw new SandboxError('runtime', "Couldn't measure the sandbox disk on the Mac");
      return kib * 1024;
    },

    async addAllowedHosts(name, hosts) {
      if (hosts.length === 0) return true;
      const args = ['machine', 'update', '--name', name];
      for (const h of hosts) args.push('--allow-host', h);
      const r = await cli(args);
      return r.code === 0;
    },

    async sweepLeftovers(ownership) {
      const removed: string[] = [];
      if (!ownership) return removed;
      for (const f of await readdir(imagesDir).catch(() => [] as string[])) {
        const m = /^\.build-([0-9a-f]{12})-(\d+)-/.exec(f);
        if (m?.[1] === ownership.ownerId && m[2] && !pidAlive(Number(m[2]))) {
          await rm(join(imagesDir, f), { recursive: true, force: true });
          removed.push(join(imagesDir, f));
        }
      }
      const live = new Set((await runtime.list()).map((v) => v.name));
      for (const f of await readdir(vmsDir).catch(() => [] as string[])) {
        // `.<name>.fork-operation.pause-operation.lock`, left after delete (item 8).
        const m = /^\.(.+?)\..*\.lock$/.exec(f);
        if (m?.[1] && ownsVm(ownership, m[1]) && !live.has(m[1])) {
          await rm(join(vmsDir, f), { force: true });
          removed.push(join(vmsDir, f));
        }
      }
      // Old shared tmp files have no trustworthy owner. Only sweep our private TMPDIR.
      for (const f of opts.ownerId === ownership.ownerId
        ? await readdir(tmp).catch(() => [] as string[])
        : []) {
        const m = /^smolvm-guest-ram-(\d+)-/.exec(f);
        if (m && !pidAlive(Number(m[1]))) {
          await rm(join(tmp, f), { force: true });
          removed.push(join(tmp, f));
        }
      }
      for (const f of await readdir(rescueRoot).catch(() => [] as string[])) {
        if (!ownsVm(ownership, f)) continue;
        await rm(join(rescueRoot, f), { recursive: true, force: true });
        removed.push(join(rescueRoot, f));
      }
      return removed;
    },

    async snapshotFiles(name) {
      const dir = await dataDir(name);
      if (!dir) return [];
      return (await readdir(dir))
        .filter((f) => f.endsWith('.smolcheckpoint'))
        .map((f) => join(dir, f));
    },
  };

  async function removeLocks(name: string) {
    for (const f of await readdir(vmsDir).catch(() => [] as string[])) {
      if (f.startsWith(`.${name}.`) && f.endsWith('.lock'))
        await rm(join(vmsDir, f), { force: true });
    }
  }

  return runtime;
}

function pidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
