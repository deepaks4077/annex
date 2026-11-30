import { afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config.ts';
import {
  defaultDataDir,
  defaultRuntimeDir,
  sandboxOwnerId,
} from '../../src/runtime/sandbox-paths.ts';
import { openDatabase } from '../../src/runtime/sqlite.ts';
import { asAgentId, DEFAULT_SANDBOX_CONFIG } from '../../src/tools/sandbox/contract.ts';
import {
  createRealSandboxManager,
  type RealSandboxManager,
} from '../../src/tools/sandbox/manager.ts';
import { clearedNotice } from '../../src/tools/sandbox/notices.ts';
import { SandboxRecords, type SandboxRecord } from '../../src/tools/sandbox/records.ts';
import {
  ownsVm,
  type RuntimeOwnership,
  type RuntimeState,
  type SandboxRuntime,
} from '../../src/tools/sandbox/runtime.ts';
import { createSmolvmRuntime } from '../../src/tools/sandbox/smolvm.ts';

const dirs: string[] = [];
const managers: RealSandboxManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.close({ drainMs: 0 });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const temp = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aa-isolation-'));
  dirs.push(dir);
  return dir;
};
const marked = (ownerId: string) => `aa-${ownerId}-0123456789ab`;

function fakeRuntime() {
  const vms = new Map<string, RuntimeState>();
  const removed: string[] = [];
  const touched: string[] = [];
  let swept: RuntimeOwnership | undefined;
  const runtime: SandboxRuntime = {
    kind: 'fake-runtime',
    version: '0',
    image: 'local',
    checkImage: () => Promise.resolve(),
    create: (name) => {
      vms.set(name, 'running');
      return Promise.resolve();
    },
    start: (name) => {
      touched.push(name);
      vms.set(name, 'running');
      return Promise.resolve();
    },
    pause: (name) => {
      touched.push(name);
      vms.set(name, 'paused');
      return Promise.resolve();
    },
    resume: (name) => {
      touched.push(name);
      vms.set(name, 'running');
      return Promise.resolve();
    },
    stop: (name) => {
      touched.push(name);
      vms.set(name, 'stopped');
      return Promise.resolve();
    },
    restartFromDisk: (name) => {
      touched.push(name);
      vms.set(name, 'running');
      return Promise.resolve();
    },
    reset: (name) => {
      touched.push(name);
      vms.set(name, 'running');
      return Promise.resolve();
    },
    health: () => Promise.resolve({ ok: true }),
    remove: (name) => {
      removed.push(name);
      vms.delete(name);
      return Promise.resolve();
    },
    exec: () => {
      throw new Error('unexpected exec');
    },
    killStrayCommands: (name) => {
      touched.push(name);
      return Promise.resolve({ host: 0, guest: 0 });
    },
    list: () => Promise.resolve([...vms].map(([name, state]) => ({ name, state, raw: state }))),
    diskUsage: () => Promise.resolve(0),
    addAllowedHosts: () => Promise.resolve(true),
    sweepLeftovers: (scope) => {
      swept = scope;
      return Promise.resolve([]);
    },
    snapshotFiles: () => Promise.resolve([]),
  };
  return { runtime, vms, removed, touched, swept: () => swept };
}

function record(runtimeName: string, state: SandboxRecord['state']): SandboxRecord {
  return {
    agentId: runtimeName,
    runtime: 'fake-runtime',
    runtimeName,
    state,
    stateChangedAt: 0,
    imageDigest: null,
    memoryMb: 1024,
    cpus: 2,
    mounts: [],
    network: { allow: [] },
    activity: 'active',
    lastActiveAt: 0,
    lastUsedAt: null,
    pausedAt: null,
    awaitingUserUntil: null,
    lastToolCallId: null,
    notice: null,
    clearNoticePending: false,
    clearFailed: false,
    diskBytes: 100,
    error: null,
    pausedProcesses: [],
    runningToolCalls: [],
  };
}

