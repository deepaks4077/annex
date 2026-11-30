/**
 * MVP stage 2, build step 4: keys, the real model (faked), spending limits, the launch secret and
 * web_search. Every network call goes to a fake `fetch` (D20); the keys are fake too.
 */
import { afterEach, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ApiError, AppSettings, ConversationEvent } from '@alexagent/protocol';
import { createAlexAgent } from '../src/app.ts';
import { issueTicket } from '../src/approvals/gate.ts';
import { budgetMessage } from '../src/conversations/budget.ts';
import { NO_PRIVATE_HOST, OPENROUTER_ROUTING } from '../src/harness/index.ts';
import { KEY_REFUSED } from '../src/harness/models.ts';
import { LaunchAuth } from '../src/http/auth.ts';
import { KeyStore, Secret, type AppSecrets } from '../src/runtime/secrets.ts';
import {
  createWebSearchTool,
  MAX_QUERY_CHARS,
  SEARCH_MESSAGES,
  type WebSearchArgs,
} from '../src/tools/web-search.ts';
import { ORIGIN, startAgent, tempDir, testConfig, type TestAgent } from './helpers.ts';
import { assistantText, spiedSandbox, stepItem } from './tool-helpers.ts';

const OR_KEY = 'sk-or-v1-FAKEKEY-0000111122223333444455556666';
const TF_KEY = 'tf-FAKEKEY-9999888877776666';
const secrets = (which: { openRouter?: boolean; tinyFish?: boolean }): AppSecrets => ({
  openRouter: which.openRouter ? new Secret(OR_KEY) : undefined,
  tinyFish: which.tinyFish ? new Secret(TF_KEY) : undefined,
  sources: { openRouter: 'test', tinyFish: 'test' },
});

/** Test fetches only take a URL and options. */
const asFetch = (f: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) =>
  f as unknown as typeof fetch;

let agent: TestAgent | undefined;
afterEach(async () => {
  await agent?.dispose();
  agent = undefined;
});

// ---------- fakes ----------

type Seen = { url: string; headers: Headers; body: unknown };

