/**
 * Scripted model failures, as Pi sees them. Pi decides whether to retry by matching the error TEXT
 * against its own patterns, so these tests check what Pi really did, not what the script intended.
 * Pi keeps every failed attempt as an assistant entry, so the number of assistant items a message
 * produced is the number of model calls it took.
 */
import { afterEach, expect, test } from 'bun:test';
import type { ConversationEvent } from '@alexagent/protocol';
import { startAgent, type TestAgent } from './helpers.ts';

let agent: TestAgent | undefined;
afterEach(async () => {
  await agent?.dispose();
  agent = undefined;
});

const assistants = (events: ConversationEvent[]) =>
  events.flatMap((e) => (e.type === 'item' && e.item.role === 'assistant' ? [e.item] : []));
const lives = (events: ConversationEvent[]) =>
  events.flatMap((e) => (e.type === 'live' ? [e.live] : []));
const ended = (e: ConversationEvent) => e.type === 'live' && !e.live.running;
const failed = (e: ConversationEvent) =>
  e.type === 'live' && !e.live.running && e.live.failure !== null;

async function open(a: TestAgent) {
  const { id } = await a.create();
  const events = a.events(id);
  await events.until((e) => e.type === 'snapshot');
  return { id, events };
}

async function ask(message: string) {
  const a = (agent = await startAgent());
  const { id, events } = await open(a);
  await a.send(id, message);
  return { id, events, agent: a };
}

test('fail 429: rate-limited twice, retried, and the third attempt answers', async () => {
  const { events } = await ask('fail 429');
  const retrying = await events.until((e) => e.type === 'live' && e.live.retry !== null);
  expect(retrying.type === 'live' && retrying.live.retry?.error).toContain('429');
  await events.until((e) => ended(e) && assistants(events.events).some((a) => a.status === 'done'));
  const replies = assistants(events.events);
  expect(replies.map((a) => a.status)).toEqual(['error', 'error', 'done']); // exactly 3 model calls
  expect(replies[2]?.text).toContain('third try');
  expect(lives(events.events).every((l) => l.failure === null)).toBe(true);
  events.close();
});

test('fail 503: always unavailable, retried maxRetries (5, D-HA5) times, then fails', async () => {
  const { events } = await ask('fail 503');
  const end = await events.until(failed, 15_000);
  expect(end.type === 'live' && end.live.failure?.reason).toBe('model_error');
  expect(lives(events.events).some((l) => l.retry !== null)).toBe(true);
  expect(assistants(events.events)).toHaveLength(6); // the first try plus 5 retries
  events.close();
});

for (const message of ['fail', 'fail 400']) {
  test(`${message}: a bad request fails at once, with no retry`, async () => {
    const { events } = await ask(message);
    const end = await events.until(failed);
    expect(end.type === 'live' && end.live.failure?.reason).toBe('model_error');
    expect(end.type === 'live' && end.live.failure?.detail).toContain('400 Bad Request');
    await Bun.sleep(200); // far longer than the 20 ms retry wait in tests
    expect(assistants(events.events)).toHaveLength(1); // one model call
    expect(lives(events.events).every((l) => l.retry === null)).toBe(true);
    events.close();
  });
}

test('drop: the connection is lost mid-answer; Pi retries and the second try is whole', async () => {
  const { events } = await ask('drop');
  await events.until((e) => ended(e) && assistants(events.events).some((a) => a.status === 'done'));
  const replies = assistants(events.events);
  expect(replies.map((a) => a.status)).toEqual(['error', 'done']);
  // What Pi does with the partial text: it is kept as its own entry, marked as an error.
  expect(replies[0]?.text).toContain('start of an answer');
  expect(replies[0]?.error).toBe('connection lost');
  expect(replies[1]?.text).toContain('whole answer');
  expect(replies[1]?.text).not.toContain('start of an answer');
  expect(lives(events.events).some((l) => l.retry !== null)).toBe(true);
  expect(lives(events.events).every((l) => l.failure === null)).toBe(true);
  events.close();
});

test('hang: never answers; stop ends it within 2 seconds', async () => {
  const { id, events, agent: a } = await ask('hang');
  await events.until((e) => e.type === 'live' && e.live.running);
  await Bun.sleep(100);
  expect(assistants(events.events)).toHaveLength(0);
  const started = Date.now();
  expect((await a.request('POST', `/api/conversations/${id}/abort`)).status).toBe(204);
  await events.until(ended, 2000);
  expect(Date.now() - started).toBeLessThan(2000);
  events.close();
});

test('retries are counted per conversation and per message', async () => {
  const a = (agent = await startAgent());
  const run = async () => {
    const { id, events } = await open(a);
    await a.send(id, 'fail 429');
    await events.until(
      (e) => ended(e) && assistants(events.events).some((x) => x.status === 'done'),
    );
    events.close();
    return assistants(events.events).map((x) => x.status);
  };
  // The same text at the same moment in three conversations must not share a counter.
  const results = await Promise.all([run(), run(), run()]);
  for (const statuses of results) expect(statuses).toEqual(['error', 'error', 'done']);
  // A second message in the same conversation starts counting again.
  const { id, events } = await open(a);
  for (const n of [1, 2]) {
    await a.send(id, 'fail 429');
    await events.until(
      (e) => ended(e) && assistants(events.events).filter((x) => x.status === 'done').length === n,
    );
  }
  expect(assistants(events.events).map((x) => x.status)).toEqual([
    'error',
    'error',
    'done',
    'error',
    'error',
    'done',
  ]);
  events.close();
});

test('Pi counts a non-zero cost for the conversation after a reply', async () => {
  const a = (agent = await startAgent());
  const { id, events } = await open(a);
  const harness = await a.pool.get(id);
  expect(await harness.usage()).toEqual({ totalTokens: 0, costUsd: 0 });
  await a.send(id, 'hello');
  await events.until(isDone);
  const usage = await harness.usage();
  expect(usage.totalTokens).toBeGreaterThan(0);
  expect(usage.costUsd).toBeGreaterThan(0);
  events.close();

  function isDone(e: ConversationEvent) {
    return e.type === 'item' && e.item.role === 'assistant';
  }
});
