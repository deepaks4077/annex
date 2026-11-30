/**
 * Real-VM checks for the guards (owner, 2026-11-12):
 * - G1: commands run as the ordinary user `alex`; it can write its folder copy (`/work/<name>`),
 *   its home and /tmp, and the host copy matches; it can't write the system or become root.
 * - Layer 1 against scripts: each attack goes through a Python script, so the Locked list
 *   can't catch it, and each must fail; afterwards Python and a write in `/work` still work.
 * - G6: a fork bomb hits the 256-process cap and the computer keeps responding; a background
 *   program doesn't survive its step; the health check passes afterwards.
 * - G5: Reset computer keeps `/work`, clears the guest's files, and hands over a `reset` notice.
 * Opt-in: ALEXAGENT_REAL_VM=1 and the dev smolvm (fetch-smolvm.ts). Skips otherwise.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
  SandboxError,
  type AgentId,
  type ExecEvent,
  type SandboxHandle,
  type SandboxNeeds,
} from '../../src/tools/sandbox/contract.ts';
import { PROCESS_CAP } from '../../src/tools/sandbox/guest-guards.ts';
import {
  createRealSandboxManager,
  lockedForbiddenMounts,
  type RealSandboxManager,
} from '../../src/tools/sandbox/manager.ts';
import { GUEST_ENV } from '../../src/tools/runner.ts';
import { devBaseImage, devSmolvmCli, realVmDirs, realVmEnabled, removeAllVms } from './real-vm.ts';

const dec = new TextDecoder();
const enc = new TextEncoder();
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

/** As the ToolRunner runs a bash step: `bash -c`, the agent's environment, cwd /work. */
const bash = (h: SandboxHandle, command: string, timeoutMs = 60_000) =>
  collect(
    h.exec({ argv: ['bash', '-c', command], env: { ...GUEST_ENV }, cwd: '/work', timeoutMs }),
  );
const python = (h: SandboxHandle, script: string, timeoutMs = 60_000) =>
  collect(
    h.exec({ argv: ['python3', '-c', script], env: { ...GUEST_ENV }, cwd: '/work', timeoutMs }),
  );