/** An OpenAI-style streamed chat completion with OpenRouter's billed cost on the last chunk. */
function sse(text: string, cost = 0.00042): Response {
  const chunks = [
    {
      id: 'c1',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: text } }],
    },
    {
      id: 'c1',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55, cost, is_byok: false },
    },
  ];
  const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function commandSse(timeout: number, cost = 0.00042): Response {
  const chunks = [
    {
      id: 'tool1',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            content: 'Here is the saved beginning of my answer.',
            tool_calls: [
              {
                index: 0,
                id: 'call1',
                type: 'function',
                function: {
                  name: 'bash',
                  arguments: JSON.stringify({ command: 'sleep 30', timeout }),
                },
              },
            ],
          },
        },
      ],
    },
    {
      id: 'tool1',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80, cost },
    },
  ];
  return new Response(
    `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

const tinyFishResults = {
  results: [
    {
      position: 1,
      title: 'Bun — A fast all-in-one JavaScript runtime',
      url: 'https://bun.sh',
      snippet: 'Bun is a fast JavaScript runtime.',
      site_name: 'bun.sh',
      date: '2026-10-01',
    },
    {
      position: 2,
      title: 'Bun on GitHub',
      url: 'https://github.com/oven-sh/bun',
      snippet: 'Incredibly fast JavaScript runtime.',
      site_name: 'GitHub',
    },
  ],
};

/** Routes model requests and search requests; records each one. */
function fakeNet(opts: {
  model?: (n: number) => Response | Promise<Response>;
  search?: (n: number, url: URL) => Response | Promise<Response>;
}) {
  const model: Seen[] = [];
  const search: Seen[] = [];
  const f = async (input: string | URL | Request, init: RequestInit = {}) => {
    const req = new Request(input as string, init);
    const url = new URL(req.url);
    if (url.hostname === 'api.search.tinyfish.ai') {
      search.push({ url: req.url, headers: req.headers, body: null });
      return (opts.search ?? (() => Response.json(tinyFishResults)))(search.length, url);
    }
    model.push({ url: req.url, headers: req.headers, body: await req.json().catch(() => null) });
    return (opts.model ?? (() => sse('4')))(model.length);
  };
  return { fetch: f as typeof fetch, model, search };
}

const failureOf = (e: ConversationEvent) =>
  e.type === 'live' ? e.live.failure?.detail : e.type === 'item' ? e.item.error : undefined;

async function openWith(parts: Parameters<typeof startAgent>[2], config = {}) {
  agent = await startAgent(undefined, config, parts);
  const conv = await agent.create();
  const events = agent.events(conv.id);
  await events.until((e) => e.type === 'snapshot');
  return { agent, conv, events };
}

// ---------- keys ----------

test('keys: env wins, then the new Keychain item, then the earlier one; "none" reads nothing; errors mean no key', async () => {
  const items = {
    openrouter: {
      item: { service: 'AlexAgent – OpenRouter', account: 'api-key' },
      legacy: { service: 'AlexAI-OpenRouter', account: 'OpenRouter' },
    },
    tinyfish: {
      item: { service: 'AlexAgent – TinyFish', account: 'api-key' },
      legacy: { service: 'TinyFish - Alex', account: 'TinyFish - Alex' },
    },
  };
  const asked: string[] = [];
  const facts = new Map<string, unknown>();
  const store = (source: 'keychain' | 'app' | 'env' | 'none', env: Record<string, string> = {}) =>
    new KeyStore({
      source,
      items,
      env,
      facts: {
        get: (k: string) => facts.get(k) as never,
        set: (k, v) => {
          if (v === undefined) facts.delete(k);
          else facts.set(k, v);
        },
      },
      backend: {
        get: (item) => {
          asked.push(`${item.service}/${item.account}`);
          if (item.service.includes('TinyFish')) return Promise.reject(new Error('User canceled'));
          return Promise.resolve(item.service === 'AlexAI-OpenRouter' ? OR_KEY : null);
        },
        set: () => Promise.resolve(),
        delete: () => Promise.resolve(true),
      },
    });
  const fromKeychain = store('keychain');
  await fromKeychain.load();
  expect(fromKeychain.secret('openrouter')?.reveal()).toBe(OR_KEY);
  expect(fromKeychain.secret('tinyfish')).toBeUndefined();
  expect(fromKeychain.sources().tinyfish).toContain('unreadable');
  expect(fromKeychain.sources().openrouter).toContain('earlier name');
  expect(asked).toEqual([
    'AlexAgent – OpenRouter/api-key',
    'AlexAgent – TinyFish/api-key',
    'AlexAI-OpenRouter/OpenRouter',
  ]);

  const fromEnv = store('keychain', { TINYFISH_API_KEY: TF_KEY });
  await fromEnv.load();
  expect(fromEnv.secret('tinyfish')?.reveal()).toBe(TF_KEY);
  expect(fromEnv.status('tinyfish').setByEnvironment).toBe(true);
  asked.length = 0;
  const none = store('none', { OPENROUTER_API_KEY: OR_KEY });
  await none.load();
  expect(none.secret('openrouter')).toBeUndefined();
  expect(asked).toEqual([]);

  // `app` (the Preview): only the app's own items; env vars and the earlier items are never read.
  asked.length = 0;
  const app = store('app', { OPENROUTER_API_KEY: OR_KEY, TINYFISH_API_KEY: TF_KEY });
  await app.load();
  expect(app.secret('openrouter')).toBeUndefined();
  expect(app.secret('tinyfish')).toBeUndefined();
  expect(app.status('openrouter').setByEnvironment).toBe(false);
  expect(asked).toEqual(['AlexAgent – OpenRouter/api-key', 'AlexAgent – TinyFish/api-key']);
  await app.save('openrouter', `  ${OR_KEY}  `);
  expect(app.secret('openrouter')?.reveal()).toBe(OR_KEY);

  // The wrapper never prints its value.
  const s = new Secret(OR_KEY);
  expect(`${String(s)} ${JSON.stringify({ s })} ${Bun.inspect(s)}`).not.toContain(OR_KEY);
});

// ---------- the real model (faked) ----------

test('real model: offered alone with a key; every request carries the Locked routing, the key and no attribution', async () => {
  const net = fakeNet({});
  const { agent, conv, events } = await openWith({
    secrets: secrets({ openRouter: true }),
    fetch: net.fetch,
  });
  const settings = (await (await agent.request('GET', '/api/settings')).json()) as AppSettings;
  expect(settings).toMatchObject({
    models: ['openrouter/deepseek/deepseek-v4.1-flash-1017'],
    defaultModel: 'openrouter/deepseek/deepseek-v4.1-flash-1017',
    webSearchReady: false,
  });
  expect(conv.model).toBe('openrouter/deepseek/deepseek-v4.1-flash-1017');
  // The scripted models aren't offered next to the real one.
  expect(
    (
      await agent.request('PATCH', `/api/conversations/${conv.id}`, {
        model: 'scripted/scripted-1',
      })
    ).status,
  ).toBe(422);

  await agent.send(conv.id, 'What is 2+2?');
  expect(assistantText(await events.until((e) => assistantText(e) === '4'))).toBe('4');
  expect(net.model).toHaveLength(1);
  const sent = net.model[0];
  expect(sent?.url).toBe('https://openrouter.ai/api/v1/chat/completions');
  expect(sent?.headers.get('authorization')).toBe(`Bearer ${OR_KEY}`);
  const body = sent?.body as Record<string, unknown>;
  expect(body.model).toBe('deepseek/deepseek-v4.1-flash-1017');
  expect(body.provider).toEqual(OPENROUTER_ROUTING);
  expect(body.provider).toMatchObject({
    zdr: true,
    data_collection: 'deny',
    require_parameters: true,
  });
  // No app name or site is sent to OpenRouter (identity: attribution null).
  expect(sent?.headers.get('x-title')).toBeNull();
  expect(sent?.headers.get('http-referer')).toBeNull();
  // The instructions say web search is off (no TinyFish key).
  expect(JSON.stringify(body.messages)).toContain("You can't search the web in this conversation.");

  // The billed cost is what's counted.
  await Bun.sleep(50);
  expect(agent.budget.spentOf(conv.id)).toBeCloseTo(0.00042, 8);
});

test('real model: "no endpoints" is not retried and ends the run with the plain message', async () => {
  const net = fakeNet({
    model: () =>
      Response.json(
        {
          error: {
            message: 'No endpoints found matching your data policy (Zero data retention)',
            code: 404,
          },
        },
        { status: 404 },
      ),
  });
  const { agent, conv, events } = await openWith({
    secrets: secrets({ openRouter: true }),
    fetch: net.fetch,
  });
  await agent.send(conv.id, 'What is 2+2?');
  const failed = await events.until((e) => failureOf(e) !== undefined);
  expect(failureOf(failed)).toBe(NO_PRIVATE_HOST);
  await Bun.sleep(200);
  expect(net.model).toHaveLength(1);
});

test('real model: an expired key ends the run with a plain message saying what to do', async () => {
  const net = fakeNet({
    model: () => Response.json({ message: 'API key expired.', code: 401 }, { status: 401 }),
  });
  const { agent, conv, events } = await openWith({
    secrets: secrets({ openRouter: true }),
    fetch: net.fetch,
  });
  await agent.send(conv.id, 'What is 2+2?');
  const failed = await events.until((e) => failureOf(e) !== undefined);
  expect(failureOf(failed)).toBe(KEY_REFUSED);
});

test('real model: a busy host (503) is retried, then the answer arrives', async () => {
  const net = fakeNet({
    model: (n) =>
      n === 1
        ? Response.json(
            { error: { message: 'Service temporarily unavailable', code: 503 } },
            { status: 503 },
          )
        : sse('4'),
  });
  const { agent, conv, events } = await openWith({
    secrets: secrets({ openRouter: true }),
    fetch: net.fetch,
  });
  await agent.send(conv.id, 'What is 2+2?');
  await events.until((e) => assistantText(e) === '4', 20_000);
  expect(net.model.length).toBeGreaterThanOrEqual(2);
});

test('without a key: the scripted models, and no request leaves the Mac', async () => {
  const net = fakeNet({});
  const { agent, conv } = await openWith({ fetch: net.fetch });
  const settings = (await (await agent.request('GET', '/api/settings')).json()) as AppSettings;
  expect(settings.models).toEqual(['scripted/scripted-1', 'scripted-slow/scripted-slow-1']);
  expect(conv.model).toBe('scripted/scripted-1');
  const models = (await (await agent.request('GET', '/api/models')).json()) as { id: string }[];
  expect(models.map((m) => m.id)).toEqual(['scripted/scripted-1', 'scripted-slow/scripted-slow-1']);
  expect(net.model).toHaveLength(0);
});

// ---------- spending limits ----------

test.each([3600, 0.05])(
  'tool timeout: model asks for %s s, configured 200 ms stays a cap',
  async (timeout) => {
    const net = fakeNet({
      model: (n) => (n === 1 ? commandSse(timeout) : sse('The command took too long.')),
    });
    const spy = spiedSandbox({ allowAll: true });
    const { agent, conv, events } = await openWith(
      { secrets: secrets({ openRouter: true }), fetch: net.fetch, ...spy.parts },
      { toolTimeoutMs: 200 },
    );
    const started = Date.now();
    await agent.send(conv.id, 'Run sleep 30');
    const step = stepItem(await events.until((e) => stepItem(e) !== undefined));
    expect(step?.status).toBe('timed-out');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(spy.execs.find((e) => e.argv.some((a) => a.includes('sleep 30')))?.timeoutMs).toBe(
      Math.min(200, timeout * 1000),
    );
    expect(agent.db.query('SELECT COUNT(*) AS n FROM tool_processes').get()).toEqual({ n: 0 });
    events.close();
  },
);

test('spending ceiling: a durable plain note explains the stop and committed content survives', async () => {
  const net = fakeNet({ model: () => commandSse(3600) });
  const {
    agent: first,
    conv,
    events,
  } = await openWith(
    {
      secrets: secrets({ openRouter: true }),
      fetch: net.fetch,
      ...spiedSandbox({ allowAll: true }).parts,
    },
    { budget: { conversationCapUsd: 0.000001, dailyCapUsd: 5, hardCeilingPct: 120 } },
  );
  await first.send(conv.id, 'Write a very long answer');
  const note = await events.until(
    (e) =>
      e.type === 'item' && e.item.role === 'note' && e.item.text.includes('spending limit reached'),
  );
  expect(note.type === 'item' && note.item.text).toContain('Start a new conversation');
  await events.until(
    (e) => e.type === 'live' && !e.live.running && e.live.failure?.reason === 'aborted',
  );
  const saved = events.events.filter((e) => e.type === 'item' && e.item.role === 'assistant');
  expect(saved.some((e) => e.type === 'item' && e.item.text.includes('saved beginning'))).toBe(
    true,
  );
  expect((await first.send(conv.id, 'continue')).status).toBe(429);
  events.close();
  const dir = first.dataDir;
  await first.dispose(false);
  agent = await startAgent(dir);
  const after = agent.events(conv.id);
  const snap = await after.until((e) => e.type === 'snapshot');
  expect(
    snap.type === 'snapshot' &&
      snap.items.some((m) => m.role === 'note' && m.text.includes('spending limit reached')),
  ).toBe(true);
  after.close();
});

test('budget: at the limit refused, just under allowed; 120% is the hard ceiling; the day counts every conversation', async () => {
  const { agent, conv } = await openWith(
    {},
    {
      budget: { conversationCapUsd: 2, dailyCapUsd: 5, hardCeilingPct: 120 },
    },
  );
  const b = agent.budget;
  expect(b.record(conv.id, 1.99)).toEqual({ spentUsd: 1.99, overCeiling: false });
  expect(() => b.check(conv.id)).not.toThrow();
  b.record(conv.id, 2);
  expect(() => b.check(conv.id)).toThrow(/spending limit/);
  // The same total again adds nothing to the day.
  b.record(conv.id, 2);
  expect(b.today()).toBeCloseTo(2, 8);
  expect(b.record(conv.id, 2.39).overCeiling).toBe(false);
  expect(b.record(conv.id, 2.41).overCeiling).toBe(true);

  // Daily: other conversations add up to $5.
  const other = await agent.create();
  const third = await agent.create();
  b.record(other.id, 2.58); // today: 2.41 + 2.58 = 4.99, just under $5
  expect(() => b.check(third.id)).not.toThrow();
  b.record(other.id, 2.59); // today: $5.00
  expect(() => b.check(third.id)).toThrow(/Today's spending limit/);
  const res = await agent.send(third.id, 'hello');
  expect(res.status).toBe(429);
  const err = ((await res.json()) as ApiError).error;
  expect(err.code).toBe('budget_exceeded');
  expect(err.budget).toMatchObject({ limit: 'daily', spentUsd: 0, dailyCapUsd: 5 });
  expect(err.budget?.todayUsd).toBeCloseTo(5, 8);
  expect(
    budgetMessage({
      limit: 'daily',
      spentUsd: 0,
      conversationCapUsd: 2,
      todayUsd: 5,
      dailyCapUsd: 5,
    }),
  ).toContain('midnight');
});

test('scenario step 7: a tiny spending limit blocks the next message with a clear reason', async () => {
  const { agent, conv, events } = await openWith(
    {},
    {
      budget: { conversationCapUsd: 0.000001, dailyCapUsd: 5, hardCeilingPct: 120 },
    },
  );
  expect((await agent.send(conv.id, 'hello')).status).toBe(202);
  await events.until(isAnswer);
  // The scripted model reports usage, so the answer cost something.
  const res = await agent.send(conv.id, 'hello again');
  expect(res.status).toBe(429);
  const err = ((await res.json()) as ApiError).error;
  expect(err).toMatchObject({ code: 'budget_exceeded', budget: { limit: 'conversation' } });
  expect(err.message).toContain('This conversation has reached its spending limit');
  const list = (await (await agent.request('GET', '/api/conversations')).json()) as {
    spentUsd?: number;
  }[];
  expect(list[0]?.spentUsd).toBeGreaterThan(0);
});

const isAnswer = (e: ConversationEvent) =>
  e.type === 'item' && e.item.role === 'assistant' && e.item.status === 'done';

// ---------- the launch secret ----------

test('launch secret: no cookie → 401; one-time link → cookie → OK; friendly page and Host/Origin checks', async () => {
  const auth = new LaunchAuth({});
  agent = await startAgent(undefined, {}, { auth });
  const host = `127.0.0.1:${String(4317)}`;
  expect((await agent.request('GET', '/api/conversations')).status).toBe(401);
  expect((await agent.app.request('/', { headers: { host } })).status).toBe(401);
  expect((await agent.app.request('/healthz')).status).toBe(200);

  expect((await agent.app.request('/?launch=wrong', { headers: { host } })).status).toBe(401);
  const opened = await agent.app.request(`/?launch=${auth.secret}`, { headers: { host } });
  expect(opened.status).toBe(302);
  expect(opened.headers.get('location')).toBe('/');
  const setCookie = opened.headers.get('set-cookie') ?? '';
  expect(setCookie).toContain('HttpOnly');
  expect(setCookie).toContain('SameSite=Strict');
  expect(setCookie).toContain('Path=/');
  const cookie = setCookie.split(';')[0] ?? '';
  expect(cookie).toStartWith('alexagent_session_4317=');
  expect(cookie).not.toContain(auth.secret);

  expect((await agent.request('GET', '/api/conversations', undefined, { cookie })).status).toBe(
    200,
  );
  // One-time: the link doesn't work a second time.
  expect((await agent.app.request(`/?launch=${auth.secret}`, { headers: { host } })).status).toBe(
    401,
  );
  // The cookie doesn't excuse a wrong Origin or Host.
  const evil = await agent.request(
    'POST',
    '/api/conversations',
    {},
    { cookie, origin: 'https://evil.example' },
  );
  expect(evil.status).toBe(403);
  const badHost = await agent.request('GET', '/api/conversations', undefined, {
    cookie,
    host: 'evil.example',
  });
  expect(badHost.status).toBe(403);
});

test('launch secret in dev: Vite proxy exchanges a single-use link', async () => {
  const auth = new LaunchAuth({ secret: 'x'.repeat(43) });
  agent = await startAgent(undefined, { devOrigin: 'http://localhost:5174' }, { auth });
  expect(auth.link('http://localhost:5174', true)).toBe(
    `http://localhost:5174/api/session?launch=${'x'.repeat(43)}`,
  );
  const headers = { host: 'localhost:5174' };
  const url = auth.link('http://localhost:5174', true);
  const a = await agent.app.request(url, { headers });
  const b = await agent.app.request(url, { headers });
  expect([a.status, b.status]).toEqual([302, 401]);
  const cookie = a.headers.get('set-cookie')?.split(';')[0] ?? '';
  expect(cookie).toStartWith('alexagent_session_4317=');
  const settings = await agent.app.request('http://localhost:5174/api/settings', {
    headers: { ...headers, cookie },
  });
  expect(settings.status).toBe(200);
  expect(settings.headers.get('set-cookie')).toStartWith(cookie);
});

