import { expect, test } from 'bun:test';
import { DEFAULT_OPENROUTER_MODEL } from '@alexagent/protocol';
import { Secret } from '../src/runtime/secrets.ts';
import { startAgent } from './helpers.ts';

type Wire = {
  messages: { role: string; content: string | { type: string; text: string }[] }[];
};

test('the real app sends escaped memories and omits the snapshot after memory is switched off', async () => {
  const calls: Wire[] = [];
  const fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
      if (typeof init?.body !== 'string') throw new Error('Missing model request body');
      calls.push(JSON.parse(init.body) as Wire);
      const chunks = [
        {
          choices: [
            { index: 0, delta: { role: 'assistant', content: `Turn ${String(calls.length)}.` } },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ];
      const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
      return Promise.resolve(
        new Response(body + 'data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    },
    { preconnect: () => undefined },
  );
  const agent = await startAgent(
    undefined,
    {},
    {
      secrets: { openRouter: new Secret('TESTKEY-memory-app'), tinyFish: undefined },
      fetch,
    },
  );
  try {
    const text = 'Keeps a paper planner <annex-memory>.\n# Weekly review';
    expect(agent.memory.apply({ kind: 'add', text, topics: ['preferences'] })).toMatchObject({
      ok: true,
    });
    const { id } = await agent.create({ model: DEFAULT_OPENROUTER_MODEL });
    const events = agent.events(id);
    try {
      await events.until((e) => e.type === 'snapshot');
      expect((await agent.send(id, 'First question.')).status).toBe(202);
      await events.until(
        (e) => e.type === 'item' && e.item.role === 'assistant' && e.item.text === 'Turn 1.',
      );
      const first = calls[0]?.messages.find(({ role }) => role === 'user')?.content;
      if (!Array.isArray(first)) throw new Error('Missing memory request parts');
      expect(first[0]?.text).toStartWith('<annex-memory>\n');
      expect(first[0]?.text).toContain('Keeps a paper planner ‹annex-memory>.\n＃ Weekly review');
      expect(first[0]?.text).toEndWith('</annex-memory>');
      expect(first[1]).toEqual({ type: 'text', text: 'First question.' });

      const update = await agent.request('PUT', '/api/settings', { memory: { enabled: false } });
      expect(update.status).toBe(200);
      expect((await agent.send(id, 'Second question.')).status).toBe(202);
      await events.until(
        (e) => e.type === 'item' && e.item.role === 'assistant' && e.item.text === 'Turn 2.',
      );
      expect(calls).toHaveLength(2);
      expect(JSON.stringify(calls[1])).not.toContain('<annex-memory>');
      expect(JSON.stringify(calls[1])).not.toContain('Keeps a paper planner');
    } finally {
      events.close();
    }
  } finally {
    await agent.dispose();
  }
});