test('upgrading records gives existing sandboxes without a reported use a fresh clear-away period', async () => {
  const dataDir = await temp();
  const path = join(dataDir, 'sandboxes.sqlite');
  const now = Date.now();
  const { unusedClearAfterMs } = DEFAULT_SANDBOX_CONFIG;
  const inactiveSince = now - unusedClearAfterMs - 1_000;
  const reportedAt = now - 60_000;
  const old = new SandboxRecords(path);
  old.save({ ...record('old', 'stopped'), lastActiveAt: inactiveSince });
  old.save({ ...record('recent', 'stopped'), lastActiveAt: now });
  old.save({
    ...record('reported', 'stopped'),
    lastActiveAt: inactiveSince,
    lastUsedAt: reportedAt,
  });
  old.save(record('deleting', 'deleting'));
  old.save(record('deleted', 'deleted'));
  old.close();

  // Recreate the version 3 schema so the next open follows the upgrade path from mvp.
  const oldDb = openDatabase(path);
  oldDb.run(`
    ALTER TABLE sandboxes DROP COLUMN paused_at;
    ALTER TABLE sandboxes DROP COLUMN clear_notice_pending;
    ALTER TABLE sandboxes DROP COLUMN clear_failed;
    PRAGMA user_version = 3;
  `);
  oldDb.close();

  const beforeUpgrade = Math.floor(Date.now() / 1_000) * 1_000;
  const upgraded = new SandboxRecords(path);
  let upgradeTime: number;
  try {
    const lastUse = Object.fromEntries(upgraded.all().map((r) => [r.agentId, r.lastUsedAt]));
    upgradeTime = lastUse.old ?? 0;
    expect(upgradeTime).toBeGreaterThanOrEqual(beforeUpgrade);
    expect(upgradeTime).toBeLessThanOrEqual(Date.now());
    expect(lastUse).toEqual({
      old: upgradeTime,
      recent: upgradeTime,
      reported: reportedAt,
      deleting: null,
      deleted: null,
    });
  } finally {
    upgraded.close();
  }
  const f = fakeRuntime();
  for (const name of ['old', 'recent', 'reported', 'deleting']) f.vms.set(name, 'stopped');
  const m = await createRealSandboxManager(
    {
      dataDir,
      runtimeDir: join(dataDir, 'rt'),
      config: DEFAULT_SANDBOX_CONFIG,
      forbiddenMounts: [],
    },
    { runtime: f.runtime, log: () => undefined },
  );
  managers.push(m);
  await m.reconcileOnBoot();
  expect(m.status(asAgentId('old'))).toMatchObject({
    state: 'stopped',
    lastUsedAt: upgradeTime,
    clearsAt: upgradeTime + unusedClearAfterMs,
  });
  expect(f.vms.has('old')).toBe(true);
  expect(m.status(asAgentId('recent'))?.state).toBe('stopped');
  expect(m.status(asAgentId('reported'))?.state).toBe('stopped');
});

