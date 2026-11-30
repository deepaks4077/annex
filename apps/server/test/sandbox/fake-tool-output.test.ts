import { afterEach, expect, test } from 'bun:test';
import { TOOL_OUTPUT_CONFIG } from '../../src/tools/sandbox/config.ts';
import {
  asAgentId,
  type ExecRequest,
  type SandboxHandle,
} from '../../src/tools/sandbox/contract.ts';
import {
  createFakeSandboxManager,
  type FakeSandboxManager,
  type FakeSandboxOptions,
} from '../../src/tools/sandbox/fake.ts';
import { MIN_GUEST_FREE_BYTES } from '../../src/tools/sandbox/guest-guards.ts';

const { dir, maxTotalBytes } = TOOL_OUTPUT_CONFIG;
const needs = { network: { allow: [] }, mounts: [] };
const agent = asAgentId('tool-output-test');
const managers: FakeSandboxManager[] = [];
const make = (options?: FakeSandboxOptions) => {
  const manager = createFakeSandboxManager(options);
  managers.push(manager);
  return manager;
};
afterEach(async () => {
  for (const manager of managers.splice(0)) {
    await manager.destroy(agent);
    await manager.close({ drainMs: 0 });
  }
});

const request = {
  argv: ['echo', 'saved'],
  timeoutMs: 10_000,
  keepFullOutput: { afterBytes: 1, afterLines: 1 },
};

async function exit(handle: SandboxHandle, req: ExecRequest = request) {
  let result;
  for await (const event of handle.exec(req)) if (event.type === 'exit') result = event;
  return result;
}

async function list(handle: SandboxHandle) {
  let listing = '';
  for await (const event of handle.exec({ argv: ['ls', dir], timeoutMs: 1_000 }))
    if (event.type === 'stdout') listing += event.data;
  return listing.trim().split('\n').filter(Boolean);
}

test('trims at 100 MB, removing oldest files and skipping fresh hidden files', async () => {
  const now = 120_000;
  const first = make({ now: () => now });
  await first.ensureRunning(agent, needs);
  await first.stop(agent, 'test');
  await first.close({ drainMs: 0 });
  const savedState = first.saveState();
  const disk = savedState[0];
  if (!disk) throw new Error('Missing fake sandbox disk');
  const files = [
    ['.call-leftover', 2, 0],
    ['.call-in-progress', 20, now - 59_000],
    ['call-old.txt', maxTotalBytes - 24, now - 10_000],
    ['call-newer.txt', 2, now - 1_000],
  ] as const;
  const times = new Map<string, number>();
  disk.toolOutputMtimes = times;
  for (const [name, size, mtime] of files) {
    const path = `${dir}/${name}`;
    disk.files.set(path, new Uint8Array(size));
    times.set(path, mtime);
  }
  const manager = make({ savedState, now: () => now });
  const handle = await manager.ensureRunning(agent, needs);
  const result = await exit(handle);
  const path = result?.fullOutputPath;
  if (!path) throw new Error('Missing saved file');
  expect(await list(handle)).toEqual(
    ['.call-in-progress', 'call-newer.txt', path.slice(dir.length + 1)].sort(),
  );
});

test('reports write failure with the original non-zero exit code and no path', async () => {
  const manager = make({
    toolOutputForTest: { error: 'failed' },
    commands: {
      fail: () =>
        Promise.resolve([
          { type: 'stderr', data: 'too much output' },
          { type: 'exit', code: 3 },
        ]),
    },
  });
  const handle = await manager.ensureRunning(agent, needs);
  expect(await exit(handle, { ...request, argv: ['fail'] })).toEqual({
    type: 'exit',
    code: 3,
    fullOutputError: 'failed',
  });
  expect(await list(handle)).toEqual([]);
});

test('a delayed save cannot time out a command that already finished', async () => {
  const manager = make({ toolOutputForTest: { delayMs: 100 } });
  const handle = await manager.ensureRunning(agent, needs);
  const result = await exit(handle, { ...request, timeoutMs: 30 });
  expect(result).toMatchObject({ type: 'exit', code: 0 });
  expect(result?.fullOutputPath).toMatch(/\/call-.*\.txt$/);
  expect(result?.fullOutputError).toBeUndefined();
});

test('the save deadline has its own error code and leaves no file', async () => {
  const manager = make({ toolOutputForTest: { delayMs: 5_000, timeoutMs: 20 } });
  const handle = await manager.ensureRunning(agent, needs);
  expect(await exit(handle)).toEqual({ type: 'exit', code: 0, fullOutputError: 'timeout' });
  expect(await list(handle)).toEqual([]);
});

for (const action of ['Stop', 'destroy'] as const) {
  test(`${action} cancels a save immediately and preserves the command exit code`, async () => {
    const saving = Promise.withResolvers<undefined>();
    const manager = make({
      toolOutputForTest: { delayMs: 8_000, onSaveStart: () => saving.resolve(undefined) },
    });
    const handle = await manager.ensureRunning(agent, needs);
    const abort = new AbortController();
    const pending = exit(handle, { ...request, signal: abort.signal });
    await saving.promise;
    const start = performance.now();
    const destroyed = action === 'destroy' ? manager.destroy(agent) : undefined;
    if (action === 'Stop') abort.abort();
    expect(await pending).toEqual({ type: 'exit', code: 0, fullOutputError: 'cancelled' });
    await destroyed;
    expect(performance.now() - start).toBeLessThan(1_000);
    if (action === 'Stop') expect(await list(handle)).toEqual([]);
  });
}

test('rejects a taken name without changing the saved file or leaving a temporary file', async () => {
  const manager = make({
    toolOutputForTest: { uuid: () => '00000000-0000-4000-8000-000000000000' },
  });
  const handle = await manager.ensureRunning(agent, needs);
  const first = await exit(handle);
  const path = first?.fullOutputPath;
  if (!path) throw new Error('Missing saved file');
  expect(await exit(handle, { ...request, argv: ['echo', 'replacement'] })).toEqual({
    type: 'exit',
    code: 0,
    fullOutputError: 'failed',
  });
  expect(await list(handle)).toEqual([path.slice(dir.length + 1)]);
  expect(new TextDecoder().decode(await handle.readFile(path))).toBe('saved\n');
});

test('rejects a save that leaves less than the guest health floor', async () => {
  const manager = make({ guestFreeBytes: MIN_GUEST_FREE_BYTES + 5 });
  const handle = await manager.ensureRunning(agent, needs);
  expect(await exit(handle)).toEqual({ type: 'exit', code: 0, fullOutputError: 'disk_low' });
  expect(await list(handle)).toEqual([]);
  const exact = await make({ guestFreeBytes: MIN_GUEST_FREE_BYTES + 6 }).ensureRunning(
    agent,
    needs,
  );
  expect((await exit(exact))?.fullOutputPath).toMatch(/\/call-.*\.txt$/);
});
