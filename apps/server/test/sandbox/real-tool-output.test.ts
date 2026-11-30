import { afterAll, afterEach, expect, test } from 'bun:test';
import { TOOL_OUTPUT_CONFIG } from '../../src/tools/sandbox/config.ts';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
  type ExecEvent,
  type ExecRequest,
  type SandboxHandle,
} from '../../src/tools/sandbox/contract.ts';
import { SAVE_FULL_OUTPUT } from '../../src/tools/sandbox/full-output.ts';
import {
  createRealSandboxManager,
  lockedForbiddenMounts,
  type RealSandboxManager,
  type RealSandboxOptions,
} from '../../src/tools/sandbox/manager.ts';
import type { RuntimeExecRequest } from '../../src/tools/sandbox/runtime.ts';
import {
  devBaseImage,
  devSmolvmCli,
  realVmDirs,
  realVmEnabled,
  removeAllVms,
  rootSh,
} from './real-vm.ts';

const { dir, maxFileBytes, saveTimeoutMs } = TOOL_OUTPUT_CONFIG;
const needs = { mounts: [], network: { allow: [] } };
const keep = { afterBytes: 32_768, afterLines: 2_000 };
const saveSmall = { afterBytes: 1, afterLines: 1 };
const dec = new TextDecoder();
const agent = asAgentId('real-tool-output');
const printBytes = (count: number) => `head -c ${String(count)} /dev/zero | tr '\\000' x`;
const sh = (script: string, ...args: string[]) => ['sh', '-c', script, 'sh', ...args];

async function run(h: SandboxHandle, argv: string[], opts: Partial<ExecRequest> = {}) {
  let stdout = '';
  let stderr = '';
  let exit: Extract<ExecEvent, { type: 'exit' }> | undefined;
  for await (const event of h.exec({ argv, timeoutMs: 10_000, ...opts })) {
    if (event.type === 'stdout') stdout += event.data;
    else if (event.type === 'stderr') stderr += event.data;
    else exit = event;
  }
  if (!exit) throw new Error('Missing command exit event');
  return { stdout, stderr, exit };
}

function pathOf(exit: Extract<ExecEvent, { type: 'exit' }>) {
  if (!exit.fullOutputPath) throw new Error(`Missing saved path: ${JSON.stringify(exit)}`);
  return exit.fullOutputPath;
}

function interceptSaves(
  m: RealSandboxManager,
  edit: (req: RuntimeExecRequest) => RuntimeExecRequest,
) {
  const exec = m.runtime.exec.bind(m.runtime);
  m.runtime.exec = (name, req) =>
    exec(name, req.user === 'root' && req.argv[2] === SAVE_FULL_OUTPUT ? edit(req) : req);
}

function changeSaveScript(req: RuntimeExecRequest, script: string): RuntimeExecRequest {
  return { ...req, argv: ['sh', '-c', script, ...req.argv.slice(3)] };
}