// ---------- web_search ----------

function tool(
  fetchImpl: typeof fetch,
  extra: Partial<Parameters<typeof createWebSearchTool>[0]> = {},
) {
  return createWebSearchTool({
    apiKey: () => TF_KEY,
    fetch: fetchImpl,
    timeoutMs: 15_000,
    maxPerAnswer: 20,
    retryDelayMs: 1,
    ...extra,
  });
}
const run = (t: ReturnType<typeof tool>, args: WebSearchArgs) => {
  const conversationId = 'c1';
  const toolCallId = crypto.randomUUID();
  const ticket = issueTicket({ conversationId, toolCallId, tool: t.name, args, runsIn: t.runsIn });
  return t.run(args, { conversationId, toolCallId, ticket, signal: new AbortController().signal });
};

test('web_search: the request (params, key header, never `purpose`) and the results the model sees', async () => {
  const net = fakeNet({});
  expect(tool(net.fetch).content).toBe('other');
  const t = tool(net.fetch, { location: 'US', language: 'en' });
  const r = await run(t, {
    query: 'Bun JavaScript runtime',
    recencyDays: 7,
    sites: ['bun.sh', 'github.com'],
    page: 1,
  });
  expect(r.ok).toBe(true);
  const url = new URL(net.search[0]?.url ?? '');
  expect(url.origin).toBe('https://api.search.tinyfish.ai');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    query: 'Bun JavaScript runtime',
    domain_type: 'web',
    recency_minutes: String(7 * 1440),
    include_domains: 'bun.sh,github.com',
    page: '1',
    location: 'US',
    language: 'en',
  });
  expect(net.search[0]?.headers.get('x-api-key')).toBe(TF_KEY);
  expect(r.text).toContain(
    '1. Bun — A fast all-in-one JavaScript runtime (bun.sh, 2026-10-01)\nhttps://bun.sh\nBun is a fast JavaScript runtime.',
  );
  expect(r.text).toContain('2. Bun on GitHub (GitHub)');
  expect(r.details.results).toHaveLength(2);
  expect(t.summary({ query: 'Bun JavaScript runtime' })).toBe('Bun JavaScript runtime');
});

