import { afterEach, expect, test } from 'bun:test';
import { asAgentId, DEFAULT_SANDBOX_CONFIG } from '../../src/tools/sandbox/contract.ts';
import {
  createFakeSandboxManager,
  type FakeSandboxManager,
  type FakeSandboxOptions,
} from '../../src/tools/sandbox/fake.ts';

const NO_NET = { network: { allow: [] }, mounts: [] };
const managers: FakeSandboxManager[] = [];
const make = (options?: FakeSandboxOptions) => {
  const manager = createFakeSandboxManager(options);
  managers.push(manager);
  return manager;
};
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.close({ drainMs: 0 });
});

test('paused and unused deadlines survive restart and run if due while closed', async () => {
  const config = DEFAULT_SANDBOX_CONFIG;
  const { pausedToStoppedAfterMs, unusedClearAfterMs } = config;
  const usedAt = 1_000;
  const pausedAt = 2_000;
  let time = usedAt;
  const now = () => time;
  const agent = asAgentId('restart');
  let m = make({ now });
  const h = await m.ensureRunning(agent, NO_NET);
  await h.writeFile('shared/kept', Uint8Array.of(42));
  m.noteUse(agent, usedAt);
  time = pausedAt;
  await m.pause(agent, 'user');

  const restartAt = async (at: number) => {
    await m.close({ drainMs: 0 });
    time = at;
    m = make({ now, savedState: m.saveState() });
    await m.reconcileOnBoot();
  };

  const stopAt = pausedAt + pausedToStoppedAfterMs;
  const clearsAt = usedAt + unusedClearAfterMs;
  await restartAt(stopAt - 1);
  expect(m.status(agent)).toMatchObject({ state: 'paused', lastUsedAt: usedAt, clearsAt });
  await restartAt(stopAt);
  expect(m.status(agent)).toMatchObject({
    state: 'stopped',
    diskBytes: 1,
    lastUsedAt: usedAt,
    clearsAt,
  });
  await restartAt(clearsAt - 1);
  expect(m.status(agent)?.state).toBe('stopped');
  await restartAt(clearsAt);
  const tombstone = m.status(agent);
  expect(tombstone).toMatchObject({
    state: 'deleted',
    diskBytes: 0,
    lastUsedAt: null,
    clearsAt: null,
    notice: { kind: 'cleared' },
  });
  await restartAt(clearsAt + 1);
  expect(m.status(agent)).toEqual(tombstone);
  expect((await m.ensureRunning(agent, NO_NET)).notice?.kind).toBe('cleared');
});

test('first start creates ~/shared and fresh starts keep the existing directory', async () => {
  const m = make();
  const agent = asAgentId('shared');
  const h = await m.ensureRunning(agent, NO_NET);
  const exists = async (handle: typeof h, path: string) => {
    for await (const event of handle.exec({ argv: ['test', '-d', path], timeoutMs: 1_000 })) {
      if (event.type === 'exit') return event.code === 0;
    }
    return false;
  };
  expect(await exists(h, 'shared')).toBe(true);
  expect(await exists(h, '/work')).toBe(true);
  await h.writeFile('shared/file', Uint8Array.of(42));
  await m.stop(agent, 'test');
  const restarted = await m.ensureRunning(agent, NO_NET);
  expect(await restarted.readFile('shared/file')).toEqual(Uint8Array.of(42));
});

test('fake disk headroom counts the bytes in all sandboxes, including stopped ones', async () => {
  const m = make({ config: { ...DEFAULT_SANDBOX_CONFIG, totalDiskLimitGb: 1 } });
  const a = asAgentId('a');
  const b = asAgentId('b');
  await (await m.ensureRunning(a, NO_NET)).writeFile('shared/a', new Uint8Array(3));
  await (await m.ensureRunning(b, NO_NET)).writeFile('shared/b', new Uint8Array(5));
  await m.stop(b, 'test');
  expect(await m.diskHeadroom(a)).toBe(1024 ** 3 - 8);
});

test('finished follows the idle pause timer', async () => {
  const config = { ...DEFAULT_SANDBOX_CONFIG, idlePauseAfterMs: 60_000 };
  let time = 1_000;
  const m = make({ config, now: () => time });
  const agent = asAgentId('finished');
  await m.ensureRunning(agent, NO_NET);
  m.noteActivity(agent, 'finished');
  await m.reconcileOnBoot();
  expect(m.status(agent)?.state).toBe('running');
  time += config.idlePauseAfterMs;
  await m.reconcileOnBoot();
  expect(m.status(agent)?.state).toBe('paused');
  expect(m.status(agent)?.clearsAt).toBeNull();
});