if (!realVmEnabled()) {
  test.skip('real-VM full command output (set ALEXAGENT_REAL_VM=1)', () => undefined);
} else {
  const dirs = realVmDirs();
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  }, 90_000);
  afterAll(async () => (await dirs).remove(), 90_000);

  async function start(opts: RealSandboxOptions = {}) {
    const d = await dirs;
    const dataDir = await d.newDataDir();
    const manager = await createRealSandboxManager(
      {
        config: DEFAULT_SANDBOX_CONFIG,
        dataDir,
        runtimeDir: d.runtimeDir,
        forbiddenMounts: lockedForbiddenMounts(),
      },
      { cliPath: devSmolvmCli(), baseImage: devBaseImage(), ...opts },
    );
    cleanup = async () => {
      try {
        // Remove the test VM before close, which would otherwise try to pause it.
        await manager.destroy(agent);
      } finally {
        try {
          await removeAllVms(manager.runtime);
        } finally {
          await manager.close({ drainMs: 0 });
          await d.removeDataDir(dataDir);
        }
      }
    };
    return { manager, handle: await manager.ensureRunning(agent, needs) };
  }

  test('1. Alex can read saved output but cannot change it or read a hidden temporary file', async () => {
    const { manager, handle } = await start();
    const ownership = await rootSh(
      manager,
      agent,
      'stat -c "%U:%G %a" /var/lib; find / -xdev -uid "$(id -u alex)" | sort',
    );
    expect(ownership).toEqual({
      code: 0,
      stdout: 'root:root 755\n/home/alex\n/home/alex/shared\n',
    });
    const path = pathOf(
      (await run(handle, ['echo', 'readable'], { keepFullOutput: saveSmall })).exit,
    );
    expect(dec.decode(await handle.readFile(path))).toBe('readable\n');
    expect((await run(handle, ['cat', path])).stdout).toBe('readable\n');
    expect((await run(handle, ['rg', '-F', 'readable', path])).stdout).toBe('readable\n');

    const hidden = `${dir}/.call-in-progress`;
    expect((await rootSh(manager, agent, `umask 077; printf partial > "${hidden}"`)).code).toBe(0);
    expect(
      await rootSh(manager, agent, `stat -c '%U:%G %a' "${dir}" "${path}" "${hidden}"`),
    ).toEqual({ code: 0, stdout: 'root:root 755\nroot:root 644\nroot:root 600\n' });

    await handle.writeFile('replacement', Uint8Array.of(120));
    for (const argv of [
      sh('printf blocked > "$1"', path),
      ['rm', path],
      ['mv', 'replacement', path],
      ['ln', '-s', '/home/alex/replacement', `${dir}/link`],
      ['mkdir', '/var/lib/tool-output-test-denied'],
      ['cat', hidden],
    ]) {
      const result = await run(handle, argv);
      expect(result.exit.code).not.toBe(0);
      expect(result.stderr).toContain('Permission denied');
    }
    expect(dec.decode(await handle.readFile(path))).toBe('readable\n');
  }, 90_000);

  test('2. Saving output preserves non-zero and signal exits', async () => {
    const { handle } = await start();
    for (const command of ['exit 3', 'kill -TERM $$']) {
      const argv = sh(`printf 'before exit\\n'; ${command}`);
      const original = await run(handle, argv);
      expect(original.exit.code).not.toBe(0);
      const saved = await run(handle, argv, { keepFullOutput: saveSmall });
      expect(saved.exit.code).toBe(original.exit.code);
      expect(saved.exit.signal).toBe(original.exit.signal);
      expect(dec.decode(await handle.readFile(pathOf(saved.exit)))).toContain('before exit\n');
    }
  }, 90_000);

  test('3. Saved output survives stop and fresh boot, including disk replacement, then Reset clears it', async () => {
    const { manager, handle } = await start();
    const path = pathOf(
      (await run(handle, ['echo', 'persistent'], { keepFullOutput: saveSmall })).exit,
    );
    const disk = await rootSh(manager, agent, 'cat /proc/mounts');
    expect(disk.stdout).toContain('/dev/vda /storage ext4');
    expect(disk.stdout).toContain('upperdir=/storage/overlays/persistent-');

    await manager.stop(agent, 'test');
    const restarted = await manager.ensureRunning(agent, needs);
    expect(dec.decode(await restarted.readFile(path))).toBe('persistent\n');
    await manager.stop(agent, 'test');
    const mount = await (await dirs).newDataDir();
    const changed = {
      ...needs,
      mounts: [{ hostPath: mount, guestPath: '/work/test', readOnly: true }],
    };
    const recreated = await manager.ensureRunning(agent, changed);
    expect(dec.decode(await recreated.readFile(path))).toBe('persistent\n');
    await manager.reset(agent);
    const reset = await manager.ensureRunning(agent, changed);
    const missing = await reset.readFile(path).catch((err: unknown) => err);
    expect(missing).toMatchObject({ code: 'no_such_file' });
  }, 90_000);

  test('4. A 6 MB print saves 5 MB with a closing line, and Stop skips saving', async () => {
    const { handle } = await start();
    const total = 6 * 1024 ** 2;
    const r = await run(handle, sh(printBytes(total)), { keepFullOutput: keep });
    expect(r.stdout.length).toBe(total);
    const saved = dec.decode(await handle.readFile(pathOf(r.exit)));
    expect(saved.slice(0, maxFileBytes)).toBe('x'.repeat(maxFileBytes));
    expect(saved.slice(maxFileBytes)).toBe('\n[saved output stopped at 5 MB]\n');

    async function stopPrinting(keepOutput: boolean) {
      const abort = new AbortController();
      let stoppedAt: number | undefined;
      let exit: ExecEvent | undefined;
      for await (const event of handle.exec({
        argv: sh(`${printBytes(1024 ** 2)}; sleep 30; ${printBytes(maxFileBytes)}`),
        timeoutMs: 10_000,
        signal: abort.signal,
        ...(keepOutput ? { keepFullOutput: keep } : {}),
      })) {
        if (stoppedAt === undefined && event.type === 'stdout') {
          stoppedAt = performance.now();
          abort.abort();
        }
        if (event.type === 'exit') exit = event;
      }
      if (stoppedAt === undefined) throw new Error('The command printed no output');
      expect(exit).toEqual({ type: 'exit', code: null, signal: 'aborted' });
      return performance.now() - stoppedAt;
    }
    const baselineMs = await stopPrinting(false);
    const savingMs = await stopPrinting(true);
    expect(savingMs).toBeLessThan(baselineMs + 1_000);
    expect((await run(handle, ['ls', '-A', dir])).stdout.trim()).toBe(
      pathOf(r.exit).slice(dir.length + 1),
    );
  }, 90_000);

  test('5. Exactly 32,768 bytes or 2,000 lines stay below the save threshold', async () => {
    const { handle } = await start();
    for (const [script, shouldSave] of [
      [printBytes(32_768), false],
      [printBytes(32_769), true],
      ["yes '' | head -n 2000", false],
      ["yes '' | head -n 2001", true],
      ["yes '' | head -n 2000; printf x", true],
    ] as const) {
      const r = await run(handle, sh(script), { keepFullOutput: keep });
      expect(r.exit.code).toBe(0);
      expect(r.exit.fullOutputError).toBeUndefined();
      if (shouldSave) expect(dec.decode(await handle.readFile(pathOf(r.exit)))).toBe(r.stdout);
      else expect(r.exit.fullOutputPath).toBeUndefined();
    }
  }, 90_000);

  const pauseTest = process.env.ALEXAGENT_SKIP_VM_PAUSE === '1' ? test.skip : test;
  pauseTest(
    '6. [requires VM pause] Pause waits for the command and its save',
    async () => {
      const { manager, handle } = await start({ freeDiskBytes: () => Promise.resolve(1e15) });
      let startedSaving = false;
      let finishedPausing = false;
      interceptSaves(manager, (req) => {
        startedSaving = true;
        return changeSaveScript(req, `sleep 1\n${SAVE_FULL_OUTPUT}`);
      });
      let paused: Promise<void> | undefined;
      let path: string | undefined;
      for await (const event of handle.exec({
        argv: sh(`printf 'start\\n'; sleep 1; ${printBytes(32_769)}`),
        timeoutMs: 10_000,
        keepFullOutput: keep,
      })) {
        if (event.type === 'stdout' && !paused) {
          paused = manager.pause(agent, 'user').then(() => {
            finishedPausing = true;
          });
          void paused.catch(() => undefined);
        }
        if (event.type === 'exit') {
          expect(startedSaving).toBe(true);
          expect(finishedPausing).toBe(false);
          path = pathOf(event);
        }
      }
      await paused;
      expect(manager.status(agent)?.state).toBe('paused');
      const resumed = await manager.ensureRunning(agent, needs);
      expect(dec.decode(await resumed.readFile(path ?? ''))).toBe('start\n' + 'x'.repeat(32_769));
    },
    90_000,
  );

  test('The command deadline and Stop during a save preserve the finished command result', async () => {
    const { manager, handle } = await start();
    const abort = new AbortController();
    const saving = Promise.withResolvers<undefined>();
    let stop = false;
    interceptSaves(manager, (req) => {
      if (stop) saving.resolve(undefined);
      return changeSaveScript(req, `sleep 2\n${SAVE_FULL_OUTPUT}`);
    });
    const argv = sh('printf output; exit 3');
    const first = await run(handle, argv, { keepFullOutput: saveSmall, timeoutMs: 1_000 });
    const firstPath = pathOf(first.exit);
    expect(first.exit.code).toBe(3);
    expect(first.exit.signal).toBeUndefined();
    stop = true;
    const pending = run(handle, argv, { keepFullOutput: saveSmall, signal: abort.signal });
    await saving.promise;
    abort.abort();
    expect((await pending).exit).toEqual({ type: 'exit', code: 3, fullOutputError: 'cancelled' });
    expect((await run(handle, ['ls', '-A', dir])).stdout.trim()).toBe(
      firstPath.slice(dir.length + 1),
    );
  }, 90_000);

  test('Stop at publication returns no path, even if the complete file remains', async () => {
    const { manager, handle } = await start();
    const target = Promise.withResolvers<string>();
    interceptSaves(manager, (req) => {
      const path = req.argv[5];
      if (!path) throw new Error('Missing save destination');
      target.resolve(path);
      const script = SAVE_FULL_OUTPUT.replace('\nlinked=1\n', '\nlinked=1\nsleep 20\n');
      return changeSaveScript(req, script);
    });
    const abort = new AbortController();
    const pending = run(handle, ['echo', 'complete'], {
      keepFullOutput: saveSmall,
      signal: abort.signal,
    });
    const path = await target.promise;
    try {
      const published = await rootSh(
        manager,
        agent,
        `for i in $(seq 1 60); do [ -f "${path}" ] && exit 0; sleep 0.05; done; exit 1`,
      );
      expect(published.code).toBe(0);
    } finally {
      abort.abort();
    }
    expect((await pending).exit).toEqual({ type: 'exit', code: 0, fullOutputError: 'cancelled' });
    const remaining = await rootSh(manager, agent, `if [ -f "${path}" ]; then cat "${path}"; fi`);
    expect(remaining.code).toBe(0);
    expect(['', 'complete\n']).toContain(remaining.stdout);
  }, 90_000);

  test('7. Low disk and save timeout return codes without changing the command result', async () => {
    const { manager, handle } = await start({ saveToolOutputTimeoutMsForTest: 500 });
    let lowDisk = true;
    interceptSaves(manager, (req) => {
      if (!lowDisk) return changeSaveScript(req, `sleep 5\n${SAVE_FULL_OUTPUT}`);
      const argv = [...req.argv];
      argv[7] = String(Number.MAX_SAFE_INTEGER);
      return { ...req, argv };
    });
    const argv = sh('printf output; exit 3');
    for (const error of ['disk_low', 'timeout'] as const) {
      const r = await run(handle, argv, { keepFullOutput: saveSmall });
      expect(r.exit).toEqual({ type: 'exit', code: 3, fullOutputError: error });
      expect((await run(handle, ['ls', '-A', dir])).stdout).toBe('');
      lowDisk = false;
    }
  }, 90_000);

  test('8. Guest setup removes hidden leftovers from a crashed save', async () => {
    const { manager, handle } = await start();
    const saved = pathOf((await run(handle, ['echo', 'kept'], { keepFullOutput: saveSmall })).exit);
    expect(
      (await rootSh(manager, agent, `(umask 077; printf partial > "${dir}/.call-crashed")`)).code,
    ).toBe(0);
    await manager.stop(agent, 'test');
    const restarted = await manager.ensureRunning(agent, needs);
    expect((await run(restarted, ['ls', '-A', dir])).stdout.trim()).toBe(
      saved.slice(dir.length + 1),
    );
    expect(dec.decode(await restarted.readFile(saved))).toBe('kept\n');
  }, 90_000);

  test('9. The root save accepts 5 MB through machine exec stdin within the save limit', async () => {
    const { manager, handle } = await start();
    let startedAt: number | undefined;
    interceptSaves(manager, (req) => {
      startedAt = performance.now();
      expect(req.stdin).toBeInstanceOf(Uint8Array);
      expect(req.stdin instanceof Uint8Array && req.stdin.byteLength).toBe(maxFileBytes);
      return req;
    });
    const result = await run(handle, sh(printBytes(maxFileBytes)), { keepFullOutput: keep });
    if (startedAt === undefined) throw new Error('Root save did not start');
    const ms = Math.round(performance.now() - startedAt);
    console.log(`[measure] 5 MiB tool output save: ${String(ms)} ms`);
    expect(ms).toBeLessThan(saveTimeoutMs);
    expect(result.stdout).toBe('x'.repeat(maxFileBytes));
    expect(dec.decode(await handle.readFile(pathOf(result.exit)))).toBe(result.stdout);
  }, 90_000);

  test('10. The guest hard link fails on a taken name and leaves the existing file untouched', async () => {
    const { manager, handle } = await start();
    const path = pathOf((await run(handle, ['echo', 'first'], { keepFullOutput: saveSmall })).exit);
    interceptSaves(manager, (req) => {
      const argv = [...req.argv];
      argv[5] = path;
      return { ...req, argv };
    });
    expect((await run(handle, ['echo', 'second'], { keepFullOutput: saveSmall })).exit).toEqual({
      type: 'exit',
      code: 0,
      fullOutputError: 'failed',
    });
    expect((await run(handle, ['ls', '-A', dir])).stdout.trim()).toBe(path.slice(dir.length + 1));
    expect(dec.decode(await handle.readFile(path))).toBe('first\n');
  }, 90_000);

  test('The guest trims old saves and stale temporary files while retaining fresh temporary files', async () => {
    const { manager, handle } = await start();
    const seeded = await rootSh(
      manager,
      agent,
      [
        'set -e',
        `cd "${dir}"`,
        'truncate -s 2 .call-stale call-newer.txt',
        'truncate -s 20 .call-fresh',
        `truncate -s ${String(TOOL_OUTPUT_CONFIG.maxTotalBytes - 24)} call-old.txt`,
        "touch -d '120 seconds ago' .call-stale",
        "touch -d '45 seconds ago' .call-fresh",
        "touch -d '10 seconds ago' call-old.txt",
      ].join('\n'),
    );
    expect(seeded.code).toBe(0);
    const path = pathOf((await run(handle, ['echo', 'new'], { keepFullOutput: saveSmall })).exit);
    const listing = (await run(handle, ['ls', '-A', dir])).stdout.trim().split('\n');
    expect(listing).toEqual(['.call-fresh', 'call-newer.txt', path.slice(dir.length + 1)].sort());
  }, 90_000);
}