test('web_search: news and research kinds; research results add authors, venue and year; 8 KB cap', async () => {
  const research = {
    results: [
      {
        position: 1,
        title: 'Attention Is All You Need',
        url: 'https://arxiv.org/abs/1706.03762',
        snippet: 'Transformers.',
        authors: ['A. Vaswani', { name: 'N. Shazeer' }],
        venue: 'NeurIPS',
        year: 2017,
      },
    ],
  };
  const seen: URL[] = [];
  const t = tool(
    asFetch((input) => {
      const u = new URL(input instanceof Request ? input.url : input);
      seen.push(u);
      return Promise.resolve(
        Response.json(
          u.searchParams.get('domain_type') === 'research_paper' ? research : tinyFishResults,
        ),
      );
    }),
  );
  await run(t, { query: 'bun release', kind: 'news' });
  const r = await run(t, { query: 'transformers', kind: 'research' });
  expect(seen.map((u) => u.searchParams.get('domain_type'))).toEqual(['news', 'research_paper']);
  expect(r.text).toContain('Authors: A. Vaswani, N. Shazeer · NeurIPS · 2017');

  const many = {
    results: Array.from({ length: 30 }, (_, i) => ({
      title: `T${String(i)}`,
      url: `https://x.example/${String(i)}`,
      snippet: 'y'.repeat(2000),
    })),
  };
  const big = await run(tool(asFetch(() => Promise.resolve(Response.json(many)))), {
    query: 'big',
  });
  expect(Buffer.byteLength(big.text)).toBeLessThanOrEqual(8 * 1024);
  expect(big.text).toContain('more results cut');
});

