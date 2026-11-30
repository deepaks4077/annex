import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { inspect } from 'node:util';
import {
  DEFAULT_MEMORY_LIMITS,
  ListEvent,
  type MemoryItem,
  type MemoryLine,
  type MemoryView,
  type Topic,
} from '@alexagent/protocol';
import { createAlexAgent, type Log } from '../src/app.ts';
import { createHttpApp } from '../src/http/app.ts';
import { LaunchAuth } from '../src/http/auth.ts';
import type { MemoryPersonApi } from '../src/memory/types.ts';
import { madeTempDirs, openEvents, tempDir, testConfig } from './helpers.ts';

const port = 5932;
const host = '127.0.0.1:5932';
const origin = 'http://' + host;
const item: MemoryItem = {
  id: 'm_receipts',
  text: 'Keeps receipts in the blue folder.',
  topics: ['home'],
  version: 2,
  source: 'added by you',
  createdAt: '2026-11-03T00:00:00Z',
  updatedAt: '2026-11-05T00:00:00Z',
};
const add = { text: item.text, topics: item.topics };
const home: Topic = {
  id: 'home',
  name: 'Home',
  description: 'Household and routines',
  sensitive: false,
  sort: 0,
};
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
  const runtimeDir = mkdtempSync('/tmp/mc');
  madeTempDirs.add(runtimeDir);
  const log = mock<Log>();
  const agent = await createAlexAgent(
    testConfig(tempDir(), { port, runtimeDir, secrets: 'env' }),
    log,
  );
  cleanup.push(() => agent.close({ drainMs: 0 }));
  const auth = new LaunchAuth({ db: agent.db, secret: 'FAKE-memory-launch-link' });
  const apply = mock<MemoryPersonApi['apply']>(() => ({ ok: true, item }));
  let view: MemoryView = { revision: 2, items: [item] };
  let lines: MemoryLine[] = [];
  const changeListeners = new Set<Parameters<MemoryPersonApi['onChange']>[0]>();
  const lineListeners = new Map<string, Parameters<MemoryPersonApi['subscribe']>[1]>();
  const forgetAll = mock<MemoryPersonApi['forgetAll']>(() => {
    view = { revision: view.revision + 1, items: [] };
  });
  const memory: MemoryPersonApi = {
    decide: () => ({ refused: 'bad_input' }),
    undo: () => ({ refused: 'bad_input' }),
    usage: () => ({ tokens: 82, limitTokens: 3200 }),
    view: () => view,
    topics: () => [home],
    apply,
    forgetAll,
    conversationState: () => ({ cards: [], lines }),
    subscribe(id, listener) {
      lineListeners.set(id, listener);
      return () => {
        lineListeners.delete(id);
      };
    },
    onChange(listener) {
      changeListeners.add(listener);
      return () => {
        changeListeners.delete(listener);
      };
    },
  };
  const app = createHttpApp({
    memory,
    log,
    port,
    auth,
    service: agent.service,
    pool: agent.pool,
    approvals: agent.approvals,
    sharedFiles: agent.sharedFiles,
    macFiles: agent.macFiles,
    sandbox: agent.sandboxFeed,
    settings: agent.settings,
    release: {
      settings: agent.settings,
      updateSettings(change) {
        agent.userSettings.update(change);
        return Promise.resolve(agent.settings());
      },
      registry: agent.registry,
      keys: agent.keys,
      setup: agent.setup,
      removeAll: () => Promise.reject(new Error('Unexpected remove-all')),
      afterRemoveAll: () => undefined,
    },
  });
  const signIn = await app.request('/?launch=' + auth.secret, { headers: { host } });
  const cookie = signIn.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('Expected a browser session');
  return {
    apply,
    forgetAll,
    log,
    service: agent.service,
    changed(next: MemoryView) {
      view = next;
      for (const listener of changeListeners) listener(view);
    },
    line(id: string, line: MemoryLine) {
      lines = [...lines, line];
      lineListeners.get(id)?.({ line });
    },
    request(
      method: string,
      path: string,
      body?: unknown,
      auth?: { cookie?: false; origin?: string | false; revision?: string },
    ) {
      const headers = new Headers({ host });
      if (auth?.cookie !== false) headers.set('cookie', cookie);
      if (auth?.origin !== false) headers.set('origin', auth?.origin ?? origin);
      if (auth?.revision !== undefined) headers.set('X-Memory-Revision', auth.revision);
      if (body !== undefined) headers.set('content-type', 'application/json');
      return app.request(path, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    },
  };
}

