/**
 * Invariant 4 and: a step cut off by a crash is reported `interrupted` and is
 * never run again; leftover `tool_processes` rows are swept at startup.
 */
import { afterAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ConversationSummary } from '@alexagent/protocol';
import { openDatabase } from '../src/runtime/sqlite.ts';
import { openEvents, stagingDirFor, startAgent, tempDir } from './helpers.ts';
import { authedFetch, SUBPROCESS_ENV } from './helpers.ts';

const fetch = authedFetch();
import { answered, liveStep, spiedSandbox, stepItem } from './tool-helpers.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('(e) a leftover tool_processes row is swept at startup and its conversation reopened', async () => {
  const first = await startAgent(undefined, {}, spiedSandbox({ allowAll: true }).parts);
  dirs.push(first.dataDir);
  const conv = await first.create();
  first.db
    .query(
      `INSERT INTO tool_processes (id, conversation_id, tool_call_id, location, started_at)
       VALUES ('row-1', ?, 'call-1', 'vm', '2026-11-11T00:00:00Z')`,
    )
    .run(conv.id);
  await first.dispose(false);

  const second = await startAgent(first.dataDir, {}, spiedSandbox({ allowAll: true }).parts);
  expect(second.booted.swept.interrupted).toEqual([
    { conversationId: conv.id, toolCallId: 'call-1' },
  ]);
  expect(second.db.query('SELECT COUNT(*) AS n FROM tool_processes').get()).toEqual({ n: 0 });
  expect(second.pool.runState(conv.id)).toBeDefined(); // reopened, so Pi settles any cut-off step
  await second.dispose(false);
});

const port = 4900 + Math.floor(Math.random() * 400);
const base = `http://127.0.0.1:${port}`;
const headers = { origin: base, 'content-type': 'application/json' };
const main = join(import.meta.dir, '..', 'src', 'main.ts');

function startServer(dataDir: string) {
  return Bun.spawn(['bun', main], {
    env: {
      ...process.env,
      ...SUBPROCESS_ENV,
      ALEXAGENT_DATA_DIR: dataDir,
      ALEXAGENT_RUNTIME_DIR: join(dataDir, 'rt'),
      ALEXAGENT_STAGING_DIR: stagingDirFor(dataDir),
      ALEXAGENT_SANDBOX: 'fake', // the real-VM version is test/sandbox/real-app.test.ts
      ALEXAGENT_PORT: String(port),
      ALEXAGENT_SPEED: '2000',
    },
    stdout: 'ignore',
    stderr: 'inherit',
  });
}

async function waitReady() {
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(`${base}/healthz`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await Bun.sleep(50);
  }
  throw new Error('server did not start');
}

test('(e) kill -9 while a command runs: after restart the step is interrupted, not re-run', async () => {
  const dataDir = tempDir();
  dirs.push(dataDir);
  let server = startServer(dataDir);
  await waitReady();
  const conv = (await (
    await fetch(`${base}/api/conversations`, { method: 'POST', headers, body: '{}' })
  ).json()) as ConversationSummary;
  const events = openEvents(fetch(`${base}/api/conversations/${conv.id}/events`));
  await events.until((e) => e.type === 'snapshot');
  await fetch(`${base}/api/conversations/${conv.id}/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ requestId: crypto.randomUUID(), content: 'run sleep 600' }),
  });
  // Sandbox free: the offline VM starts sleep without an approval.
  await events.until((e) => liveStep(e)?.status === 'running');
  const db = openDatabase(join(dataDir, 'app.sqlite'));
  const count = () =>
    db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM tool_processes').get()?.n ?? 0;
  for (let i = 0; i < 40 && count() === 0; i++) await Bun.sleep(25);
  const rows = db
    .query<{ tool_call_id: string }, []>('SELECT tool_call_id FROM tool_processes')
    .all();
  expect(rows).toHaveLength(1);
  await Bun.sleep(1200); // let Pi persist the running step (persistWithinMs = 1 s)
  server.kill(9);
  await server.exited;
  events.close();

  server = startServer(dataDir);
  await waitReady();
  const after = openEvents(fetch(`${base}/api/conversations/${conv.id}/events`));
  await after.until(
    answered((t) => t.includes("won't run it again")),
    20_000,
  );
  const steps = after.events.flatMap((e) =>
    e.type === 'snapshot'
      ? e.items.flatMap((i) => (i.step ? [i.step] : []))
      : stepItem(e)
        ? [stepItem(e)]
        : [],
  );
  expect(steps.map((st) => st?.status)).toEqual(['interrupted']);
  expect(steps[0]).toMatchObject({ command: 'sleep 600', status: 'interrupted' });
  expect(steps[0]?.toolCallId).toBe(rows[0]?.tool_call_id ?? '');
  expect(db.query('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 });
  expect(db.query('SELECT COUNT(*) AS n FROM tool_processes').get()).toEqual({ n: 0 });
  // Nothing is running again: the conversation settled with no live step.
  await Bun.sleep(300);
  const snap = openEvents(fetch(`${base}/api/conversations/${conv.id}/events`));
  const s = await snap.until((e) => e.type === 'snapshot');
  expect(s.type === 'snapshot' && s.live.steps).toEqual([]);
  expect(s.type === 'snapshot' && s.live.running).toBe(false);
  snap.close();
  after.close();
  db.close();
  server.kill('SIGTERM');
  expect(await server.exited).toBe(0);
}, 30_000);

test('(e) quitting while a command runs: it is stopped, and reported interrupted after restart', async () => {
  const first = await startAgent(undefined, {}, spiedSandbox({ allowAll: true }).parts);
  dirs.push(first.dataDir);
  const conv = await first.create();
  const events = first.events(conv.id);
  await events.until((e) => e.type === 'snapshot');
  await first.send(conv.id, 'run drip');
  await events.until((e) => (liveStep(e)?.output ?? '').includes('tick'));
  events.close();
  const quitAt = Date.now();
  await first.close({ drainMs: 100 });
  expect(Date.now() - quitAt).toBeLessThan(5_000);

  const second = await startAgent(first.dataDir, {}, spiedSandbox({ allowAll: true }).parts);
  const after = second.events(conv.id);
  await after.until(answered((t) => t.includes("won't run it again")));
  const snapSteps = after.events.flatMap((e) =>
    e.type === 'snapshot' ? e.items.flatMap((i) => (i.step ? [i.step] : [])) : [],
  );
  const itemSteps = after.events.flatMap((e) => (stepItem(e) ? [stepItem(e)] : []));
  const steps = [...snapSteps, ...itemSteps];
  expect(steps).toHaveLength(1);
  expect(steps[0]).toMatchObject({ command: 'drip', status: 'interrupted' });
  after.close();
  await second.dispose(false);
});