test('web_search: every error code gets its plain message; 429/503 are retried once', async () => {
  const status = (s: number, body: unknown = {}) =>
    asFetch(() => Promise.resolve(Response.json(body, { status: s })));
  expect((await run(tool(status(401)), { query: 'q' })).text).toBe(SEARCH_MESSAGES[401]);
  expect((await run(tool(status(402)), { query: 'q' })).text).toBe(SEARCH_MESSAGES[402]);
  expect((await run(tool(status(500)), { query: 'q' })).text).toBe(SEARCH_MESSAGES.unavailable);
  // TinyFish's own words for a bad request, with the key cut out if it ever echoes it.
  const bad = await run(tool(status(400, { message: `bad page for key ${TF_KEY}` })), {
    query: 'q',
  });
  expect(bad.text).toBe('TinyFish refused the search: bad page for key [secret]');

  let calls = 0;
  const busyThenOk = asFetch(() =>
    Promise.resolve(
      ++calls === 1 ? new Response('', { status: 429 }) : Response.json(tinyFishResults),
    ),
  );
  expect((await run(tool(busyThenOk), { query: 'q' })).ok).toBe(true);
  expect(calls).toBe(2);
  calls = 0;
  const busy = asFetch(() => (++calls, Promise.resolve(new Response('', { status: 503 }))));
  expect((await run(tool(busy), { query: 'q' })).text).toBe(SEARCH_MESSAGES.busy);
  expect(calls).toBe(2);
});