test('Memory HTTP routes require a session and allowed Origin', async () => {
  const app = await fixture();
  const cases = [
    ['GET', '/api/memory'],
    ['POST', '/api/memory', add],
    ['PATCH', '/api/memory/m_receipts', { expectedVersion: 2 }],
    ['DELETE', '/api/memory/m_receipts?expectedVersion=2'],
    ['POST', '/api/memory/forget-all', { confirm: 'forget' }],
    ['PUT', '/api/settings', { memory: { enabled: false } }],
    ['GET', '/api/events'],
    ['GET', '/api/conversations/example/events'],
  ] as const;
  for (const [method, path, body] of cases) {
    const signedOut = await app.request(method, path, body, { cookie: false });
    expect(signedOut.status).toBe(401);
    expect(await signedOut.text()).not.toContain(item.text);
    expect(
      (await app.request(method, path, body, { origin: 'http://localhost:5933' })).status,
    ).toBe(403);
    if (method !== 'GET')
      expect((await app.request(method, path, body, { origin: false })).status).toBe(403);
  }
  const read = await app.request('GET', '/api/memory', undefined, { origin: false });
  expect(read.status).toBe(200);
  expect(read.headers.get('cache-control')).toBe('no-store');
  expect(await read.json()).toEqual({
    enabled: true,
    askFirst: true,
    revision: 2,
    items: [item],
    topics: [home],
    used: { tokens: 82, limitTokens: 3200 },
    limits: DEFAULT_MEMORY_LIMITS,
  });
  expect(app.apply).not.toHaveBeenCalled();
  expect(app.forgetAll).not.toHaveBeenCalled();
});

test('Memory switches update independently through PUT settings', async () => {
  const app = await fixture();
  const first = await app.request('PUT', '/api/settings', { memory: { enabled: false } });
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ memory: { enabled: false, askFirst: true } });
  const second = await app.request('PUT', '/api/settings', { memory: { askFirst: false } });
  expect(second.status).toBe(200);
  expect(await (await app.request('GET', '/api/memory')).json()).toMatchObject({
    enabled: false,
    askFirst: false,
    items: [item],
  });
  expect(
    (await app.request('PUT', '/api/settings', { memory: { enabled: null, askFirst: true } }))
      .status,
  ).toBe(400);
  expect(await (await app.request('GET', '/api/memory')).json()).toMatchObject({
    enabled: false,
    askFirst: false,
  });
});

test('Memory HTTP forwards person changes and returns the current version on conflict', async () => {
  const app = await fixture();
  const added = await app.request('POST', '/api/memory', add);
  expect(added.status).toBe(201);
  expect(await added.json()).toEqual({ ok: true, item });
  app.apply.mockReturnValueOnce({ conflict: true, current: item });
  const edited = await app.request('PATCH', '/api/memory/m_receipts', {
    text: item.text,
    expectedVersion: 1,
  });
  expect(edited.status).toBe(409);
  expect(await edited.json()).toEqual({ conflict: true, current: item });
  app.apply.mockReturnValueOnce({ ok: true });
  const deleted = await app.request('DELETE', '/api/memory/m_receipts?expectedVersion=2');
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual({ ok: true });
  expect(app.apply.mock.calls).toEqual([
    [{ kind: 'add', ...add }],
    [{ kind: 'change', memoryId: item.id, text: item.text, expectedVersion: 1 }],
    [{ kind: 'forget', memoryId: item.id, expectedVersion: 2 }],
  ]);
  app.apply.mockReturnValueOnce({ refused: 'already_saved', memoryId: item.id });
  const duplicate = await app.request('POST', '/api/memory', add);
  expect(duplicate.status).toBe(422);
  expect(await duplicate.json()).toEqual({ refused: 'already_saved', memoryId: item.id });
});

