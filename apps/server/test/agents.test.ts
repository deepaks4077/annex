/** Invariant 14 / D19: one conversation, one agent; deleting the conversation removes its agent and sandbox. */
import { expect, test } from 'bun:test';
import { asAgentId } from '../src/tools/sandbox/contract.ts';
import { startAgent } from './helpers.ts';
import { assistantText, spiedSandbox } from './tool-helpers.ts';

const agentRows = (agent: Awaited<ReturnType<typeof startAgent>>, conversationId: string) =>
  agent.db
    .query<{ id: string }, [string]>('SELECT id FROM agents WHERE conversation_id = ?')
    .all(conversationId);

test('(d) creating a conversation creates exactly one agent; a second one is refused', async () => {
  const agent = await startAgent(undefined, {}, spiedSandbox({ allowAll: true }).parts);
  const res = await agent.request('POST', '/api/conversations', {});
  const body = await res.text();
  const conv = JSON.parse(body) as { id: string };
  const rows = agentRows(agent, conv.id);
  expect(rows).toHaveLength(1);
  expect(agent.service.agentOf(conv.id)).toBe(asAgentId(rows[0]?.id ?? ''));
  // Agent ids are server-only.
  expect(body).not.toContain(rows[0]?.id ?? '');
  expect(await (await agent.request('GET', `/api/conversations/${conv.id}`)).text()).not.toContain(
    rows[0]?.id ?? '',
  );
  expect(() =>
    agent.db
      .query('INSERT INTO agents (id, conversation_id, created_at) VALUES (?, ?, ?)')
      .run(crypto.randomUUID(), conv.id, new Date().toISOString()),
  ).toThrow(/UNIQUE/);
  expect(agentRows(agent, conv.id)).toHaveLength(1);
  await agent.dispose();
});

test('(d) deleting a conversation removes its agent and calls destroy(agentId)', async () => {
  const spy = spiedSandbox({ allowAll: true });
  const agent = await startAgent(undefined, {}, spy.parts);
  const conv = await agent.create();
  const events = agent.events(conv.id);
  await events.until((e) => e.type === 'snapshot');
  await agent.send(conv.id, 'run echo hello');
  await events.until((e) => assistantText(e) !== undefined);
  const agentId = agent.service.agentOf(conv.id) ?? asAgentId('');
  expect(spy.fake.status(agentId)?.state).toBe('running');

  expect((await agent.request('DELETE', `/api/conversations/${conv.id}`)).status).toBe(204);
  expect(spy.destroyed).toEqual([agentId]);
  expect(spy.fake.status(agentId)).toBeUndefined();
  expect(agentRows(agent, conv.id)).toHaveLength(0);
  expect(agent.service.agentOf(conv.id)).toBeUndefined();
  events.close();
  await agent.dispose();
});

test('(d) a delete cut off by a crash finishes at startup, sandbox included', async () => {
  const first = await startAgent(undefined, {}, spiedSandbox({ allowAll: true }).parts);
  const conv = await first.create();
  const agentId = first.service.agentOf(conv.id);
  first.db.query('UPDATE conversations SET deleted_at = ? WHERE id = ?').run('2026-11-11', conv.id);
  await first.dispose(false);

  const spy = spiedSandbox({ allowAll: true });
  const second = await startAgent(first.dataDir, {}, spy.parts);
  expect(spy.destroyed).toEqual([agentId ?? asAgentId('')]);
  expect(agentRows(second, conv.id)).toHaveLength(0);
  await second.dispose();
});