test('web_search: timeout, network failure, the 400-character cap, and at most N searches per answer', async () => {
  const hang = asFetch(
    (_, init) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
      }),
  );
  const slow = await run(tool(hang, { timeoutMs: 30 }), { query: 'q' });
  expect(slow).toMatchObject({ ok: false, details: { error: 'timeout' } });
  expect(slow.text).toContain(SEARCH_MESSAGES.unavailable);
  const down = asFetch(() => Promise.reject(new TypeError('fetch failed')));
  expect((await run(tool(down), { query: 'q' })).text).toBe(SEARCH_MESSAGES.unavailable);

  const t = tool(fakeNet({}).fetch, { maxPerAnswer: 2 });
  expect(t.parameters.safeParse({ query: 'a'.repeat(MAX_QUERY_CHARS) }).success).toBe(true);
  expect(t.parameters.safeParse({ query: 'a'.repeat(MAX_QUERY_CHARS + 1) }).success).toBe(false);
  expect((await run(t, { query: 'a'.repeat(MAX_QUERY_CHARS + 1) })).text).toContain('too long');
  expect((await run(t, { query: '1' })).ok).toBe(true);
  expect((await run(t, { query: '2' })).ok).toBe(true);
  expect((await run(t, { query: '3' })).text).toContain('already made 2 searches');
  t.endAnswer?.('c1');
  expect((await run(t, { query: '4' })).ok).toBe(true);
});