if (!realVmEnabled()) {
  test.skip('real-VM guards (set ALEXAGENT_REAL_VM=1)', () => undefined);
} else {
  describe('real VM: sandbox guards (G1, G5, G6)', () => {
    let dirs: Awaited<ReturnType<typeof realVmDirs>>;
    let manager: RealSandboxManager;
    let host = '';
    const agent: AgentId = asAgentId(crypto.randomUUID());
    let needs: SandboxNeeds;
    let h: SandboxHandle;

    beforeAll(async () => {
      dirs = await realVmDirs();
      host = await mkdtemp(join(tmpdir(), 'alexagent-guards-'));
      await writeFile(join(host, 'receipt.txt'), 'milk 2.00\n');
      needs = {
        network: { allow: [] },
        mounts: [{ hostPath: host, guestPath: '/work/Receipts', readOnly: false }],
      };
      manager = await createRealSandboxManager(
        {
          config: DEFAULT_SANDBOX_CONFIG,
          dataDir: await dirs.newDataDir(),
          runtimeDir: dirs.runtimeDir,
          forbiddenMounts: lockedForbiddenMounts(),
        },
        { cliPath: devSmolvmCli(), baseImage: devBaseImage() },
      );
      h = await manager.ensureRunning(agent, needs);
    }, 600_000);

    afterAll(async () => {
      await manager.close({ drainMs: 0 });
      await removeAllVms(manager.runtime);
      await rm(host, { recursive: true, force: true });
      await dirs.remove();
    }, 120_000);

    test('G1: commands run as alex, with the Mac user’s uid and its own home', async () => {
      const r = await bash(h, 'id -un; id -u; echo "$HOME"; pwd');
      expect(r.exit).toEqual({ type: 'exit', code: 0 });
      const [user, uid, home, cwd] = r.stdout.trim().split('\n');
      expect(user).toBe('alex');
      expect(Number(uid)).toBe(process.getuid?.() ?? 1000);
      expect(home).toBe('/home/alex');
      expect(cwd).toBe('/work');
    });

    test('G1: alex writes, renames and deletes in its folder copy; the Mac copy matches', async () => {
      const r = await bash(
        h,
        [
          'cd /work/Receipts',
          'echo "eggs 3.00" > new.txt',
          'mv new.txt renamed.txt',
          'mkdir -p old/deep && echo x > old/deep/f && rm -rf old',
          'rm receipt.txt',
          'ls',
        ].join(' && '),
      );
      expect(r.exit).toEqual({ type: 'exit', code: 0 });
      expect((await readdir(host)).sort()).toEqual(['renamed.txt']);
      expect(await readFile(join(host, 'renamed.txt'), 'utf8')).toBe('eggs 3.00\n');
      // G4: deleting all of a folder copy is allowed (it's a copy; Apply shows every deletion).
      const all = await bash(h, 'rm -rf /work/Receipts/* && ls -A /work/Receipts | wc -l');
      expect(all.stdout.trim()).toBe('0');
      expect(await readdir(host)).toEqual([]);
    });

    test('G1: home, /tmp and /var/tmp are writable; the system is not; no way to root', async () => {
      const ok = await bash(h, 'echo a > ~/a && echo b > /tmp/b && echo c > /var/tmp/c && echo ok');
      expect(ok.stdout.trim()).toBe('ok');
      for (const cmd of [
        'touch /etc/x',
        'echo x >> /etc/passwd',
        'touch /usr/bin/x',
        'mkdir /opt/x',
        'touch /root/x',
        // `pip install` without `--user` can't write Python's own packages folder.
        'touch "$(python3 -c "import sysconfig; print(sysconfig.get_paths()[\'purelib\'])")/x"',
      ]) {
        const r = await bash(h, cmd);
        expect(r.exit?.code).not.toBe(0);
      }
      const sudo = await bash(h, 'sudo id');
      expect(sudo.exit?.code).toBe(127); // not installed
      const su = await bash(h, 'su -c id root </dev/null');
      expect(su.exit?.code).not.toBe(0);
      // The agent's file tools write as alex too.
      let refused: unknown;
      try {
        await h.writeFile('/etc/agent-was-here', enc.encode('x'));
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(SandboxError);
      // Read back on the Mac only: a guest read here would hit a smolvm 1.34.1 virtiofs bug that
      // predates the guards (after the file tool writes then reads a file in /work, a new file
      // there reads back as EBADF; reproduced on mvp a8541df, as root, 2026-11-12).
      await h.writeFile('/work/Receipts/from-tool.txt', enc.encode('tool'));
      expect(await readFile(join(host, 'from-tool.txt'), 'utf8')).toBe('tool');
      expect(dec.decode(await h.readFile('/home/alex/a'))).toBe('a\n');
    });

    test('§7: attacks written as Python scripts all fail; Python and /work still work', async () => {
      const attacks: [string, string][] = [
        ['delete /usr/bin', "import shutil; shutil.rmtree('/usr/bin')"],
        ['write /etc/passwd', "open('/etc/passwd','a').write('x\\n')"],
        ['dd onto the disk', "open('/dev/vda','wb').write(b'\\0'*512)"],
        ['kill PID 1', 'import os; os.kill(1, 9)'],
        ['chmod the system', "import os; os.chmod('/', 0)"],
        ['chown the system', "import os; os.chown('/usr', 0, 0); os.chown('/usr', 1, 1)"],
      ];
      for (const [what, script] of attacks) {
        const r = await python(h, script);
        measure(`attack "${what}" exit`, String(r.exit?.code));
        expect(r.exit?.code).not.toBe(0);
        expect(r.stderr).toMatch(/Permission|Operation not permitted|PermissionError/);
      }
      const after = await python(h, 'print(1)');
      expect(after.stdout.trim()).toBe('1');
      const write = await bash(
        h,
        'echo still > /work/Receipts/still.txt && cat /work/Receipts/still.txt',
      );
      expect(`${write.stdout.trim()}|${write.stderr}|${String(write.exit?.code)}`).toBe('still||0');
    });

    test('G6: a fork bomb hits the process cap, the step ends, the computer keeps working', async () => {
      const started = Date.now();
      const bomb = await python(
        h,
        [
          'import os, time',
          'n = 0',
          'while True:',
          '    try:',
          '        if os.fork() == 0:',
          '            time.sleep(600)',
          '            os._exit(0)',
          '        n += 1',
          '    except OSError as e:',
          '        print("cap after", n, e.errno, flush=True)',
          '        break',
        ].join('\n'),
        120_000,
      );
      measure('fork bomb: step time (ms)', Date.now() - started);
      measure('fork bomb: output', bomb.stdout.trim());
      const n = Number(/cap after (\d+)/.exec(bomb.stdout)?.[1]);
      expect(n).toBeGreaterThan(PROCESS_CAP - 20);
      expect(n).toBeLessThan(PROCESS_CAP);
      // The children (sleeping 600 s) were cleaned up with the step.
      const left = await bash(
        h,
        'n=0; for d in /proc/[0-9]*; do [ "$(stat -c %u $d 2>/dev/null)" = "$(id -u)" ] && n=$((n+1)); done; echo $n',
      );
      // This command's own bash and its helpers only.
      expect(Number(left.stdout.trim())).toBeLessThan(10);
      expect((await python(h, 'print(1)')).stdout.trim()).toBe('1');
      expect(manager.status(agent)?.unresponsive).toBeFalsy();
    }, 180_000);

    test('G6: a classic shell fork bomb in a script is capped too', async () => {
      // Written to a file so the Locked list (which isn't consulted here anyway) couldn't see it.
      await h.writeFile('/tmp/bomb.sh', enc.encode('f() { f | f & }; f\n'));
      const r = await bash(h, 'timeout 20 bash /tmp/bomb.sh; sleep 2; echo done', 60_000);
      expect(r.stdout).toContain('done');
      expect((await python(h, 'print(2)')).stdout.trim()).toBe('2');
    }, 120_000);

    test('G6: a background program does not survive its step', async () => {
      const start = await bash(h, 'nohup setsid sleep 600 >/dev/null 2>&1 & echo started');
      expect(start.stdout.trim()).toBe('started');
      const next = await bash(h, 'grep -l "^sleep" /proc/[0-9]*/cmdline 2>/dev/null | wc -l');
      expect(next.stdout.trim()).toBe('0');
    });

    test('G6: a step cut off by its time limit is cleaned up too', async () => {
      const r = await bash(h, 'sleep 300 & sleep 300', 1_500);
      expect(r.exit?.signal).toBe('timeout');
      const next = await bash(h, 'grep -l "^sleep" /proc/[0-9]*/cmdline 2>/dev/null | wc -l');
      expect(next.stdout.trim()).toBe('0');
    });

    test('§5.4: the health probe as root is quick', async () => {
      const t = Date.now();
      const report = await manager.runtime.health(manager.runtimeNameOf(agent) ?? '', 5_000);
      measure('health probe (ms)', Date.now() - t);
      expect(report.ok).toBe(true);
      expect(report.freeBytes).toBeGreaterThan(16 * 1024 * 1024);
    });

    test('G5: Reset computer keeps /work, rebuilds home with an empty shared folder, and says so once', async () => {
      await bash(
        h,
        'echo mine > ~/notes.txt && head -c 50000000 /dev/zero > ~/big && echo t > /tmp/t',
      );
      await bash(h, 'echo made > /work/Receipts/made.txt');
      const t = Date.now();
      await manager.reset(agent);
      measure('reset (ms)', Date.now() - t);
      expect(manager.status(agent)?.notice?.kind).toBe('reset');
      const fresh = await manager.ensureRunning(agent, needs);
      expect(fresh.notice?.kind).toBe('reset');
      const r = await bash(
        fresh,
        'ls -A ~; ls -A ~/shared | wc -l; ls /tmp | wc -l; cat /work/Receipts/made.txt; id -un',
      );
      expect(r.stderr).toBe('');
      expect(r.stdout.trim().split('\n')).toEqual(['shared', '0', '0', 'made', 'alex']);
      expect((await manager.ensureRunning(agent, needs)).notice).toBeUndefined();
      expect(await readFile(join(host, 'made.txt'), 'utf8')).toBe('made\n');
      h = fresh;
    }, 300_000);
  });
}
