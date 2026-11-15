/**
 * R2/R3 and experiment 1: kill -9 the real server mid-answer, start it again, and check
 * that nothing seen is lost and the message still gets its answer.
 */
import { afterAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ConversationSummary } from '@alexagent/protocol';
import { isAssistantItem, openEvents, stagingDirFor, tempDir } from './helpers.ts';
import { authedFetch, SUBPROCESS_ENV } from './helpers.ts';

const fetch = authedFetch();

const port = 4400 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${port}`;
const headers = { origin: base, 'content-type': 'application/json' };
const dataDir = tempDir();
const main = join(import.meta.dir, '..', 'src', 'main.ts');

function startServer(slowSpeed: number) {
  return Bun.spawn(['bun', main], {
    env: {
      ...process.env,
      ...SUBPROCESS_ENV,
      ALEXAGENT_DATA_DIR: dataDir,
      ALEXAGENT_SANDBOX: 'fake',
      ALEXAGENT_RUNTIME_DIR: join(dataDir, 'rt'),
      ALEXAGENT_STAGING_DIR: stagingDirFor(dataDir),
      ALEXAGENT_PORT: String(port),
      ALEXAGENT_SLOW_SPEED: String(slowSpeed),
    },
    stdout: 'ignore',
    stderr: 'inherit',
  });
}

async function waitReady() {
  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`${base}/healthz`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return;
    await Bun.sleep(50);
  }
  throw new Error('server did not start');
}

afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

test('kill -9 mid-answer: the answer completes after restart', async () => {
  let server = startServer(10);
  await waitReady();
  const conv = (await (
    await fetch(`${base}/api/conversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'scripted-slow/scripted-slow-1' }),
    })
  ).json()) as ConversationSummary;
  const events = openEvents(fetch(`${base}/api/conversations/${conv.id}/events`));
  await events.until((e) => e.type === 'snapshot');
  await fetch(`${base}/api/conversations/${conv.id}/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ requestId: crypto.randomUUID(), content: 'hello' }),
  });
  await events.until((e) => e.type === 'live' && (e.live.text?.length ?? 0) > 10);
  await Bun.sleep(1200); // let Pi persist the partial (persistWithinMs = 1 s)
  server.kill(9);
  await server.exited;
  events.close();

  server = startServer(500);
  await waitReady();
  const after = openEvents(fetch(`${base}/api/conversations/${conv.id}/events`));
  const done = await after.until(
    (e) => isAssistantItem(e) && e.type === 'item' && e.item.status === 'done',
    20_000,
  );
  expect(done.type === 'item' && done.item.text.startsWith('Hello!')).toBe(true);
  const users = after.events.flatMap((e) =>
    e.type === 'snapshot'
      ? e.items.filter((i) => i.role === 'user')
      : e.type === 'item' && e.item.role === 'user'
        ? [e.item]
        : [],
  );
  expect(users).toHaveLength(1);
  const list = (await (await fetch(`${base}/api/conversations`)).json()) as ConversationSummary[];
  await Bun.sleep(300);
  expect(list[0]?.id).toBe(conv.id);
  after.close();
  server.kill('SIGTERM');
  expect(await server.exited).toBe(0);
});

test('a second server on the same data folder refuses to start', async () => {
  const first = startServer(10);
  await waitReady();
  const second = Bun.spawn(['bun', main], {
    env: {
      ...process.env,
      ...SUBPROCESS_ENV,
      ALEXAGENT_DATA_DIR: dataDir,
      ALEXAGENT_SANDBOX: 'fake',
      ALEXAGENT_RUNTIME_DIR: join(dataDir, 'rt'),
      ALEXAGENT_STAGING_DIR: stagingDirFor(dataDir),
      ALEXAGENT_PORT: String(port + 1),
    },
    stdout: 'ignore',
    stderr: 'pipe',
  });
  expect(await second.exited).not.toBe(0);
  expect(await new Response(second.stderr).text()).toContain('already running');
  first.kill('SIGTERM');
  await first.exited;
});
