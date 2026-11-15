/**
 * Real-VM checks from "Done when": 3, 4, 5, 12 and 14.
 * Opt-in: ALEXAGENT_REAL_VM=1 and the dev smolvm (fetch-smolvm.ts). Skips otherwise.
 * Measured numbers are printed with a `[measure]` prefix.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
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
  listTree,
  realVmDirs,
  realVmEnabled,
  removeAllVms,
  rootSh,
} from './real-vm.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const NO_NET: SandboxNeeds = { network: { allow: [] }, mounts: [] };
const newAgent = (): AgentId => asAgentId(crypto.randomUUID());
const measure = (what: string, value: number | string) => {
  console.log(`[measure] ${what}: ${String(value)}`);
};

async function collect(it: AsyncIterable<ExecEvent>) {
  let stdout = '';
  let stderr = '';
  let exit: Extract<ExecEvent, { type: 'exit' }> | undefined;
  for await (const ev of it) {
    if (ev.type === 'stdout') stdout += ev.data;
    if (ev.type === 'stderr') stderr += ev.data;
    if (ev.type === 'exit') exit = ev;
  }
  return { stdout, stderr, exit };
}

async function eventually(check: () => boolean, timeoutMs: number) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await Bun.sleep(25);
  }
}

/** Host memory (MB) of the VM processes (`smolvm-bin _boot-vm`) under this runtime folder. */
async function vmHostRssMb(runtimeDir: string): Promise<number> {
  const r = await runProcess(['/bin/ps', '-axo', 'rss=,command='], { PATH: '/usr/bin:/bin' });
  return dec
    .decode(r.stdout)
    .split('\n')
    .filter((l) => l.includes('_boot-vm') && l.includes(runtimeDir))
    .reduce((sum, l) => sum + Math.round(Number(/^\s*(\d+)/.exec(l)?.[1] ?? 0) / 1024), 0);
}

const sh = (script: string, timeoutMs = 30_000) => ({ argv: ['sh', '-c', script], timeoutMs });

