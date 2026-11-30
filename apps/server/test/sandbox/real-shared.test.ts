/** Opt-in VM tests for folder sharing. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
  type SandboxHandle,
  type SandboxManagerConfig,
} from '../../src/tools/sandbox/contract.ts';
import {
  createRealSandboxManager,
  lockedForbiddenMounts,
  type RealSandboxManager,
  type RealSandboxOptions,
} from '../../src/tools/sandbox/manager.ts';
import { createSmolvmRuntime } from '../../src/tools/sandbox/smolvm.ts';
import {
  devBaseImage,
  devSmolvmCli,
  realVmDirs,
  realVmEnabled,
  removeAllVms,
  rootSh,
} from './real-vm.ts';

const NO_NET = { mounts: [], network: { allow: [] } };
const sh = (command: string) => ({ argv: ['sh', '-c', command], timeoutMs: 10_000 });

async function run(h: SandboxHandle, script: string) {
  let stdout = '';
  let stderr = '';
  let code: number | null = null;
  for await (const event of h.exec(sh(script))) {
    if (event.type === 'stdout') stdout += event.data;
    if (event.type === 'stderr') stderr += event.data;
    if (event.type === 'exit') code = event.code;
  }
  return { stdout, stderr, code };
}

if (!realVmEnabled()) {
  test.skip('real-VM folder sharing (set ALEXAGENT_REAL_VM=1)', () => undefined);
} else {
  describe('real VM: folder sharing', () => {
    let dirs: Awaited<ReturnType<typeof realVmDirs>>;
    const managers: RealSandboxManager[] = [];
    const scratchDirs: string[] = [];
    beforeAll(async () => {
      dirs = await realVmDirs();
    });
    afterEach(async () => {
      try {
        const last = managers.at(-1);
        for (const manager of managers.splice(0)) await manager.close({ drainMs: 0 });
        if (last) await removeAllVms(last.runtime);
      } finally {
        for (const dir of scratchDirs.splice(0)) await rm(dir, { recursive: true, force: true });
      }
    }, 120_000);
    afterAll(async () => {
      await dirs.remove();
    }, 120_000);

    const make = async (
      options: RealSandboxOptions = {},
      config: Partial<SandboxManagerConfig> = {},
      dataDir?: string,
    ) => {
      const manager = await createRealSandboxManager(
        {
          config: { ...DEFAULT_SANDBOX_CONFIG, ...config },
          dataDir: dataDir ?? (await dirs.newDataDir()),
          runtimeDir: dirs.runtimeDir,
          forbiddenMounts: lockedForbiddenMounts(),
        },
        { cliPath: devSmolvmCli(), baseImage: devBaseImage(), ...options },
      );
      managers.push(manager);
      return manager;
    };

    test('execBytes delivers binary output before stdin closes and a user pause waits', async () => {
      const manager = await make();
      const agent = asAgentId('binary');
      const h = await manager.ensureRunning(agent, NO_NET);
      const input = new TransformStream<Uint8Array, Uint8Array>();
      const writer = input.writable.getWriter();
      const bytes = h.execBytes({
        ...sh("printf '\\000\\377\\200'; printf 'binary stderr\\n' >&2; exec cat"),
        stdin: input.readable,
      });
      const reader = bytes.stdout.getReader();
      const output: number[] = [];
      try {
        while (output.length < 3) {
          const part = await reader.read();
          if (part.done) throw new Error(`Binary output ended early: ${await bytes.stderr}`);
          output.push(...part.value);
        }
        expect(output).toEqual([0, 255, 128]);
        const pause = manager.pause(agent, 'user');
        await Bun.sleep(100);
        expect(manager.status(agent)?.state).toBe('pausing');
        await writer.write(Uint8Array.of(254, 0, 10));
        await writer.write(Uint8Array.of(0, 7));
        await writer.close();
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          output.push(...part.value);
        }
        expect(output).toEqual([0, 255, 128, 254, 0, 10, 0, 7]);
        expect(await bytes.exited).toEqual({ code: 0 });
        expect(await bytes.stderr).toBe('binary stderr\n');
        await pause;
        expect(manager.status(agent)?.state).toBe('paused');
      } finally {
        await reader.cancel();
      }
    }, 90_000);

    test('execBytes closes a capped download and kills the command', async () => {
      const manager = await make({ maxDownloadBytesForTest: 4096 });
      const h = await manager.ensureRunning(asAgentId('cap'), NO_NET);
      const bytes = h.execBytes(sh('head -c 4097 /dev/zero; exec sleep 60'));
      expect(new Response(bytes.stdout).arrayBuffer()).rejects.toThrow(
        'too big to download for now',
      );
      expect(await bytes.exited).toEqual({ code: null, signal: 'killed' });
    }, 90_000);

    test('execBytes cancels the command and its open stdin when stdout is cancelled', async () => {
      const manager = await make();
      const h = await manager.ensureRunning(asAgentId('cancel'), NO_NET);
      const cancelled = Promise.withResolvers<undefined>();
      const stdin = new ReadableStream<Uint8Array>({ cancel: () => cancelled.resolve(undefined) });
      const bytes = h.execBytes({ ...sh('printf ready; exec cat'), stdin });
      const reader = bytes.stdout.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toBe('ready');
      await reader.cancel();
      expect(await bytes.exited).toEqual({ code: null, signal: 'aborted' });
      await cancelled.promise;
    }, 90_000);

    test('uid cleanup serializes steps and cancelling a queued download leaves the active step alone', async () => {
      const runtime = await createSmolvmRuntime({
        cliPath: devSmolvmCli(),
        image: devBaseImage(),
        runtimeDir: dirs.runtimeDir,
        forceUidCleanupForTest: true,
      });
      const manager = await make({ runtime });
      const h = await manager.ensureRunning(asAgentId('uid-cleanup'), NO_NET);
      const started = Promise.withResolvers<undefined>();
      let stepDone = false;
      const step = (async () => {
        let out = '';
        for await (const event of h.exec(sh('echo ready; sleep 2; echo done'))) {
          if (event.type === 'stdout') {
            out += event.data;
            started.resolve(undefined);
          }
          if (event.type === 'exit') expect(event.code).toBe(0);
        }
        stepDone = true;
        return out;
      })();
      await Promise.race([started.promise, step.then(() => undefined)]);
      const cancelled = h.execBytes(sh('exec sleep 60'));
      const queued = h.execBytes(sh('printf ran'));
      const ran = new Response(queued.stdout).text();
      await Bun.sleep(50);
      await cancelled.stdout.cancel();
      expect(await cancelled.exited).toEqual({ code: null, signal: 'aborted' });
      expect(stepDone).toBe(false);
      expect(await step).toBe('ready\ndone\n');
      expect(await ran).toBe('ran');
      expect(await queued.exited).toEqual({ code: 0 });
    }, 90_000);

    test('paused-to-stopped runs at boot after the saved deadline and keeps the disk', async () => {
      const dataDir = await dirs.newDataDir();
      const config = { pausedToStoppedAfterMs: 1_000 };
      const agent = asAgentId('paused-deadline');
      const first = await make({}, config, dataDir);
      const h = await first.ensureRunning(agent, NO_NET);
      await h.writeFile('shared/kept', Uint8Array.of(42));
      await first.pause(agent, 'user');
      expect(first.status(agent)?.state).toBe('paused');
      await first.close();
      await Bun.sleep(config.pausedToStoppedAfterMs);

      const second = await make({}, config, dataDir);
      expect(second.status(agent)?.state).toBe('paused');
      await second.reconcileOnBoot();
      expect(second.status(agent)?.state).toBe('stopped');
      expect(await (await second.ensureRunning(agent, NO_NET)).readFile('shared/kept')).toEqual(
        Uint8Array.of(42),
      );
    }, 90_000);

    test('clear-away runs at boot from last use and the tombstone survives a second restart', async () => {
      const dataDir = await dirs.newDataDir();
      const config = { unusedClearAfterMs: 1_000 };
      const agent = asAgentId('clear-deadline');
      const first = await make({}, config, dataDir);
      const h = await first.ensureRunning(agent, NO_NET);
      await h.writeFile('shared/lost', Uint8Array.of(42));
      await first.stop(agent, 'test');
      const at = Date.now();
      first.noteUse(agent, at);
      await first.close();
      await Bun.sleep(config.unusedClearAfterMs);

      const second = await make({}, config, dataDir);
      expect(second.status(agent)).toMatchObject({
        state: 'stopped',
        lastUsedAt: at,
        clearsAt: at + config.unusedClearAfterMs,
      });
      await second.reconcileOnBoot();
      const tombstone = second.status(agent);
      expect(tombstone).toMatchObject({
        state: 'deleted',
        lastUsedAt: null,
        clearsAt: null,
        notice: { kind: 'cleared' },
      });
      expect(await second.runtime.list()).toEqual([]);
      await second.close();

      const third = await make({}, config, dataDir);
      await third.reconcileOnBoot();
      expect(third.status(agent)).toEqual(tombstone);
      const fresh = await third.ensureRunning(agent, NO_NET);
      expect(fresh.notice).toEqual(tombstone?.notice);
      expect((await third.ensureRunning(agent, NO_NET)).notice).toBeUndefined();
      expect((await run(fresh, 'test -d shared')).code).toBe(0);
      expect(fresh.readFile('shared/lost')).rejects.toMatchObject({ code: 'no_such_file' });
    }, 90_000);

    test('~/shared belongs to alex, survives pause and stop, and is empty after Reset', async () => {
      const manager = await make();
      const agent = asAgentId('shared-lifecycle');
      let h = await manager.ensureRunning(agent, NO_NET);
      const home = () => run(h, 'pwd; stat -c %U shared');
      expect(await home()).toMatchObject({ code: 0, stdout: '/home/alex\nalex\n' });
      const kept = Uint8Array.of(0, 42, 255);
      await h.writeFile('shared/kept', kept);

      await manager.pause(agent, 'user');
      expect(manager.status(agent)?.state).toBe('paused');
      h = await manager.ensureRunning(agent, NO_NET);
      expect(await h.readFile('shared/kept')).toEqual(kept);

      await manager.stop(agent, 'test');
      h = await manager.ensureRunning(agent, NO_NET);
      expect(await h.readFile('shared/kept')).toEqual(kept);

      await manager.reset(agent);
      h = await manager.ensureRunning(agent, NO_NET);
      expect(h.notice?.kind).toBe('reset');
      expect(await home()).toMatchObject({ code: 0, stdout: '/home/alex\nalex\n' });
      expect(h.readFile('shared/kept')).rejects.toMatchObject({ code: 'no_such_file' });
    }, 90_000);

    test('guest setup leaves a planted ~/shared symlink and its target alone', async () => {
      const manager = await make();
      const agent = asAgentId('planted-link');
      const h = await manager.ensureRunning(agent, NO_NET);
      const etc = () =>
        rootSh(
          manager,
          agent,
          [
            'stat -c "%u %g %a" /etc',
            "find /etc -mindepth 1 -maxdepth 1 -printf '%f %y %u %g %m\\n' | sort",
            'find /etc -maxdepth 1 -type f -exec sha256sum {} + | sort',
          ].join('\n'),
        );
      const before = await etc();
      expect(before.code).toBe(0);
      expect((await run(h, 'rmdir shared && ln -s /etc shared')).code).toBe(0);
      await manager.stop(agent, 'test');
      const booted = await manager.ensureRunning(agent, NO_NET);
      expect(await run(booted, 'readlink shared')).toMatchObject({ code: 0, stdout: '/etc\n' });
      expect(await etc()).toEqual(before);
    }, 90_000);

    test('/work/.in is live by path and read-only, and symlinks stay in the guest', async () => {
      const scratch = await mkdtemp(join(tmpdir(), 'annex-real-sharing-'));
      scratchDirs.push(scratch);
      const handover = join(scratch, 'share', 'nested', 'in');
      await mkdir(handover, { recursive: true });
      const fixture = `outside-${crypto.randomUUID()}.txt`;
      const outside = join(scratch, fixture);
      await writeFile(outside, 'Outside the share\n');
      await symlink(outside, join(handover, 'absolute'));
      await symlink('../../..', join(handover, 'parent'));
      let hardLinked = false;
      try {
        await link(outside, join(handover, 'hardlink'));
        hardLinked = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (!code || !['EPERM', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP'].includes(code)) throw err;
        console.log(`[measure] hand-over hard-link fixture unavailable (${code})`);
      }
      const manager = await make();
      const h = await manager.ensureRunning(asAgentId('hand-over'), {
        ...NO_NET,
        mounts: [{ hostPath: handover, guestPath: '/work/.in', readOnly: true }],
      });
      await writeFile(join(handover, 'live.txt'), 'Added after boot\n');
      expect(await run(h, 'cat /work/.in/live.txt')).toMatchObject({
        code: 0,
        stdout: 'Added after boot\n',
      });
      for (const command of [
        'printf change > /work/.in/live.txt',
        'rm /work/.in/live.txt',
        'mkdir /work/.in/dir',
        'touch /work/.in/new.txt',
      ]) {
        const result = await run(h, command);
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain('Read-only file system');
      }
      expect(await readFile(join(handover, 'live.txt'), 'utf8')).toBe('Added after boot\n');
      for (const target of ['absolute', `parent/${fixture}`]) {
        const result = await run(h, `cat /work/.in/${target}`);
        expect(result.code).not.toBe(0);
        expect(result.stdout).toBe('');
      }
      if (hardLinked) {
        // The hard link shares the outside file's inode, so the hand-over clone must not use links.
        expect(await run(h, 'cat /work/.in/hardlink')).toMatchObject({
          code: 0,
          stdout: 'Outside the share\n',
        });
        console.log('[measure] hand-over hard-link fixture reads the same file');
      }
    }, 90_000);

    test('diskHeadroom counts other running VMs and reclaims the space of deleted files', async () => {
      const manager = await make();
      const a = asAgentId('headroom');
      const b = asAgentId('other-disk');
      const h = await manager.ensureRunning(a, NO_NET);
      const other = await manager.ensureRunning(b, NO_NET);
      const write = 'dd if=/dev/urandom of=shared/payload bs=1M count=24 conv=fsync status=none';
      const change = 16 * 1024 ** 2;
      const empty = await manager.diskHeadroom(a);
      expect((await run(other, write)).code).toBe(0);
      const otherFull = await manager.diskHeadroom(a);
      expect(empty - otherFull).toBeGreaterThan(change);

      expect((await run(h, write)).code).toBe(0);
      const bothFull = await manager.diskHeadroom(a);
      const fullDiskBytes = manager.status(a)?.diskBytes ?? 0;
      expect(otherFull - bothFull).toBeGreaterThan(change);
      expect((await run(h, 'rm shared/payload && sync')).code).toBe(0);
      expect((await manager.diskHeadroom(a)) - bothFull).toBeGreaterThan(change);
      expect(manager.status(a)?.diskBytes ?? 0).toBeLessThan(fullDiskBytes - change);
      expect(manager.status(a)).toMatchObject({ lastUsedAt: null, clearsAt: null });
    }, 90_000);

    test('diskHeadroom is capped by free space on the guest home filesystem', async () => {
      const manager = await make({}, { totalDiskLimitGb: 100 });
      const agent = asAgentId('guest-headroom');
      await manager.ensureRunning(agent, NO_NET);
      const df = await rootSh(manager, agent, 'df -B1 --output=avail /home/alex');
      expect(df.code).toBe(0);
      const available = Number(df.stdout.trim().split('\n').at(-1));
      expect(available).toBeGreaterThan(0);
      expect(await manager.diskHeadroom(agent)).toBe(available);
    }, 90_000);
  });
}
