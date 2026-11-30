/**
 * Opt-in live tests (step 4): one short DeepSeek answer that uses a tool, and one TinyFish search,
 * with the real keys from the Keychain (owner-approved for live tests, 2026-11-12). They cost money,
 * so they only run with ALEXAGENT_LIVE=1:
 *
 *   ALEXAGENT_LIVE=1 bun test apps/server/test/live.test.ts
 *
 * Prompts are neutral; no file or personal detail leaves the Mac. Each prints what it cost.
 */
import { expect, test } from 'bun:test';
import type { ConversationEvent } from '@alexagent/protocol';
import { issueTicket } from '../src/approvals/gate.ts';
import { loadConfig } from '../src/config.ts';
import { OPENROUTER_ROUTING } from '../src/harness/index.ts';
import { bunKeychain, KeyStore, type AppSecrets } from '../src/runtime/secrets.ts';
import { createWebSearchTool } from '../src/tools/web-search.ts';
import { startAgent } from './helpers.ts';

const LIVE = process.env.ALEXAGENT_LIVE === '1';
const config = loadConfig();

/** The real keys, read (never written) from the Keychain items this launch would use. */
async function loadSecrets(): Promise<AppSecrets> {
  const facts = new Map<string, unknown>();
  const keys = new KeyStore({
    source: 'keychain',
    items: {
      openrouter: { item: config.keychain.openRouter, legacy: config.keychain.legacy.openRouter },
      tinyfish: { item: config.keychain.tinyFish, legacy: config.keychain.legacy.tinyFish },
    },
    backend: bunKeychain,
    facts: { get: (k: string) => facts.get(k) as never, set: (k, v) => facts.set(k, v) },
  });
  await keys.load();
  return { openRouter: keys.secret('openrouter'), tinyFish: keys.secret('tinyfish') };
}

test.skipIf(!LIVE)(
  'live: DeepSeek V4.1 Flash answers through OpenRouter with the Locked routing, uses web_search, and is billed',
  async () => {
    const secrets = await loadSecrets();
    expect(secrets.openRouter).toBeDefined();
    expect(secrets.tinyFish).toBeDefined();
    const sent: { body: Record<string, unknown>; status: number }[] = [];
    const recording = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input as string, init);
      const isModel = new URL(req.url).hostname === 'openrouter.ai';
      const body = isModel ? ((await req.clone().json()) as Record<string, unknown>) : {};
      const res = await fetch(req);
      if (isModel) sent.push({ body, status: res.status });
      return res;
    }) as unknown as typeof fetch;
    const agent = await startAgent(undefined, {}, { secrets, fetch: recording });
    try {
      const conv = await agent.create();
      const events = agent.events(conv.id);
      await events.until((e) => e.type === 'snapshot');
      await agent.send(conv.id, "What is 2+2? Then search the web for 'Bun JavaScript runtime'.");
      // The answer is over when an assistant message is saved and nothing runs or waits.
      const hasAnswer = (e: ConversationEvent) => e.type === 'item' && e.item.role === 'assistant';
      await events.until(hasAnswer, 120_000);
      for (let i = 0; i < 240; i++) {
        const s = agent.pool.runState(conv.id);
        if (s && !s.running && s.queued === 0) break;
        await Bun.sleep(500);
      }
      await Bun.sleep(500);
      const items = events.events.flatMap((e) => (e.type === 'item' ? [e.item] : []));
      const answer = items.filter((i) => i.role === 'assistant').at(-1);
      const steps = items.filter((i) => i.role === 'step').map((i) => i.step);
      const spent = agent.budget.spentOf(conv.id);
      console.log(
        JSON.stringify(
          {
            modelRequests: sent.map((s) => s.status),
            steps: steps.map((s) => ({ tool: s?.tool, command: s?.command, status: s?.status })),
            answer: answer?.text.slice(0, 300),
            error: answer?.error,
            costUsd: spent,
          },
          null,
          2,
        ),
      );
      expect(sent.length).toBeGreaterThan(0);
      for (const s of sent) {
        expect(s.body.provider).toEqual(OPENROUTER_ROUTING);
        expect(s.body.model).toBe('deepseek/deepseek-v4.1-flash-1017');
      }
      expect(answer?.status).toBe('done');
      expect(answer?.text).toContain('4');
      expect(steps.some((s) => s?.tool === 'web_search' && s.status === 'ok')).toBe(true);
      // OpenRouter reported its billed cost, and it was counted.
      expect(spent).toBeGreaterThan(0);
      events.close();
    } finally {
      await agent.dispose();
    }
  },
  180_000,
);

test.skipIf(!LIVE)(
  'live: one TinyFish search',
  async () => {
    const secrets = await loadSecrets();
    const key = secrets.tinyFish;
    expect(key).toBeDefined();
    if (!key) return;
    const tool = createWebSearchTool({
      apiKey: () => key.reveal(),
      timeoutMs: config.webSearch.timeoutMs,
      maxPerAnswer: 1,
    });
    const args = { query: 'Bun JavaScript runtime' };
    const conversationId = 'live';
    const toolCallId = crypto.randomUUID();
    const ticket = issueTicket({
      conversationId,
      toolCallId,
      tool: tool.name,
      args,
      runsIn: tool.runsIn,
    });
    const r = await tool.run(args, {
      conversationId,
      toolCallId,
      ticket,
      signal: new AbortController().signal,
    });
    console.log(r.text.slice(0, 1200));
    expect(r.ok).toBe(true);
    expect((r.details.results as unknown[]).length).toBeGreaterThan(0);
  },
  30_000,
);

test.skipIf(!LIVE)(
  'live: with the §17 instructions, DeepSeek introduces itself as Alex and in plain words',
  async () => {
    const secrets = await loadSecrets();
    expect(secrets.openRouter).toBeDefined();
    const agent = await startAgent(undefined, {}, { secrets });
    try {
      const conv = await agent.create();
      const events = agent.events(conv.id);
      await events.until((e) => e.type === 'snapshot');
      await agent.send(conv.id, 'Who are you and what can you do?');
      const answer = await events.until(
        (e) => e.type === 'item' && e.item.role === 'assistant',
        120_000,
      );
      await Bun.sleep(500);
      const text = answer.type === 'item' ? answer.item.text : '';
      console.log(
        JSON.stringify({ answer: text, costUsd: agent.budget.spentOf(conv.id) }, null, 2),
      );
      expect(text).toContain('Alex');
      events.close();
    } finally {
      await agent.dispose();
    }
  },
  180_000,
);