test('clear-away backs off after remove errors and persists a broken state after four failures', async () => {
  const dataDir = await temp();
  const path = join(dataDir, 'sandboxes.sqlite');
  const agent = asAgentId('stuck');
  const f = fakeRuntime();
  f.vms.set(agent, 'stopped');
  const records = new SandboxRecords(path);
  // Simulate a restart while an automatic removal was in progress.
  records.save({
    ...record(agent, 'deleting'),
    lastUsedAt: 0,
    notice: clearedNotice(),
  });
  records.close();
  const attempts: number[] = [];
  const error = 'Could not remove the test VM';
  f.runtime.remove = () => {
    attempts.push(Date.now());
    return Promise.reject(new Error(error));
  };
  const open = async () => {
    const m = await createRealSandboxManager(
      {
        dataDir,
        runtimeDir: join(dataDir, 'rt'),
        config: DEFAULT_SANDBOX_CONFIG,
        forbiddenMounts: [],
      },
      { runtime: f.runtime, log: () => undefined },
    );
    managers.push(m);
    return m;
  };
  const first = await open();
  const broken = Promise.withResolvers<undefined>();
  const unsubscribe = first.onStatusChange((status) => {
    if (status.state === 'broken') broken.resolve(undefined);
  });
  try {
    await first.reconcileOnBoot();
    expect(attempts).toHaveLength(1);
    expect(first.status(agent)?.state).toBe('deleting');
    await broken.promise;
  } finally {
    unsubscribe();
  }
  expect(attempts).toHaveLength(4);
  const [firstAt, secondAt, thirdAt, fourthAt] = attempts as [number, number, number, number];
  expect(secondAt - firstAt).toBeGreaterThanOrEqual(1_000);
  expect(thirdAt - secondAt).toBeGreaterThanOrEqual(2_000);
  expect(fourthAt - thirdAt).toBeGreaterThanOrEqual(4_000);
  expect(first.status(agent)).toMatchObject({ state: 'broken', lastUsedAt: 0, clearsAt: null });
  expect(first.status(agent)?.notice).toBeUndefined();
  await first.close();
  const saved = new SandboxRecords(path);
  try {
    expect(saved.all()).toMatchObject([{ state: 'broken', error, clearFailed: true }]);
  } finally {
    saved.close();
  }
  const second = await open();
  expect((await second.reconcileOnBoot()).broken).toEqual([agent]);
  expect(attempts).toHaveLength(4);
  expect(f.vms.has(agent)).toBe(true);
}, 20_000);

test('boot leaves foreign and unknown VMs untouched, adopts recorded legacy VMs and completes our deleting rows', async () => {
  const dataDir = await temp();
  const ownerId = sandboxOwnerId(dataDir);
  const foreign = marked('ffffffffffff');
  const ours = marked(ownerId);
  const f = fakeRuntime();
  for (const name of ['alegacy01', 'adeleting', foreign, 'unknown', ours])
    f.vms.set(name, 'running');
  const records = new SandboxRecords(join(dataDir, 'sandboxes.sqlite'));
  records.save(record('alegacy01', 'running'));
  records.save(record('adeleting', 'deleting'));
  records.close();
  const lines: unknown[] = [];
  const m = await createRealSandboxManager(
    {
      dataDir,
      runtimeDir: join(dataDir, 'rt'),
      config: DEFAULT_SANDBOX_CONFIG,
      forbiddenMounts: [],
    },
    {
      runtime: f.runtime,
      freeDiskBytes: () => Promise.resolve(500 * 1024 ** 3),
      log: (msg, extra) => lines.push({ msg, ...extra }),
    },
  );
  managers.push(m);
  const report = await m.reconcileOnBoot();
  expect(report.adopted).toEqual([asAgentId('alegacy01')]);
  expect(report.removedOrphans).toEqual([ours]);
  expect(f.removed).toEqual(['adeleting', ours]);
  expect(f.touched).toEqual(['alegacy01']);
  expect(m.runtimeNameOf(asAgentId('alegacy01'))).toBe('alegacy01');
  expect(f.vms.has(foreign)).toBe(true);
  expect(f.vms.has('unknown')).toBe(true);
  expect(f.swept()).toEqual({ ownerId, recordedNames: ['alegacy01', 'adeleting'] });
  expect(lines).toEqual([
    { msg: 'sandbox: runtime reconciled', runtimeDir: join(dataDir, 'rt'), unownedVms: 2 },
  ]);
  const handle = await m.ensureRunning(asAgentId('new-agent'), {
    network: { allow: [] },
    mounts: [],
  });
  expect(ownsVm({ ownerId, recordedNames: [] }, m.runtimeNameOf(handle.agentId) ?? '')).toBe(true);
});

