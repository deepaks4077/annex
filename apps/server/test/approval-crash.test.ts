/**
 * "Done when" item 2 and: kill -9 while an approval is waiting, and between Approve
 * and the retry. After a restart nothing is lost and the step runs at most once.
 */
import { afterAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Approval, ConversationEvent, ConversationSummary, Step } from '@alexagent/protocol';
import { openEvents, stagingDirFor, startAgent, tempDir } from './helpers.ts';
import { authedFetch, SUBPROCESS_ENV } from './helpers.ts';

const fetch = authedFetch();
import { answered, assistantText, spiedSandbox, stepItem } from './tool-helpers.ts';
import { networkOn } from './approval-fixtures.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const port = 5300 + Math.floor(Math.random() * 400);
const base = `http://127.0.0.1:${port}`;
const headers = { origin: base, 'content-type': 'application/json' };
const main = join(import.meta.dir, 'approval-server.ts');

function startServer(dataDir: string, slowSpeed = 500) {
  return Bun.spawn(['bun', main], {
    env: {
      ...process.env,
      ...SUBPROCESS_ENV,
      ALEXAGENT_DATA_DIR: dataDir,
      ALEXAGENT_SANDBOX: 'fake',
      ALEXAGENT_RUNTIME_DIR: join(dataDir, 'rt'),
      ALEXAGENT_STAGING_DIR: stagingDirFor(dataDir),
      ALEXAGENT_PORT: String(port),
      ALEXAGENT_SPEED: '2000',
      ALEXAGENT_SLOW_SPEED: String(slowSpeed),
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

const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });

async function newConversation(model: string) {
  return (await (await post('/api/conversations', { model })).json()) as ConversationSummary;
}

/** Every step seen on a connection: those in its snapshot, then new ones. */
function stepsOf(events: ConversationEvent[]): Step[] {
  return events.flatMap((e) => {
    if (e.type === 'snapshot') return e.items.flatMap((i) => (i.step ? [i.step] : []));
    const s = stepItem(e);
    return s ? [s] : [];
  });
}

test('(e) kill -9 while an approval is waiting: still pending and visible after restart, and deciding it works', async () => {
  const dataDir = tempDir();
  dirs.push(dataDir);
  let server = startServer(dataDir);
  await waitReady();
  const conv = await newConversation('scripted/scripted-1');
  const events = openEvents(fetch(`${base}/api/conversations/${conv.id}/events`));
  await events.until((e) => e.type === 'snapshot');
  await post(`/api/conversations/${conv.id}/messages`, {
    requestId: crypto.randomUUID(),
    content: 'change echo kept',
  });
  const asked = await events.until((e) => e.type === 'approval');
  const id = asked.type === 'approval' ? asked.approval.id : '';
  await events.until((e) => assistantText(e)?.includes('needs your OK') === true);
  server.kill(9);
  await server.exited;
  events.close();

  server = startServer(dataDir);
  await waitReady();
  const listed = (await (
    await fetch(`${base}/api/conversations/${conv.id}/approvals?status=pending`)
  ).json()) as Approval[];
  expect(listed.map((a) => a.id)).toEqual([id]);
  const conversations = (await (
    await fetch(`${base}/api/conversations`)
  ).json()) as ConversationSummary[];
  expect(conversations.find((c) => c.id === conv.id)?.needsApproval).toBe(true);
  const after = openEvents(fetch(`${base}/api/conversations/${conv.id}/events`));
  const snap = await after.until((e) => e.type === 'snapshot');
  expect(snap.type === 'snapshot' && snap.pendingApprovals.map((a) => a.id)).toEqual([id]);

  expect((await post(`/api/approvals/${id}`, { decision: 'approve' })).status).toBe(200);
  await after.until((e) => assistantText(e)?.startsWith('Done') === true, 15_000);
  const ran = stepsOf(after.events).filter((s) => s.status === 'ok');
  expect(ran.map((s) => s.command)).toEqual(['echo kept']);
  expect(ran[0]?.output).toBe('kept\n');
  after.close();
  server.kill('SIGTERM');
  expect(await server.exited).toBe(0);
}, 30_000);

test('(f) kill -9 right after Approve, before the retry: the step runs at most once', async () => {
  const dataDir = tempDir();
  dirs.push(dataDir);
  // Slow model, so the retry is still being written when the app dies.
  let server = startServer(dataDir, 4);
  await waitReady();
  const conv = await newConversation('scripted-slow/scripted-slow-1');
  const events = openEvents(fetch(`${base}/api/conversations/${conv.id}/events`));
  await events.until((e) => e.type === 'snapshot');
  await post(`/api/conversations/${conv.id}/messages`, {
    requestId: crypto.randomUUID(),
    content: 'change echo once',
  });
  const asked = await events.until((e) => e.type === 'approval', 30_000);
  const id = asked.type === 'approval' ? asked.approval.id : '';
  await events.until((e) => e.type === 'live' && !e.live.running, 30_000);
  expect((await post(`/api/approvals/${id}`, { decision: 'approve' })).status).toBe(200);
  server.kill(9);
  // It really died before the retry ran.
  expect(stepsOf(events.events).filter((s) => s.status === 'ok')).toEqual([]);
  await server.exited;
  events.close();

  server = startServer(dataDir);
  await waitReady();
  const after = openEvents(fetch(`${base}/api/conversations/${conv.id}/events`));
  await after.until(
    answered((t) => t.startsWith('Done')),
    20_000,
  );
  await Bun.sleep(300);
  const ran = stepsOf(after.events).filter((s) => s.command === 'echo once' && s.status === 'ok');
  expect(ran).toHaveLength(1); // once, never twice
  const all = (await (
    await fetch(`${base}/api/conversations/${conv.id}/approvals`)
  ).json()) as Approval[];
  expect(all.map((a) => a.status)).toEqual(['consumed']);
  after.close();
  server.kill('SIGTERM');
  expect(await server.exited).toBe(0);
}, 60_000);

test('(f) approved, but the app died before the follow-up was sent: it is sent at startup, and the step runs once', async () => {
  const m: string[] = [];
  const parts = (): ReturnType<typeof spiedSandbox> =>
    spiedSandbox({
      commands: {
        mark: (args) => {
          m.push(args.join(' '));
          return Promise.resolve([]);
        },
      },
    });
  const first = await startAgent(undefined, {}, { ...parts().parts, sandboxPolicyOf: networkOn });
  dirs.push(first.dataDir);
  const conv = await first.create();
  const events = first.events(conv.id);
  await events.until((e) => e.type === 'snapshot');
  await first.send(conv.id, 'change mark once');
  const asked = await events.until((e) => e.type === 'approval');
  const id = asked.type === 'approval' ? asked.approval.id : '';
  await events.until((e) => assistantText(e)?.includes('needs your OK') === true);
  events.close();
  // What a crash inside decide() leaves behind: the decision saved, its follow-up not sent.
  first.db
    .query(`UPDATE approvals SET status = 'approved', scope = 'once', decided_at = ? WHERE id = ?`)
    .run(new Date().toISOString(), id);
  await first.dispose(false);

  const second = await startAgent(
    first.dataDir,
    {},
    { ...parts().parts, sandboxPolicyOf: networkOn },
  );
  const after = second.events(conv.id);
  await after.until(answered((t) => t.startsWith('Done')));
  expect(m).toEqual(['once']);
  expect(second.approvals.get(id)?.status).toBe('consumed');
  after.close();
  await second.dispose(false);
});