if (!realVmEnabled()) {
  test.skip('real-VM Done checks (set ALEXAGENT_REAL_VM=1)', () => undefined);
} else {
  describe('real VM: design.md §11.1 Done', () => {
    let dirs: Awaited<ReturnType<typeof realVmDirs>>;
    let manager: RealSandboxManager | undefined;
    let dataDir = '';
    const scratch: string[] = [];

    beforeAll(async () => {
      dirs = await realVmDirs();
    });
    afterEach(async () => {
      if (manager) {
        await manager.close({ drainMs: 0 });
        await removeAllVms(manager.runtime);
        manager = undefined;
      }
      for (const d of scratch.splice(0)) await rm(d, { recursive: true, force: true });
    }, 120_000);
    afterAll(async () => {
      await dirs.remove();
    }, 120_000);

    const make = async (config: Partial<SandboxManagerConfig> = {}) => {
      manager = await createRealSandboxManager(
        {
          config: { ...DEFAULT_SANDBOX_CONFIG, ...config },
          dataDir: (dataDir = await dirs.newDataDir()),
          runtimeDir: dirs.runtimeDir,
          forbiddenMounts: lockedForbiddenMounts(),
        },
        { cliPath: devSmolvmCli(), baseImage: devBaseImage() },
      );
      return manager;
    };
    const scratchDir = async () => {
      const d = await mkdtemp(join(tmpdir(), 'alexagent-scratch-'));
      scratch.push(d);
      return d;
    };

    test('Done 3: an idle sandbox pauses and its memory goes back to the Mac', async () => {
      const m = await make({ idlePauseAfterMs: 1_000 });
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      // Use ~300 MB of guest memory (/tmp is memory-backed).
      const fill = await collect(
        h.exec(sh('head -c 314572800 /dev/zero > /tmp/fill && echo ok', 60_000)),
      );
      expect(fill.stdout.trim()).toBe('ok');
      const before = await vmHostRssMb(dirs.runtimeDir);
      measure('Done 3 host RSS of the VM before the idle pause (MB)', before);
      expect(before).toBeGreaterThan(300);
      m.noteActivity(agent, 'idle');
      await eventually(() => m.status(agent)?.state === 'paused', 30_000);
      const after = await vmHostRssMb(dirs.runtimeDir);
      measure('Done 3 host RSS of the VM after the idle pause (MB)', after);
      expect(m.status(agent)?.diskBytes ?? 0).toBeGreaterThan(0);
      measure(
        'Done 3 disk used by the paused sandbox (MB)',
        Math.round((m.status(agent)?.diskBytes ?? 0) / 2 ** 20),
      );
      expect(after).toBe(0);
    }, 120_000);

    test('Done 4: a background counter carries on after a pause, and resume takes < 2 s', async () => {
      const m = await make();
      const agent = newAgent();
      await m.ensureRunning(agent, NO_NET);
      // Since the guards (G6), the agent's own programs end with their step, so
      // the counter stands for live state started as root, which a pause must keep.
      const started = m.runtime.exec(m.runtimeNameOf(agent) ?? '', {
        argv: [
          'sh',
          '-c',
          "setsid sh -c 'i=0; while true; do i=$((i+1)); echo $i > /tmp/count; sleep 0.1; done' </dev/null >/dev/null 2>&1 & sleep 1.5; cat /tmp/count",
        ],
        cwd: '/',
        env: { PATH: '/usr/bin:/bin' },
        user: 'root',
      });
      let out = '';
      for await (const c of started.output) if (c.stream === 'stdout') out += dec.decode(c.data);
      await started.exited;
      const beforePause = Number(out.trim());
      expect(beforePause).toBeGreaterThan(3);
      await m.pause(agent, 'user');
      expect(m.status(agent)?.state).toBe('paused');
      await Bun.sleep(2_000);
      const t0 = performance.now();
      const again = await m.ensureRunning(agent, NO_NET);
      const resumeMs = Math.round(performance.now() - t0);
      measure('Done 4 resume time, ensureRunning on a paused sandbox (ms)', resumeMs);
      expect(again.notice).toBeUndefined();
      const right = Number(dec.decode(await again.readFile('/tmp/count')).trim());
      await Bun.sleep(1_000);
      const later = Number(dec.decode(await again.readFile('/tmp/count')).trim());
      measure(
        'Done 4 counter before pause / right after resume / 1 s later',
        `${String(beforePause)} / ${String(right)} / ${String(later)}`,
      );
      expect(right).toBeGreaterThanOrEqual(beforePause); // didn't restart from zero
      expect(right).toBeLessThan(beforePause + 15); // and didn't count while paused
      expect(later).toBeGreaterThan(right); // still counting
      expect(resumeMs).toBeLessThan(2_000);
    }, 120_000);

    test('Done 5: a user pause during `sleep 120` waits until the command ends or is stopped', async () => {
      const m = await make();
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      const stopButton = new AbortController();
      const cmd = collect(
        h.exec({ argv: ['sleep', '120'], timeoutMs: 200_000, signal: stopButton.signal }),
      );
      await Bun.sleep(500);
      const paused = m.pause(agent, 'user');
      await Bun.sleep(5_000);
      // Still waiting: the command runs and the VM hasn't paused.
      expect(m.status(agent)?.state).toBe('pausing');
      const vm = (await m.runtime.list()).find((v) => v.name === m.runtimeNameOf(agent));
      expect(vm?.state).toBe('running');
      const t0 = Date.now();
      stopButton.abort(); // the user presses stop
      expect((await cmd).exit?.signal).toBe('aborted');
      await paused;
      expect(m.status(agent)?.state).toBe('paused');
      measure('Done 5 stop → paused (ms)', Date.now() - t0);
      expect(Date.now() - t0).toBeLessThan(5_000);
    }, 120_000);

    test('Done 12: deleting removes the sandbox and its snapshot, leaving nothing in the runtime folder', async () => {
      const m = await make();
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      await h.writeFile('/home/alex/big.bin', new Uint8Array(4 << 20));
      await m.pause(agent, 'user'); // so there is a snapshot to remove
      const name = m.runtimeNameOf(agent) ?? '';
      expect((await m.runtime.snapshotFiles(name)).length).toBeGreaterThan(0);
      const vmsDir = join(dirs.runtimeDir, 'Library', 'Caches', 'smolvm', 'vms');
      expect((await listTree(vmsDir)).length).toBeGreaterThan(0);
      await m.destroy(agent);
      expect(m.status(agent)).toBeUndefined();
      expect(await m.runtime.list()).toEqual([]);
      // Only smolvm's per-pack storage seed may stay: it belongs to the base image (one
      // per pack, keyed by the pack's digest, shared by every sandbox), not to this one.
      const left = await listTree(vmsDir);
      measure(
        'Done 12 left in vms/ after delete',
        JSON.stringify(left.filter((p) => !p.includes('/'))),
      );
      expect(left.filter((p) => !p.startsWith('_pack-storage-seeds'))).toEqual([]);
      expect(left.filter((p) => p.includes(name))).toEqual([]);
      const leftovers = (await listTree(dirs.runtimeDir)).filter(
        (p) =>
          p.includes(name) ||
          p.startsWith('tmp/') ||
          p.startsWith('rescue/') ||
          p.endsWith('.smolcheckpoint'),
      );
      expect(leftovers).toEqual([]);
    }, 120_000);

    test('Done 14: no other sandbox, home folder, data folder or API key is visible inside', async () => {
      const canary = `canary-${crypto.randomUUID()}`;
      const keyCanary = `sk-or-v1-${crypto.randomUUID().replace(/-/g, '')}`;
      process.env.OPENROUTER_API_KEY = keyCanary; // the host has a key; the guest must not
      try {
        const m = await make();
        await writeFile(join(dataDir, 'canary.txt'), canary); // the app's data folder
        const aDir = await scratchDir();
        const bDir = await scratchDir();
        await writeFile(join(aDir, 'a.txt'), canary);
        const a = newAgent();
        const b = newAgent();
        const ha = await m.ensureRunning(a, {
          network: { allow: [] },
          mounts: [{ hostPath: aDir, guestPath: '/work/scratch', readOnly: false }],
        });
        await ha.writeFile('/tmp/a-live.txt', enc.encode(canary));
        await ha.writeFile('/home/alex/a-disk.txt', enc.encode(canary));
        const hb = await m.ensureRunning(b, {
          network: { allow: [] },
          mounts: [{ hostPath: bDir, guestPath: '/work/scratch', readOnly: false }],
        });
        // A's mount, live files and disk files aren't in B.
        expect(
          (await collect(hb.exec({ argv: ['ls', '-A', '/work/scratch'], timeoutMs: 10_000 })))
            .stdout,
        ).toBe('');
        // As root, so the search sees every file (the agent's own user can't read /root).
        const search = await rootSh(
          m,
          b,
          `grep -rlsF -e '${canary}' -e '${keyCanary}' / --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev; ` +
            `cat /proc/*/environ 2>/dev/null | tr '\\0' '\\n' | grep -cF -e '${keyCanary}' -e OPENROUTER; env | grep -c OPENROUTER; true`,
        );
        expect(search.stdout.trim().split('\n')).toEqual(['0', '0']);
        // Same search inside A: its own canary is there, the key isn't.
        const inA = await collect(
          ha.exec(
            sh(
              `grep -rlsF -e '${keyCanary}' / --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev; ` +
                `cat /proc/*/environ 2>/dev/null | tr '\\0' '\\n' | grep -cF -e '${keyCanary}' -e OPENROUTER; true`,
              120_000,
            ),
          ),
        );
        expect(inA.stdout.trim()).toBe('0');
        // The Mac's home folder and the app's data folder aren't there.
        const home = homedir();
        const look = await collect(
          hb.exec(
            sh(
              `ls -d '${home}' /Users 2>&1; ls -A /work; mount | grep -c -e '${home}' -e alexagent-data; true`,
            ),
          ),
        );
        expect(look.stdout).toContain('No such file');
        expect(look.stdout).not.toContain(`${home}\n`);
        expect(look.stdout.trim().split('\n').slice(-2)).toEqual(['scratch', '0']);
        // Mounting them is refused.
        for (const hostPath of [home, join(home, '.ssh'), dirs.runtimeDir]) {
          // eslint-disable-next-line @typescript-eslint/await-thenable -- bun's rejects matcher returns a promise
          await expect(
            m.ensureRunning(newAgent(), {
              network: { allow: [] },
              mounts: [{ hostPath, guestPath: '/work/x', readOnly: true }],
            }),
          ).rejects.toMatchObject({ code: 'mount_forbidden' });
        }
        // No network by default (example.com is the one S0-approved site; it must fail here).
        const net = await collect(
          hb.exec(
            sh(
              'wget -q -T 5 -O /dev/null http://example.com/ && echo reached || echo blocked',
              20_000,
            ),
          ),
        );
        expect(net.stdout.trim()).toBe('blocked');
        // The host side of B's scratch folder is untouched by A.
        expect(await readFile(join(aDir, 'a.txt'), 'utf8')).toBe(canary);
      } finally {
        delete process.env.OPENROUTER_API_KEY;
      }
    }, 240_000);
  });
}
