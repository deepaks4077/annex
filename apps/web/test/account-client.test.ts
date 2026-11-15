import { expect, test } from 'bun:test';
import type { KeyStatus } from '@alexagent/protocol';
import { accountApi, keyActions, keyCard } from '../src/candidates/studio/account-client.ts';

const saved: KeyStatus = {
  set: true,
  last4: 'a1b2',
  testedAt: null,
  setByEnvironment: false,
  problem: null,
};

test('provider metadata maps refused/no-credit and discards arbitrary provider error text', () => {
  expect(keyCard(undefined).status).toBe('not-connected');
  expect(keyCard(saved).status).toBe('connected');
  for (const [code, status] of [
    ['key_refused', 'key-refused'],
    ['no_credit', 'no-credit'],
    ['unreachable', 'not-connected'],
  ] as const) {
    const result = keyCard({
      ...saved,
      problem: { code, message: 'untrusted-provider-secret', at: 'now' },
    });
    expect(result.status).toBe(status);
    expect(JSON.stringify(result)).not.toContain('untrusted-provider-secret');
  }
  expect(
    keyCard({
      ...saved,
      setByEnvironment: true,
      credit: { remainingUsd: 8.4, limitUsd: null, usedUsd: 0 },
    }),
  ).toMatchObject({ setByEnvironment: true, last4: 'a1b2', creditUsd: 8.4 });
});

test('a pasted key test sends only a same-origin JSON body and never saves it', async () => {
  const original = globalThis.fetch;
  const requests: { path: string; method: string | undefined; body: unknown }[] = [];
  const fakeKey = 'sk-or-v1-fake-key-for-client-test';
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requests.push({
      path: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init?.method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return Promise.resolve(
      Response.json({
        ok: true,
        testedAt: 'now',
        credit: { remainingUsd: 8.4, limitUsd: null, usedUsd: 0 },
      }),
    );
  }) as unknown as typeof fetch;
  try {
    expect(await keyActions.test('openrouter', fakeKey)).toEqual({ ok: true, creditUsd: 8.4 });
    expect(requests).toEqual([
      { path: '/api/providers/openrouter/test', method: 'POST', body: { key: fakeKey } },
    ]);
    expect(requests[0]?.path).not.toContain(fakeKey);
  } finally {
    globalThis.fetch = original;
  }
});

test('failed tests expose a fixed code to the UI and ignore a key echoed in a provider message', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      Response.json({
        ok: false,
        code: 'key_refused',
        message: 'sk-or-v1-untrusted-provider-echo',
      }),
    )) as unknown as typeof fetch;
  try {
    expect(await keyActions.test('tinyfish', 'fake-tinyfish-key')).toEqual({
      ok: false,
      code: 'key_refused',
    });
  } finally {
    globalThis.fetch = original;
  }
});

test('Test again omits the key, and provider removal targets the key without deleting conversations', async () => {
  const original = globalThis.fetch;
  const requests: { path: string; method: string | undefined; body: unknown }[] = [];
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requests.push({
      path: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init?.method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return Promise.resolve(
      init?.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : Response.json({ ok: true, testedAt: 'now' }),
    );
  }) as unknown as typeof fetch;
  try {
    await accountApi.test('tinyfish');
    await accountApi.remove('openrouter');
    expect(requests).toEqual([
      { path: '/api/web-search/test', method: 'POST', body: {} },
      { path: '/api/providers/openrouter/key', method: 'DELETE', body: undefined },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});
