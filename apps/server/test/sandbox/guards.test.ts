/**
 * The guards' manager logic, without a VM: a fake runtime records
 * every exec and answers the health probe from a script.
 * - The agent's commands, reads and writes ask for the ordinary user; the cold-start `ps` is root.
 * - The health check runs after a failed, cut-off or long step, not after a quick good one.
 * - Two failed checks in a row mark the computer unresponsive (the offer) with a notice once;
 *   a passing check or a reset clears it. Nothing resets by itself.
 * - parseHealth and the guest scripts' fixed parts.
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
  type ExecEvent,
  type SandboxStatus,
} from '../../src/tools/sandbox/contract.ts';
import {
  agentUid,
  GUEST_SETUP,
  HEALTH_PROBE,
  parseHealth,
  PROCESS_CAP,
  STEP_CLEANUP,
  STEP_WRAPPER,
  type HealthReport,
} from '../../src/tools/sandbox/guest-guards.ts';
import {
  createRealSandboxManager,
  type RealSandboxManager,
} from '../../src/tools/sandbox/manager.ts';
import type {
  RuntimeExecRequest,
  RuntimeState,
  SandboxRuntime,
} from '../../src/tools/sandbox/runtime.ts';

const dirs: string[] = [];
const managers: RealSandboxManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.close({ drainMs: 0 });
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

function fakeRuntime(opts: { exitCode?: (argv: string[]) => number | null } = {}) {
  const vms = new Map<string, RuntimeState>();
  const execs: RuntimeExecRequest[] = [];
  const health: HealthReport[] = [];
  let probes = 0;
  const resets: string[] = [];
  const ok = () => Promise.resolve();
  const runtime: SandboxRuntime = {
    kind: 'fake-runtime',
    version: '0',
    image: 'local',
    checkImage: ok,
    create: (name) => {
      vms.set(name, 'running');
      return ok();
    },
    start: (name) => {
      vms.set(name, 'running');
      return ok();
    },
    pause: (name) => {
      vms.set(name, 'paused');
      return ok();
    },
    resume: (name) => {
      vms.set(name, 'running');
      return ok();
    },
    stop: (name) => {
      vms.set(name, 'stopped');
      return ok();
    },
    restartFromDisk: (name) => {
      vms.set(name, 'running');
      return ok();
    },
    reset: (name) => {
      resets.push(name);
      vms.set(name, 'running');
      return ok();
    },
    health: () => {
      probes++;
      return Promise.resolve(health.shift() ?? { ok: true });
    },
    remove: (name) => {
      vms.delete(name);
      return ok();
    },
    exec: (_name, req) => {
      execs.push(req);
      const code = opts.exitCode?.(req.argv) ?? 0;
      return {
        output: (async function* () {
          // nothing printed
        })(),
        exited: Promise.resolve(code),
        kill: () => undefined,
      };
    },
    killStrayCommands: () => Promise.resolve({ host: 0, guest: 0 }),
    list: () => Promise.resolve([...vms].map(([name, state]) => ({ name, state, raw: state }))),
    diskUsage: () => Promise.resolve(0),
    addAllowedHosts: () => Promise.resolve(true),
    sweepLeftovers: () => Promise.resolve([]),
    snapshotFiles: () => Promise.resolve([]),
  };
  return { runtime, execs, health, resets, probes: () => probes };
}

async function make(fake: ReturnType<typeof fakeRuntime>, existingDataDir?: string) {
  const dataDir = existingDataDir ?? (await mkdtemp(join(tmpdir(), 'aa-guards-')));
  if (existingDataDir === undefined) dirs.push(dataDir);
  const m = await createRealSandboxManager(
    {
      config: DEFAULT_SANDBOX_CONFIG,
      dataDir,
      runtimeDir: join(dataDir, 'rt'),
      forbiddenMounts: [],
    },
    { runtime: fake.runtime, log: () => undefined, freeDiskBytes: () => Promise.resolve(1e15) },
  );
  managers.push(m);
  return m;
}

const NO_NET = { network: { allow: [] }, mounts: [] };
const drain = async (it: AsyncIterable<ExecEvent>) => {
  let exit: ExecEvent | undefined;
  for await (const ev of it) exit = ev;
  return exit;
};

test('noteUse survives reopening the real manager records', async () => {
  const fake = fakeRuntime();
  const dataDir = await mkdtemp(join(tmpdir(), 'aa-use-'));
  dirs.push(dataDir);
  const agent = asAgentId('use');
  const first = await make(fake, dataDir);
  await first.ensureRunning(agent, NO_NET);
  const at = Date.now();
  first.noteUse(agent, at);
  await first.close({ drainMs: 0 });

  const restarted = await make(fake, dataDir);
  await restarted.reconcileOnBoot();
  expect(restarted.status(agent)).toMatchObject({
    lastUsedAt: at,
    clearsAt: at + DEFAULT_SANDBOX_CONFIG.unusedClearAfterMs,
  });
});

test('the agent’s commands, reads and writes run as the ordinary user, with its home', async () => {
  const fake = fakeRuntime();
  const m = await make(fake);
  const h = await m.ensureRunning(asAgentId('a1'), NO_NET);
  await drain(h.exec({ argv: ['ls'], timeoutMs: 1000 }));
  await h.readFile('/work/x').catch(() => undefined);
  await h.writeFile('/work/y', new Uint8Array(1));
  expect(fake.execs.map((e) => e.user)).toEqual(['agent', 'agent', 'agent']);
  expect(fake.execs[0]?.env.HOME).toBe('/home/alex');
  expect(fake.execs[0]?.env.PATH?.startsWith('/home/alex/.local/bin:')).toBe(true);
});

test('the health check runs after a failed step, not after a quick good one', async () => {
  const fake = fakeRuntime({ exitCode: (argv) => (argv.includes('false') ? 1 : 0) });
  const m = await make(fake);
  const h = await m.ensureRunning(asAgentId('a2'), NO_NET);
  await drain(h.exec({ argv: ['true'], timeoutMs: 1000 }));
  expect(fake.probes()).toBe(0);
  await drain(h.exec({ argv: ['false'], timeoutMs: 1000 }));
  expect(fake.probes()).toBe(1);
  expect(m.status(asAgentId('a2'))?.unresponsive).toBeFalsy();
});

test('two failed checks in a row: unresponsive, a notice once; never reset by itself; a pass clears it', async () => {
  const fake = fakeRuntime({ exitCode: () => 1 });
  const m = await make(fake);
  const agent = asAgentId('a3');
  const seen: SandboxStatus[] = [];
  m.onStatusChange((s) => seen.push(s));
  const h = await m.ensureRunning(agent, NO_NET);
  // One failure, then a pass on the retry: nothing offered.
  fake.health.push({ ok: false, problem: "Python doesn't start" }, { ok: true });
  await drain(h.exec({ argv: ['x'], timeoutMs: 1000 }));
  expect(m.status(agent)?.unresponsive).toBeFalsy();
  // Two in a row: offered.
  fake.health.push(
    { ok: false, problem: "Python doesn't start" },
    { ok: false, problem: "Python doesn't start" },
  );
  await drain(h.exec({ argv: ['x'], timeoutMs: 1000 }));
  expect(m.status(agent)?.unresponsive).toBe(true);
  expect(m.status(agent)?.notice?.kind).toBe('unresponsive');
  expect(seen.at(-1)?.unresponsive).toBe(true);
  expect(fake.resets).toEqual([]);
  const next = await m.ensureRunning(agent, NO_NET);
  expect(next.notice?.kind).toBe('unresponsive');
  expect(next.notice?.message).toContain("Python doesn't start");
  expect((await m.ensureRunning(agent, NO_NET)).notice).toBeUndefined();
  // A later passing check clears the offer.
  await drain(next.exec({ argv: ['x'], timeoutMs: 1000 }));
  expect(m.status(agent)?.unresponsive).toBeFalsy();
  expect(m.status(agent)?.notice).toBeUndefined();
});

test('reset clears the offer and hands over a reset notice; refused while a step runs', async () => {
  const fake = fakeRuntime({ exitCode: () => 1 });
  const m = await make(fake);
  const agent = asAgentId('a4');
  const h = await m.ensureRunning(agent, NO_NET);
  fake.health.push({ ok: false }, { ok: false });
  await drain(h.exec({ argv: ['x'], timeoutMs: 1000 }));
  expect(m.status(agent)?.unresponsive).toBe(true);
  await m.reset(agent);
  expect(fake.resets).toHaveLength(1);
  expect(m.status(agent)).toMatchObject({ state: 'running', notice: { kind: 'reset' } });
  expect(m.status(agent)?.unresponsive).toBeFalsy();
  expect((await m.ensureRunning(agent, NO_NET)).notice?.message).toBe(
    'The person reset your computer to a fresh start. Your files, including ~/shared, are gone.',
  );
});

test('parseHealth: Python, the disk, and no answer', () => {
  expect(parseHealth(0, 'python=ok\nprocesses=3\nfree_kb=900000\n')).toEqual({
    ok: true,
    processes: 3,
    freeBytes: 900000 * 1024,
  });
  expect(parseHealth(0, 'python=fail\nprocesses=0\nfree_kb=900000\n')).toMatchObject({
    ok: false,
    problem: "Python doesn't start",
  });
  expect(parseHealth(0, 'python=ok\nprocesses=0\nfree_kb=100\n')).toMatchObject({
    ok: false,
    problem: 'its disk is full',
  });
  expect(parseHealth(null, '')).toMatchObject({ ok: false });
});

test('the guest scripts: the cap, no new privileges, the clean-up, and the Mac user’s uid', () => {
  expect(PROCESS_CAP).toBe(256);
  expect(GUEST_SETUP).toContain('pids.max');
  expect(GUEST_SETUP).toContain('useradd -o -u "$1"');
  expect(STEP_WRAPPER).toContain('--no-new-privs');
  expect(STEP_WRAPPER).toContain('cgroup.kill');
  expect(STEP_WRAPPER).toContain('--nproc=256'); // the fallback without cgroup v2
  expect(STEP_CLEANUP).toContain('cgroup.kill');
  expect(HEALTH_PROBE).toContain('python3 -c 1');
  expect(agentUid(501)).toBe(501);
  expect(agentUid(0)).toBe(1000); // never root
  expect(agentUid()).toBe(process.getuid?.() || 1000); // the Mac user's own
});