test('web_search in a conversation: allowed without asking (Balanced), the step card shows the query', async () => {
  const net = fakeNet({});
  const { agent, conv, events } = await openWith({
    secrets: secrets({ tinyFish: true }),
    fetch: net.fetch,
    ...spiedSandbox({}).parts,
  });
  const settings = (await (await agent.request('GET', '/api/settings')).json()) as AppSettings;
  expect(settings.webSearchReady).toBe(true);
  await agent.send(conv.id, 'search Bun JavaScript runtime');
  const step = stepItem(await events.until((e) => stepItem(e) !== undefined));
  expect(step).toMatchObject({
    tool: 'web_search',
    command: 'Bun JavaScript runtime',
    status: 'ok',
  });
  await events.until((e) => assistantText(e)?.startsWith('I searched the web') === true);
  expect(net.search).toHaveLength(1);
  expect(agent.approvals.hasPending(conv.id)).toBe(false);
});

test('web_search without a TinyFish key: not offered, and the agent says so', async () => {
  const { agent, conv, events } = await openWith({});
  await agent.send(conv.id, 'search Bun JavaScript runtime');
  await events.until((e) => assistantText(e)?.includes("Web search isn't available") === true);
});

// ---------- keys never leave the server process ----------

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

test('keys never appear in logs, HTTP responses, events, or anything saved to disk', async () => {
  const lines: string[] = [];
  const dataDir = tempDir();
  const net = fakeNet({
    search: (n) =>
      n === 1
        ? Response.json(tinyFishResults)
        : Response.json({ message: `invalid key ${TF_KEY}` }, { status: 400 }),
    model: () =>
      Response.json({ error: { message: `Invalid key ${OR_KEY}`, code: 401 } }, { status: 401 }),
  });
  const real = await createAlexAgent(
    testConfig(dataDir),
    (msg, extra) => lines.push(JSON.stringify({ msg, ...extra })),
    { secrets: secrets({ openRouter: true, tinyFish: true }), fetch: net.fetch },
  );
  await real.boot();
  const headers = { host: '127.0.0.1:4317', origin: ORIGIN, 'content-type': 'application/json' };
  const bodies: string[] = [];
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await real.app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    bodies.push(text);
    return text;
  };
  try {
    await req('GET', '/api/settings');
    await req('GET', '/api/models');
    const conv = JSON.parse(await req('POST', '/api/conversations', {})) as { id: string };
    const events = (await import('./helpers.ts')).openEvents(
      real.app.request(`/api/conversations/${conv.id}/events`, { headers }),
    );
    await req('POST', `/api/conversations/${conv.id}/messages`, {
      requestId: crypto.randomUUID(),
      content: 'hi',
    });
    await events.until((e) => failureOf(e) !== undefined, 20_000);
    await req('GET', `/api/conversations/${conv.id}`);
    await req('GET', `/api/conversations/${conv.id}/nope`);
    events.close();
    // A web search whose error echoes the key.
    const t = createWebSearchTool({
      apiKey: () => TF_KEY,
      fetch: net.fetch,
      timeoutMs: 1000,
      maxPerAnswer: 5,
    });
    const results = [await run(t, { query: 'a' }), await run(t, { query: 'b' })];
    bodies.push(JSON.stringify(results));
    const all = [
      ...lines,
      ...bodies,
      JSON.stringify(events.events),
      ...filesUnder(dataDir).map((f) => readFileSync(f).toString('latin1')),
    ].join('\n');
    expect(net.model.length).toBeGreaterThan(0); // the key was really used…
    expect(all).not.toContain(OR_KEY); // …and is nowhere else.
    expect(all).not.toContain(TF_KEY);
    expect(all).not.toContain('FAKEKEY');
  } finally {
    await real.close({ drainMs: 0 });
  }
});
