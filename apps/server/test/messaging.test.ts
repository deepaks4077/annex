import { afterEach, expect, test } from 'bun:test';
import type { ConversationEvent } from '@alexagent/protocol';
import { scriptedReply } from '../src/harness/scripted-model.ts';
import { isAssistantItem, startAgent, type TestAgent } from './helpers.ts';

let agent: TestAgent | undefined;
afterEach(async () => {
  await agent?.dispose();
  agent = undefined;
});

const assistantText = (e: ConversationEvent) => (e.type === 'item' ? e.item.text : '');

test('a message gets a scripted reply, streamed then saved', async () => {
  agent = await startAgent();
  const { id } = await agent.create();
  const events = agent.events(id);
  const snapshot = await events.until((e) => e.type === 'snapshot');
  expect(snapshot.type === 'snapshot' && snapshot.items).toEqual([]);
  const requestId = crypto.randomUUID();
  const res = await agent.send(id, 'hello', requestId);
  expect(res.status).toBe(202);
  const user = await events.until((e) => e.type === 'item' && e.item.role === 'user');
  expect(user.type === 'item' && user.item.requestId).toBe(requestId);
  const reply = await events.until(isAssistantItem);
  expect(assistantText(reply)).toBe(scriptedReply('hello', 1).text);
  await events.until((e) => e.type === 'live' && !e.live.running);
  expect(agent.service.get(id).status).toBe('idle');
  expect(agent.service.get(id).preview).toContain('scripted stand-in');
  events.close();
});

test('sending the same message twice records it once (design.md R5)', async () => {
  agent = await startAgent();
  const { id } = await agent.create();
  const events = agent.events(id);
  await events.until((e) => e.type === 'snapshot');
  const requestId = crypto.randomUUID();
  const a = agent;
  const results = await Promise.all([1, 2, 3].map(async () => a.send(id, 'hello', requestId)));
  const ids = await Promise.all(
    results.map(async (r) => ((await r.json()) as { submissionId: string }).submissionId),
  );
  expect(new Set(ids).size).toBe(1);
  await events.until(isAssistantItem);
  await events.until((e) => e.type === 'live' && !e.live.running);
  expect(events.events.filter((e) => e.type === 'item' && e.item.role === 'user')).toHaveLength(1);
  events.close();
});

test('stop ends the answer and keeps what was written', async () => {
  agent = await startAgent();
  const { id } = await agent.create({ model: 'scripted-slow/scripted-slow-1' });
  const events = agent.events(id);
  await events.until((e) => e.type === 'snapshot');
  await agent.send(id, 'long');
  await events.until((e) => e.type === 'live' && (e.live.text?.length ?? 0) > 20);
  const started = Date.now();
  expect((await agent.request('POST', `/api/conversations/${id}/abort`)).status).toBe(204);
  expect(Date.now() - started).toBeLessThan(2000); // R6
  const end = await events.until((e) => e.type === 'live' && !e.live.running);
  const stopped = events.events.find(isAssistantItem);
  // Pi either saves the partial answer as stopped or reports an aborted run; both must be visible.
  const visible =
    (stopped?.type === 'item' && stopped.item.status === 'stopped') ||
    (end.type === 'live' && end.live.failure?.reason === 'aborted');
  expect(visible).toBe(true);
  events.close();
});

test('messages sent while the agent works are queued and answered in order', async () => {
  agent = await startAgent(undefined, { speed: { normal: 200, slow: 20 } });
  const { id } = await agent.create();
  const events = agent.events(id);
  await events.until((e) => e.type === 'snapshot');
  await agent.send(id, 'long');
  await events.until((e) => e.type === 'live' && e.live.running);
  const queuedRequestId = crypto.randomUUID();
  await agent.send(id, 'hello', queuedRequestId);
  const waiting = await events.until((e) => e.type === 'live' && e.queued.length === 1);
  expect(waiting.type === 'live' && waiting.queued[0]?.requestId).toBe(queuedRequestId);
  await events.until((e) => isAssistantItem(e) && assistantText(e).startsWith('Hello!'), 20_000);
  const roles = events.events.flatMap((e) => (e.type === 'item' ? [e.item.role] : []));
  expect(roles).toEqual(['user', 'assistant', 'user', 'assistant']);
  events.close();
});

test('changing the model while working is refused', async () => {
  agent = await startAgent();
  const { id } = await agent.create({ model: 'scripted-slow/scripted-slow-1' });
  await agent.send(id, 'long');
  const res = await agent.request('PATCH', `/api/conversations/${id}`, {
    model: 'scripted/scripted-1',
  });
  expect(res.status).toBe(409);
  await agent.request('POST', `/api/conversations/${id}/abort`);
  const ok = await agent.request('PATCH', `/api/conversations/${id}`, {
    model: 'scripted/scripted-1',
  });
  expect(ok.status).toBe(200);
});

test('an answer cut off by a restart is kept as stopped, then answered in full', async () => {
  // Finding: Pi does not resume the half-written text. On reopen it saves the cut-off part as an
  // `aborted` assistant entry, then generates a fresh answer to the same message.
  agent = await startAgent(undefined, { speed: { normal: 5000, slow: 20 } });
  const dataDir = agent.dataDir;
  const { id } = await agent.create({ model: 'scripted-slow/scripted-slow-1' });
  const events = agent.events(id);
  await events.until((e) => e.type === 'snapshot');
  await agent.send(id, 'hello');
  await events.until((e) => e.type === 'live' && (e.live.text?.length ?? 0) > 5);
  events.close();
  await agent.dispose(false);
  agent = await startAgent(dataDir, { speed: { normal: 5000, slow: 400 } });
  const after = agent.events(id);
  const full = await after.until(
    (e) => isAssistantItem(e) && e.type === 'item' && e.item.status === 'done',
    20_000,
  );
  expect(assistantText(full)).toBe(scriptedReply('hello', 1).text);
  const partial = after.events.find(
    (e) => isAssistantItem(e) && e.type === 'item' && e.item.status === 'stopped',
  );
  expect(partial).toBeDefined();
  after.close();
});