test('Memory HTTP validates text, topics, versions and the forget-everything confirmation', async () => {
  const app = await fixture();
  const invalid = [
    [{ ...add, text: '🧩'.repeat(9) }, 422, 'too_short'],
    [{ ...add, text: '🧩'.repeat(301) }, 422, 'too_long'],
    [{ ...add, topics: ['typo'] }, 422, 'unknown_topic'],
    [{ ...add, topics: ['home', 'home'] }, 422, 'bad_input'],
    [{ ...add, topics: [] }, 422, 'bad_input'],
    [{ ...add, topics: null }, 400, 'bad_input'],
  ] as const;
  for (const [body, status, refused] of invalid) {
    const response = await app.request('POST', '/api/memory', body);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ refused });
  }
  for (const query of [
    '',
    '?expectedVersion=0',
    '?expectedVersion=1e0',
    '?expectedVersion=2&expectedVersion=3',
  ]) {
    expect((await app.request('DELETE', '/api/memory/m_receipts' + query)).status).toBe(400);
  }
  expect(
    (await app.request('PATCH', '/api/memory/m_receipts', { text: null, expectedVersion: 2 }))
      .status,
  ).toBe(400);
  expect(app.apply).not.toHaveBeenCalled();
  for (const body of [
    undefined,
    {},
    { confirm: true },
    { confirm: 'delete' },
    { confirm: 'forget', extra: true },
  ]) {
    expect((await app.request('POST', '/api/memory/forget-all', body)).status).toBe(400);
  }
  expect(app.forgetAll).not.toHaveBeenCalled();
  expect((await app.request('POST', '/api/memory/forget-all', { confirm: 'forget' })).status).toBe(
    204,
  );
  expect(app.forgetAll.mock.calls).toEqual([['forget']]);
});

test('Forget everything rejects a stale or malformed revision and clears on a match', async () => {
  const app = await fixture();
  const forget = (revision: string) =>
    app.request('POST', '/api/memory/forget-all', { confirm: 'forget' }, { revision });
  app.changed({
    revision: 3,
    items: [item, { ...item, id: 'm_new', text: 'Keeps books in the hall.' }],
  });
  const conflict = await forget('2');
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ conflict: true, count: 2 });
  for (const revision of ['', '-1', '2e0', '2.5', '2, 3', '9007199254740992']) {
    expect((await forget(revision)).status).toBe(400);
  }
  expect(app.forgetAll).not.toHaveBeenCalled();
  expect(await (await app.request('GET', '/api/memory')).json()).toMatchObject({
    revision: 3,
    items: [item, { id: 'm_new' }],
  });
  expect((await forget('3')).status).toBe(204);
  expect(app.forgetAll.mock.calls).toEqual([['forget']]);
  expect(await (await app.request('GET', '/api/memory')).json()).toMatchObject({
    revision: 4,
    items: [],
  });
});

