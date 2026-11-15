/**
 * owner decision 2026-11-12: if the free disk minus `minFreeHostDiskGb` can't hold
 * `totalDiskLimitGb`, the manager warns (a log line and a warning the UI can show) and
 * still starts. Runs without a VM: the runtime is a stub that is never asked to do work.
 */
import { afterEach, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { DEFAULT_SANDBOX_CONFIG } from '../../src/tools/sandbox/contract.ts';
import { createRealSandboxManager } from '../../src/tools/sandbox/manager.ts';
import type { SandboxRuntime } from '../../src/tools/sandbox/runtime.ts';
import { testSandboxDirs } from '../fakes/fake-sandbox-manager.ts';

const GIB = 1024 ** 3;
const unused = () => Promise.reject(new Error('not used in this test'));
const stubRuntime: SandboxRuntime = {
  kind: 'stub',
  version: '0',
  image: 'stub',
  checkImage: unused,
  create: unused,
  start: unused,
  pause: unused,
  resume: unused,
  stop: unused,
  restartFromDisk: unused,
  reset: unused,
  health: unused,
  remove: unused,
  exec: () => {
    throw new Error('not used in this test');
  },
  killStrayCommands: unused,
  list: () => Promise.resolve([]),
  diskUsage: () => Promise.resolve(0),
  addAllowedHosts: unused,
  sweepLeftovers: () => Promise.resolve([]),
  snapshotFiles: () => Promise.resolve([]),
};

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const make = async (freeGb: number) => {
  const { dataDir, runtimeDir } = testSandboxDirs();
  dirs.push(dataDir, runtimeDir);
  const lines: { msg: string; extra?: Record<string, unknown> }[] = [];
  const m = await createRealSandboxManager(
    { config: DEFAULT_SANDBOX_CONFIG, dataDir, runtimeDir, forbiddenMounts: [] },
    {
      runtime: stubRuntime,
      freeDiskBytes: () => Promise.resolve(freeGb * GIB),
      log: (msg, extra) => lines.push({ msg, ...(extra ? { extra } : {}) }),
    },
  );
  return { m, lines };
};

test('the default keeps 100 GB of the Mac free', () => {
  expect(DEFAULT_SANDBOX_CONFIG.minFreeHostDiskGb).toBe(100);
});

test('too little free disk: the manager warns and still starts', async () => {
  const { m, lines } = await make(105); // 105 - 100 = 5 GB usable, under the 10 GB allowance
  const [w] = m.hostWarnings();
  expect(w?.kind).toBe('low-host-disk');
  expect(w?.message).toContain('105 GB free');
  expect(w?.message).toContain('use 5 GB of their 10 GB');
  expect(lines.map((l) => l.msg)).toEqual(['sandbox: low host disk']);
  expect(m.list()).toEqual([]); // it started and works
  await m.close({ drainMs: 0 });
});

test('enough free disk: no warning', async () => {
  const { m, lines } = await make(500);
  expect(m.hostWarnings()).toEqual([]);
  expect(lines).toEqual([]);
  await m.close({ drainMs: 0 });
});
