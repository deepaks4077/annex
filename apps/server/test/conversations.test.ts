import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { ConversationSummary } from '@alexagent/protocol';
import { conversationFile } from '../src/harness/index.ts';
import { DEFAULT_TITLE, titleFrom } from '../src/conversations/service.ts';
import { isAssistantItem, startAgent, type TestAgent } from './helpers.ts';

const OPENROUTER_TEST_KEY = 'sk-or-v1-FAKE0123456789abcdef0123456789abcdef';

let agent: TestAgent;
beforeEach(async () => {
  agent = await startAgent();
});
afterEach(async () => {
  await agent.dispose();
});

describe('conversations', () => {
  test('sidebar preview strips answer formatting before truncation', async () => {
    const { id } = await agent.create();
    const events = agent.events(id);
    await events.until((e) => e.type === 'snapshot');
    await agent.send(id, '**Result** $$x^2$$ costs $5');
    await events.until(isAssistantItem);
    const preview = agent.service.get(id).preview;
    expect(preview).toContain('Result [maths] costs $5');
    expect(preview).not.toContain('**');
    expect(preview).not.toContain('$$');
    events.close();
    // The long source is replaced before the 120-character preview limit applies.
    await agent.send(id, '**Result** $$' + 'x'.repeat(200) + '$$ tail');
    expect(agent.service.get(id).preview).toBe('Result [maths] tail');
  });
  test('create, list, get', async () => {
    const created = await agent.create();
    expect(created.title).toBe(DEFAULT_TITLE);
    expect(created.model).toBe('scripted/scripted-1');
    expect(created.status).toBe('idle');
    const list = (await (
      await agent.request('GET', '/api/conversations')
    ).json()) as ConversationSummary[];
    expect(list.map((c) => c.id)).toEqual([created.id]);
    const res = await agent.request('GET', `/api/conversations/${created.id}`);
    expect(res.status).toBe(200);
  });

  test('create with a title and model', async () => {
    const created = await agent.create({
      title: 'Trip to Lisbon',
      model: 'scripted-slow/scripted-slow-1',
    });
    expect(created.title).toBe('Trip to Lisbon');
    expect(created.model).toBe('scripted-slow/scripted-slow-1');
  });

  test('rename', async () => {
    const { id } = await agent.create();
    const res = await agent.request('PATCH', `/api/conversations/${id}`, { title: '  Receipts  ' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ConversationSummary).title).toBe('Receipts');
    const bad = await agent.request('PATCH', `/api/conversations/${id}`, { title: '' });
    expect(bad.status).toBe(400);
  });

  test('an ordinary first message supplies the title and preview', async () => {
    const { id } = await agent.create();
    const message = 'please plan a weekend trip to the coast in May';
    expect((await agent.send(id, message)).ok).toBe(true);
    expect(agent.service.get(id)).toMatchObject({
      title: 'please plan a weekend trip to',
      preview: message,
    });
  });

  test('sidebar title and previews redact a pasted key while messages retain it', async () => {
    const { id } = await agent.create();
    const events = agent.events(id);
    try {
      await events.until((e) => e.type === 'snapshot');
      const message = `Here is my OpenRouter key: ${OPENROUTER_TEST_KEY}`;
      expect((await agent.send(id, message)).ok).toBe(true);
      const label = 'Here is my OpenRouter key: [redacted]';
      expect(agent.service.get(id)).toMatchObject({ title: label, preview: label });

      const user = await events.until((e) => e.type === 'item' && e.item.role === 'user');
      expect(user.type === 'item' && user.item.text).toBe(message);
      const reply = await events.until(isAssistantItem);
      expect(reply.type === 'item' && reply.item.text).toContain(message);
      const finished = await events.until(
        (e) =>
          e.type === 'conversation' &&
          e.conversation.status === 'idle' &&
          e.conversation.preview !== label,
      );
      const preview = finished.type === 'conversation' && finished.conversation.preview;
      expect(preview).toContain(`“${label}”`);
      expect(preview).not.toContain('sk-or-v1-');
    } finally {
      events.close();
    }
  });

  test('a user-set title keeps its text after the first message', async () => {
    const { id } = await agent.create();
    const title = `Mine ${OPENROUTER_TEST_KEY}`;
    expect((await agent.request('PATCH', `/api/conversations/${id}`, { title })).ok).toBe(true);
    expect((await agent.send(id, 'hello')).ok).toBe(true);
    expect(agent.service.get(id).title).toBe(title);
  });

  test('delete removes the conversation and its file', async () => {
    const { id } = await agent.create();
    const events = agent.events(id);
    await events.until((e) => e.type === 'snapshot');
    await agent.send(id, 'hello');
    await events.until(isAssistantItem);
    expect(existsSync(conversationFile(agent.dataDir, id))).toBe(true);
    const res = await agent.request('DELETE', `/api/conversations/${id}`);
    expect(res.status).toBe(204);
    await events.until((e) => e.type === 'deleted');
    expect(existsSync(conversationFile(agent.dataDir, id))).toBe(false);
    expect((await agent.request('GET', `/api/conversations/${id}`)).status).toBe(404);
    expect(agent.service.list()).toEqual([]);
  });

  test('unknown conversation is 404', async () => {
    expect((await agent.request('GET', '/api/conversations/nope')).status).toBe(404);
    expect((await agent.request('DELETE', '/api/conversations/nope')).status).toBe(404);
    expect((await agent.send('nope', 'hi')).status).toBe(404);
  });

  test('rejects bad input', async () => {
    const { id } = await agent.create();
    const res = await agent.request('POST', `/api/conversations/${id}/messages`, {
      requestId: 'x',
      content: 'hi',
    });
    expect(res.status).toBe(400);
    const empty = await agent.send(id, '   ');
    expect(empty.status).toBe(400);
  });
});

describe('local-only guard (design.md R15)', () => {
  test('wrong Host is refused', async () => {
    const res = await agent.request('GET', '/api/conversations', undefined, {
      host: 'evil.example:4317',
    });
    expect(res.status).toBe(403);
  });
  test('other websites cannot post', async () => {
    const res = await agent.request(
      'POST',
      '/api/conversations',
      {},
      { origin: 'https://evil.example' },
    );
    expect(res.status).toBe(403);
  });
  test('posts without an Origin are refused', async () => {
    const res = await agent.app.request('/api/conversations', {
      method: 'POST',
      headers: { host: '127.0.0.1:4317', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(403);
  });
});

test('titleFrom', () => {
  expect(titleFrom('  hello   world ')).toBe('hello world');
  expect(titleFrom('one two three four five six seven')).toBe('one two three four five six');
  expect(titleFrom('x'.repeat(100)).length).toBe(60);
});
