/**
 * Real-VM checks from "Done when": 7 capacity, 8 quit and reopen,
 * 9 failed wake-up, 10 low disk, 11 crash tidy-up.
 * Opt-in: ALEXAGENT_REAL_VM=1 with the dev smolvm and base image. Skips otherwise.
 * Measured numbers are printed with a `[measure]` prefix.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
  SandboxError,
  type AgentId,
  type ExecEvent,
  type SandboxManagerConfig,
  type SandboxNeeds,
} from '../../src/tools/sandbox/contract.ts';
import {
  createRealSandboxManager,
  lockedForbiddenMounts,
  type RealSandboxManager,
} from '../../src/tools/sandbox/manager.ts';
import { runProcess } from '../../src/tools/sandbox/process.ts';
import {
  devBaseImage,
  devSmolvmCli,
  realVmDirs,
  realVmEnabled,
  removeAllVms,
  ROOT_COUNTER,
  rootSh,
} from './real-vm.ts';

const dec = new TextDecoder();
const enc = new TextEncoder();
const NO_NET: SandboxNeeds = { network: { allow: [] }, mounts: [] };
const newAgent = (): AgentId => asAgentId(crypto.randomUUID());
const measure = (what: string, value: number | string) => {
  console.log(`[measure] ${what}: ${String(value)}`);
};

async function collect(it: AsyncIterable<ExecEvent>) {
  let stdout = '';
  let exit: Extract<ExecEvent, { type: 'exit' }> | undefined;
  for await (const ev of it) {
    if (ev.type === 'stdout') stdout += ev.data;
    if (ev.type === 'exit') exit = ev;
  }
  return { stdout, exit };
}
const sh = (script: string, timeoutMs = 30_000) => ({ argv: ['sh', '-c', script], timeoutMs });
/** Every guest process's command line, one per line (Debian slim has no `ps`). */
const PROCS = 'for f in /proc/[0-9]*/cmdline; do tr "\\0" " " < "$f" 2>/dev/null; echo; done';
const count = async (m: RealSandboxManager, agent: AgentId) => {
  const h = await m.ensureRunning(agent, NO_NET);
  return Number(dec.decode(await h.readFile('/var/tmp/count')).trim());
};