test('A successful Memory page save keeps Biscuit out of logs, errors, and conversation notes', async () => {
  const consoleLogs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    spyOn(console, method).mockImplementation(() => undefined),
  );
  try {
    const app = await fixture();
    const { id } = app.service.create();
    const path = '/api/conversations/' + id;
    const live = openEvents(app.request('GET', path + '/events'));
    cleanup.push(live.close);
    await live.until((event) => event.type === 'snapshot');
    const send = (content: string) =>
      app.request('POST', path + '/messages', {
        requestId: crypto.randomUUID(),
        content,
      });
    expect((await send('Hello')).status).toBe(202);
    const isAnswer = (event: (typeof live.events)[number]) =>
      event.type === 'item' && event.item.role === 'assistant';
    const first = await live.until(isAnswer);

    const saved = { ...item, id: 'm_cat', text: 'My cat is called Biscuit.' };
    app.apply.mockImplementationOnce(() => {
      app.changed({ revision: 3, items: [item, saved] });
      return { ok: true, item: saved };
    });
    const response = await app.request('POST', '/api/memory', {
      text: saved.text,
      topics: saved.topics,
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true, item: saved });
    expect(await (await app.request('GET', '/api/memory')).json()).toMatchObject({
      items: [item, saved],
    });

    // Exercise a real instructions-update note in the scripted conversation after the save.
    expect(
      (await app.request('PUT', '/api/settings', { howToWork: 'Use short paragraphs.' })).status,
    ).toBe(200);
    expect((await send('Hello again')).status).toBe(202);
    await live.until((event) => event !== first && isAnswer(event));
    const reloaded = openEvents(app.request('GET', path + '/events'));
    cleanup.push(reloaded.close);
    const snapshot = await reloaded.until((event) => event.type === 'snapshot');
    if (snapshot.type !== 'snapshot') throw new Error('Missing conversation snapshot');
    expect(snapshot.items.filter(({ role }) => role === 'note').map(({ text }) => text)).toContain(
      'Instructions updated: your instructions in Settings changed',
    );
    expect(
      inspect(
        {
          events: live.events,
          snapshot,
          appLogs: app.log.mock.calls,
          consoleLogs: consoleLogs.map((logger) => logger.mock.calls),
        },
        { depth: null, maxArrayLength: null, maxStringLength: null },
      ),
    ).not.toContain('Biscuit');
  } finally {
    for (const logger of consoleLogs) logger.mockRestore();
  }
});

test('Memory HTTP errors log a fixed code and omit private text', async () => {
  const app = await fixture();
  app.log.mockClear();
  const consoleError = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    app.apply.mockImplementationOnce(() => {
      throw new Error(item.text);
    });
    const response = await app.request('POST', '/api/memory', add);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(item.text);
    expect(app.log.mock.calls).toEqual([['memory_unavailable']]);
    expect(consoleError).not.toHaveBeenCalled();
  } finally {
    consoleError.mockRestore();
  }
});

test('Memory streams send live revisions and restore lines in a new snapshot', async () => {
  const app = await fixture();
  const { id } = app.service.create();
  const list = (await app.request('GET', '/api/events')).body?.getReader();
  if (!list) throw new Error('Expected list events');
  cleanup.push(() => list.cancel());
  const nextListEvent = async () => {
    const chunk: unknown = (await list.read()).value;
    if (!(chunk instanceof Uint8Array)) throw new Error('Expected a list stream chunk');
    const payload = new TextDecoder().decode(chunk).match(/^data: (.+)$/m)?.[1];
    if (!payload) throw new Error('Expected a list event');
    return ListEvent.parse(JSON.parse(payload));
  };
  expect(await nextListEvent()).toMatchObject({
    type: 'snapshot',
    memory: { revision: 2, count: 1 },
  });
  app.changed({ revision: 3, items: [] });
  expect(await nextListEvent()).toEqual({ type: 'memory', revision: 3, count: 0 });

  const open = () => {
    const events = openEvents(app.request('GET', '/api/conversations/' + id + '/events'));
    cleanup.push(events.close);
    return events;
  };
  const live = open();
  expect(await live.until((event) => event.type === 'snapshot')).toMatchObject({ memoryLines: [] });
  const line = {
    kind: 'changed',
    id: 'line1',
    requestId: 'request1',
    added: 0,
    changed: 0,
    forgotten: 1,
  } as const;
  app.line(id, line);
  expect(await live.until((event) => event.type === 'memory.line')).toEqual({
    type: 'memory.line',
    line,
  });
  live.close();
  const reopened = open();
  expect(await reopened.until((event) => event.type === 'snapshot')).toMatchObject({
    memoryLines: [line],
  });
});