test('sweep removes only owned dead leftovers, preserving foreign, unmarked and active build files', async () => {
  const runtimeDir = await mkdtemp('/tmp/aa-sweep-');
  dirs.push(runtimeDir);
  const ownerId = '123456789abc';
  const own = marked(ownerId);
  const foreign = marked('ffffffffffff');
  const live = `aa-${ownerId}-111111111111`;
  const cli = join(runtimeDir, 'fake-smolvm');
  await writeFile(cli, `#!/bin/sh\nprintf '%s' '[{"name":"${live}","state":"running"}]'\n`, {
    mode: 0o700,
  });
  const runtime = await createSmolvmRuntime({
    cliPath: cli,
    runtimeDir,
    ownerId,
    image: { path: '/unused', sha256: '', ref: 'unused' },
  });
  const vms = 'Library/Caches/smolvm/vms';
  const deadPid = 2147483647;
  const ownBuild = `images/.build-${ownerId}-${deadPid}-dead`;
  const ownRam = `tmp-${ownerId}/smolvm-guest-ram-${deadPid}-dead`;
  const gone = [
    `${vms}/.${own}.pause.lock`,
    `${vms}/.alegacy.pause.lock`,
    `rescue/${own}/disk`,
    ownBuild,
    ownRam,
  ];
  const kept = [
    `${vms}/.${foreign}.pause.lock`,
    `${vms}/.unknown.pause.lock`,
    `${vms}/.${live}.pause.lock`,
    `rescue/${foreign}/disk`,
    'rescue/unknown/disk',
    'images/.build-unknown',
    `images/.build-${ownerId}-${process.pid}-active`,
    `images/.build-ffffffffffff-${deadPid}-dead`,
    `tmp-ffffffffffff/smolvm-guest-ram-${deadPid}-dead`,
    `tmp/smolvm-guest-ram-${deadPid}-legacy`,
  ];
  for (const path of [...gone, ...kept]) {
    const full = join(runtimeDir, path);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, 'keep or remove');
  }
  expect(await runtime.sweepLeftovers()).toEqual([]);
  await runtime.sweepLeftovers({ ownerId, recordedNames: ['alegacy'] });
  for (const path of gone) expect(existsSync(join(runtimeDir, path))).toBe(false);
  for (const path of kept) expect(existsSync(join(runtimeDir, path))).toBe(true);
});

test('default runtime preserves the live folder, isolates other data folders and fits long home paths', async () => {
  const home = await temp();
  const live = defaultDataDir(home);
  expect(defaultRuntimeDir(live, home)).toBe(join(home, 'Library/Caches/aart'));
  const a = join(home, 'data-a');
  const b = join(home, 'data-b');
  expect(defaultRuntimeDir(a, home)).not.toBe(defaultRuntimeDir(b, home));
  expect(Buffer.byteLength(defaultRuntimeDir(a, home))).toBeLessThanOrEqual(47);
  expect(defaultRuntimeDir(a, `${home}/${'long'.repeat(30)}`)).toMatch(
    /^\/tmp\/aa-\d+-[0-9a-f]{12}$/,
  );
  const link = join(home, 'alias');
  await symlink(home, link);
  expect(sandboxOwnerId(join(link, 'data-a'))).toBe(sandboxOwnerId(a));
  expect(defaultRuntimeDir(join(link, 'data-a'), home)).toBe(defaultRuntimeDir(a, home));
  expect(loadConfig({}).runtimeDir).toBe(join(defaultDataDir(), '../../Caches/aart'));
  expect(loadConfig({ ALEXAGENT_DATA_DIR: a }).runtimeDir).not.toBe(loadConfig({}).runtimeDir);
  expect(loadConfig({ ALEXAGENT_DATA_DIR: a }).runtimeDir).not.toBe(
    loadConfig({ ALEXAGENT_DATA_DIR: b }).runtimeDir,
  );
  expect(
    loadConfig({ ALEXAGENT_DATA_DIR: a, ALEXAGENT_RUNTIME_DIR: '/tmp/explicit-aa' }).runtimeDir,
  ).toBe('/tmp/explicit-aa');
});