if (!realVmEnabled()) {
  test.skip('real-VM recovery checks (set ALEXAGENT_REAL_VM=1)', () => undefined);
} else {
  describe('real VM: design.md §11.1 Done 7-11', () => {
    let dirs: Awaited<ReturnType<typeof realVmDirs>>;
    const managers: RealSandboxManager[] = [];
    const scratch: string[] = [];
    const children: (() => void)[] = [];

    beforeAll(async () => {
      dirs = await realVmDirs();
    });
    afterEach(async () => {
      for (const k of children.splice(0)) k();
      const last = managers.at(-1);
      for (const m of managers.splice(0)) await m.close({ drainMs: 0 });
      if (last) await removeAllVms(last.runtime);
      for (const d of scratch.splice(0)) await rm(d, { recursive: true, force: true });
    }, 120_000);
    afterAll(async () => {
      await dirs.remove();
    }, 120_000);

    const make = async (
      config: Partial<SandboxManagerConfig> = {},
      opts: { dataDir?: string; freeDiskBytes?: () => Promise<number> } = {},
    ) => {
      const dataDir = opts.dataDir ?? (await dirs.newDataDir());
      const m = await createRealSandboxManager(
        {
          config: { ...DEFAULT_SANDBOX_CONFIG, ...config },
          dataDir,
          runtimeDir: dirs.runtimeDir,
          forbiddenMounts: lockedForbiddenMounts(),
        },
        {
          cliPath: devSmolvmCli(),
          baseImage: devBaseImage(),
          ...(opts.freeDiskBytes ? { freeDiskBytes: opts.freeDiskBytes } : {}),
        },
      );
      managers.push(m);
      return { m, dataDir };
    };
    const scratchDir = async () => {
      const d = await mkdtemp(join(tmpdir(), 'alexagent-scratch-'));
      scratch.push(d);
      return d;
    };

    test('Done 7: with a limit of 3, the longest-idle is paused and a busy one never is; all busy waits, then capacity', async () => {
      const { m } = await make({ maxRunning: 3, capacityWaitTimeoutMs: 3_000 });
      const [a, b, c, d, e] = [newAgent(), newAgent(), newAgent(), newAgent(), newAgent()];
      await m.ensureRunning(a, NO_NET);
      const hb = await m.ensureRunning(b, NO_NET);
      await m.ensureRunning(c, NO_NET);
      // b is busy (and the longest-idle by timestamp, so only the busy rule protects it).
      const ctl = new AbortController();
      const busy = [
        collect(hb.exec({ argv: ['sleep', '60'], timeoutMs: 120_000, signal: ctl.signal })),
      ];
      await Bun.sleep(300);
      m.noteActivity(a, 'idle');
      await Bun.sleep(50);
      m.noteActivity(c, 'active');
      const t0 = performance.now();
      const hd = await m.ensureRunning(d, NO_NET);
      measure(
        'Done 7 fourth sandbox start, pausing the idle one (ms)',
        Math.round(performance.now() - t0),
      );
      expect(m.status(a)?.state).toBe('paused');
      expect(m.status(b)?.state).toBe('running');
      expect(m.status(c)?.state).toBe('running');
      expect(m.status(d)?.state).toBe('running');
      // Now all three running ones are busy.
      const hc = await m.ensureRunning(c, NO_NET);
      busy.push(
        collect(hc.exec({ argv: ['sleep', '60'], timeoutMs: 120_000, signal: ctl.signal })),
      );
      busy.push(
        collect(hd.exec({ argv: ['sleep', '60'], timeoutMs: 120_000, signal: ctl.signal })),
      );
      await Bun.sleep(300);
      const t1 = Date.now();
      let err: unknown;
      try {
        await m.ensureRunning(e, NO_NET);
      } catch (x) {
        err = x;
      }
      const waited = Date.now() - t1;
      measure('Done 7 all busy: waited before "capacity" (ms, limit 3000)', waited);
      expect(err).toBeInstanceOf(SandboxError);
      expect((err as SandboxError).code).toBe('capacity');
      expect(waited).toBeGreaterThanOrEqual(2_900);
      expect(waited).toBeLessThan(6_000);
      for (const s of [b, c, d]) expect(m.status(s)?.state).toBe('running');
      expect(m.status(e)).toBeUndefined();
      ctl.abort();
      for (const r of await Promise.all(busy)) expect(r.exit?.signal).toBe('aborted');
    }, 180_000);

    test('Done 8: after quit and reopen, a paused sandbox resumes with its live state', async () => {
      const { m, dataDir } = await make();
      const agent = newAgent();
      await m.ensureRunning(agent, NO_NET);
      await rootSh(m, agent, `${ROOT_COUNTER} sleep 1.5`);
      const before = await count(m, agent);
      await m.close({ drainMs: 2_000 }); // app quit
      expect(m.status(agent)?.state).toBe('paused');
      await Bun.sleep(1_000);
      const { m: reopened } = await make({}, { dataDir });
      const report = await reopened.reconcileOnBoot();
      expect(report.adopted).toContain(agent);
      expect(report.removedOrphans).toEqual([]);
      expect(reopened.status(agent)?.state).toBe('paused');
      const t0 = performance.now();
      const again = await reopened.ensureRunning(agent, NO_NET);
      const resumeMs = Math.round(performance.now() - t0);
      expect(again.notice).toBeUndefined();
      const right = Number(dec.decode(await again.readFile('/var/tmp/count')).trim());
      await Bun.sleep(1_000);
      const later = Number(dec.decode(await again.readFile('/var/tmp/count')).trim());
      measure('Done 8 resume after reopen (ms)', resumeMs);
      measure(
        'Done 8 counter before quit / after reopen / 1 s later',
        `${String(before)} / ${String(right)} / ${String(later)}`,
      );
      expect(right).toBeGreaterThanOrEqual(before);
      expect(right).toBeLessThan(before + 20);
      expect(later).toBeGreaterThan(right);
    }, 180_000);

    test('Done 9: with the saved state damaged, the worker gets its files back and is told what was lost', async () => {
      const { m } = await make();
      const agent = newAgent();
      const dir = await scratchDir();
      const needs: SandboxNeeds = {
        network: { allow: [] },
        mounts: [{ hostPath: dir, guestPath: '/work/scratch', readOnly: false }],
      };
      const h = await m.ensureRunning(agent, needs);
      await h.writeFile('/work/scratch/shared.txt', enc.encode('in the shared folder'));
      await h.writeFile('/home/alex/disk.txt', enc.encode('on the sandbox disk'));
      await h.writeFile('/tmp/live.txt', enc.encode('in memory only'));
      await rootSh(m, agent, ROOT_COUNTER);
      await m.pause(agent, 'user');
      const name = m.runtimeNameOf(agent) ?? '';
      for (const f of await m.runtime.snapshotFiles(name)) {
        const fh = await open(f, 'r+');
        await fh.write(new Uint8Array(1 << 20), 0, 1 << 20, 0);
        await fh.close();
      }
      const t0 = performance.now();
      const again = await m.ensureRunning(agent, needs);
      measure(
        'Done 9 cold-start fallback, ensureRunning after a failed resume (ms)',
        Math.round(performance.now() - t0),
      );
      expect(again.notice?.kind).toBe('cold-start');
      expect(again.notice?.message).toContain('programs that were running have stopped');
      const lost = again.notice?.lostProcesses ?? [];
      measure('Done 9 lost programs named in the notice', JSON.stringify(lost));
      expect(lost.some((p) => p.includes('echo $i > /var/tmp/count'))).toBe(true);
      expect(m.status(agent)?.notice?.kind).toBe('cold-start');
      expect(dec.decode(await again.readFile('/work/scratch/shared.txt'))).toBe(
        'in the shared folder',
      );
      expect(dec.decode(await again.readFile('/home/alex/disk.txt'))).toBe('on the sandbox disk');
      // eslint-disable-next-line @typescript-eslint/await-thenable -- bun's rejects matcher returns a promise
      await expect(again.readFile('/tmp/live.txt')).rejects.toMatchObject({ code: 'no_such_file' });
      const ps = await collect(
        again.exec(sh(`${PROCS} | grep -c "[e]cho \\$i > /var/tmp/count" || true`)),
      );
      expect(ps.stdout.trim()).toBe('0'); // the counter is gone
      const next = await m.ensureRunning(agent, needs);
      expect(next.notice).toBeUndefined();
    }, 180_000);

    test('Done 10: when the free-disk check fails, the sandbox is stopped instead of paused, and you are told', async () => {
      let free = Number.POSITIVE_INFINITY;
      const { m } = await make({}, { freeDiskBytes: () => Promise.resolve(free) });
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      await h.writeFile('/home/alex/kept.txt', enc.encode('kept'));
      free = 1024; // the Mac is "full"
      await m.pause(agent, 'idle');
      expect(m.status(agent)?.state).toBe('stopped');
      expect(m.status(agent)?.notice?.kind).toBe('stopped-low-disk');
      const vm = (await m.runtime.list()).find((v) => v.name === m.runtimeNameOf(agent));
      expect(vm?.state).toBe('stopped');
      expect(await m.runtime.snapshotFiles(m.runtimeNameOf(agent) ?? '')).toEqual([]);
      free = Number.POSITIVE_INFINITY;
      const again = await m.ensureRunning(agent, NO_NET);
      expect(again.notice?.kind).toBe('stopped-low-disk');
      expect(dec.decode(await again.readFile('/home/alex/kept.txt'))).toBe('kept');
    }, 180_000);

    /** Runs crash-worker.ts and kill -9s it `delayMs` after it prints `milestone`. */
    const crashAt = async (
      mode: 'command' | 'pause' | 'resume',
      milestone: string,
      delayMs: number,
      dataDir: string,
      agent: AgentId,
      dir: string,
    ) => {
      const child = spawn(
        process.execPath,
        [join(import.meta.dir, 'crash-worker.ts'), mode, dataDir, dirs.runtimeDir, agent, dir],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          // Only what the worker needs: never the host environment.
          env: {
            PATH: '/usr/bin:/bin',
            ...(process.env.ALEXAGENT_TEST_IMAGE && process.env.ALEXAGENT_TEST_IMAGE_SHA256
              ? {
                  ALEXAGENT_TEST_IMAGE: process.env.ALEXAGENT_TEST_IMAGE,
                  ALEXAGENT_TEST_IMAGE_SHA256: process.env.ALEXAGENT_TEST_IMAGE_SHA256,
                }
              : {}),
            ...(process.env.ALEXAGENT_IMAGE_DIR
              ? { ALEXAGENT_IMAGE_DIR: process.env.ALEXAGENT_IMAGE_DIR }
              : {}),
          },
        },
      );
      children.push(() => child.kill('SIGKILL'));
      let err = '';
      child.stderr.on('data', (d: Buffer) => (err += d.toString()));
      await new Promise<void>((resolve, reject) => {
        let out = '';
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString();
          if (out.split('\n').includes(milestone)) resolve();
        });
        child.on('exit', () => {
          reject(new Error(`worker exited early: ${out} ${err}`));
        });
      });
      await Bun.sleep(delayMs);
      child.kill('SIGKILL');
      await new Promise((r) => child.once('exit', r));
    };

    const hostExecCount = async (name: string) => {
      const r = await runProcess(['/bin/ps', '-axo', 'command='], { PATH: '/usr/bin:/bin' });
      return dec
        .decode(r.stdout)
        .split('\n')
        .filter((l) => l.includes(' machine exec ') && l.includes(`--name ${name} `)).length;
    };

    /** After a restart: records agree with the runtime and nothing unknown runs. */
    const expectConsistent = async (m: RealSandboxManager, agent: AgentId) => {
      const vms = await m.runtime.list();
      const name = m.runtimeNameOf(agent);
      expect(vms.map((v) => v.name)).toEqual(name ? [name] : []);
      const state = m.status(agent)?.state;
      expect(['running', 'paused', 'stopped']).toContain(String(state));
      expect(String(vms[0]?.state)).toBe(String(state));
    };

    test('Done 11: after kill -9 during a command, a pause and a resume, a restart is consistent', async () => {
      const results: string[] = [];
      for (const [mode, milestone, delay] of [
        ['command', 'in-command', 300],
        ['pause', 'pausing', 120],
        ['resume', 'resuming', 120],
      ] as const) {
        const dataDir = await dirs.newDataDir();
        const dir = await scratchDir();
        const agent = newAgent();
        await crashAt(mode, milestone, delay, dataDir, agent, dir);
        const t0 = performance.now();
        const { m } = await make({}, { dataDir });
        const report = await m.reconcileOnBoot();
        const name = m.runtimeNameOf(agent) ?? '';
        results.push(
          `${mode}: state ${String(m.status(agent)?.state)}, reconcile ${String(Math.round(performance.now() - t0))} ms, adopted ${String(report.adopted.length)}, orphans ${String(report.removedOrphans.length)}, broken ${String(report.broken.length)}`,
        );
        if (report.broken.length)
          if (report.broken.length) {
            const { Database } = await import('bun:sqlite');
            const db = new Database(join(dataDir, 'sandboxes.sqlite'), { readonly: true });
            measure(
              `Done 11 ${mode} broken, record says`,
              JSON.stringify(db.query('SELECT state, error FROM sandboxes').all()),
            );
            db.close();
          }
        if (report.broken.length)
          measure(`Done 11 ${mode} broken, runtime says`, JSON.stringify(await m.runtime.list()));
        expect(report.broken).toEqual([]);
        await expectConsistent(m, agent);
        expect(await hostExecCount(name)).toBe(0); // no exec left over from the dead app
        if (mode === 'command') {
          expect(m.interruptedAtBoot()).toEqual([{ agentId: agent, toolCallId: 'tc-crash' }]);
          const h = await m.ensureRunning(agent, {
            network: { allow: [] },
            mounts: [{ hostPath: dir, guestPath: '/work/scratch', readOnly: false }],
          });
          const ps = await collect(h.exec(sh(`${PROCS} | grep -c "[s]leep 300" || true`)));
          expect(ps.stdout.trim()).toBe('0'); // the cut-off command was killed
          await Bun.sleep(500);
          expect(await readFile(join(dir, 'runs.txt'), 'utf8')).toBe('ran\n'); // not re-run
        } else {
          expect(m.interruptedAtBoot()).toEqual([]);
          // Usable again, with live state or with a cold-start notice.
          const h = await m.ensureRunning(agent, {
            network: { allow: [] },
            mounts: [{ hostPath: dir, guestPath: '/work/scratch', readOnly: false }],
          });
          const c = await collect(h.exec(sh('cat /var/tmp/count')));
          results.push(
            `${mode}: after restart notice ${h.notice?.kind ?? 'none'}, counter ${c.stdout.trim()}`,
          );
          expect(c.exit?.code).toBe(0);
          await m.destroy(agent);
        }
        await m.close({ drainMs: 0 });
        await removeAllVms(m.runtime);
      }
      for (const r of results) measure('Done 11', r);
    }, 300_000);
  });
}
