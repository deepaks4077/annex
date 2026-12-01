import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { inspect } from 'node:util';
import {
  DEFAULT_MEMORY_LIMITS,
  ListEvent,
  type MemoryCard,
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

async function fixture(now = () => Date.now()) {
  const runtimeDir = mkdtempSync('/tmp/mc');
  madeTempDirs.add(runtimeDir);
  const log = mock<Log>();
  const agent = await createAlexAgent(
    testConfig(tempDir(), { port, runtimeDir, secrets: 'env' }),
    log,
  );
  cleanup.push(() => agent.close({ drainMs: 0 }));
  const auth = new LaunchAuth({ db: agent.db, secret: 'FAKE-memory-launch-link', now });
  const apply = mock<MemoryPersonApi['apply']>(() => ({ ok: true, item }));
  let view: MemoryView = { revision: 2, items: [item] };
  const cards = new Map<string, MemoryCard>();
  const lines = new Map<string, { conversationId: string; line: MemoryLine }>();
  const changeListeners = new Set<Parameters<MemoryPersonApi['onChange']>[0]>();
  const listeners = new Map<string, Set<Parameters<MemoryPersonApi['subscribe']>[1]>>();
  const emit = (id: string, event: { card: MemoryCard } | { line: MemoryLine }) => {
    for (const listener of listeners.get(id) ?? []) listener(event);
  };
  const recordCard = (card: MemoryCard) => {
    cards.set(card.id, card);
    emit(card.conversationId, { card });
  };
  const decide = mock<MemoryPersonApi['decide']>((id, cardId, decision) => {
    const card = cards.get(cardId);
    if (!card || card.conversationId !== id) return { refused: 'no_longer_exists' };
    if (decision.revision !== card.revision) return { conflict: true, card };
    const updated: MemoryCard = {
      ...card,
      revision: card.revision + 1,
      status: decision.accept ? 'accepted' : 'declined',
      reason: undefined,
      items: card.items.map(({ oldText: _old, text: _text, ...item }) => item),
    };
    recordCard(updated);
    return { ok: true, card: updated };
  });
  const undo = mock<MemoryPersonApi['undo']>((id) => {
    for (const [lineId, { conversationId, line }] of lines) {
      if (line.kind !== 'auto' || line.undoId !== id || line.state !== 'saved') continue;
      if (!line.undoUntil || now() >= Date.parse(line.undoUntil))
        return { refused: 'no_longer_exists' };
      const updated: MemoryLine = {
        ...line,
        state: 'undone',
        text: undefined,
        undoId: undefined,
        undoUntil: undefined,
      };
      lines.set(lineId, { conversationId, line: updated });
      emit(conversationId, { line: updated });
      return { ok: true };
    }
    return { refused: 'no_longer_exists' };
  });
  const forgetAll = mock<MemoryPersonApi['forgetAll']>(() => {
    view = { revision: view.revision + 1, items: [] };
  });
  const memory: MemoryPersonApi = {
    decide,
    undo,
    usage: () => ({ tokens: 82, limitTokens: 3200 }),
    view: () => view,
    topics: () => [home],
    apply,
    forgetAll,
    conversationState: (id) => ({
      cards: [...cards.values()].filter(({ conversationId }) => conversationId === id),
      lines: [...lines.values()]
        .filter(({ conversationId }) => conversationId === id)
        .map(({ line }) => line),
    }),
    subscribe(id, listener) {
      const active = listeners.get(id) ?? new Set();
      listeners.set(id, active);
      active.add(listener);
      return () => {
        active.delete(listener);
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
    decide,
    undo,
    card: recordCard,
    forgetAll,
    log,
    memory,
    sessionIdleMs: auth.sessionIdleMs,
    service: agent.service,
    changed(next: MemoryView) {
      view = next;
      for (const listener of changeListeners) listener(view);
    },
    line(id: string, line: MemoryLine) {
      lines.set(line.id, { conversationId: id, line });
      emit(id, { line });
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

const proposal = (conversationId: string): MemoryCard => ({
  id: 'c_test',
  conversationId,
  toolCallId: 'call_test',
  revision: 2,
  kind: 'single',
  webPage: false,
  sensitive: false,
  flaggedByAlex: true,
  reason: 'Biscuit came up once.',
  status: 'open',
  items: [
    { itemId: 'item_test', kind: 'add', text: 'My cat is called Biscuit.', topics: ['home'] },
  ],
});

test.each(['conversationState', 'subscribe'] as const)(
  'Conversation catch-up stays connected on a failed memory %s and recovers both records',
  async (method) => {
    const app = await fixture();
    const { id } = app.service.create();
    const card = proposal(id);
    const line: MemoryLine = {
      kind: 'auto',
      action: 'add',
      id: 'line-reconnect',
      toolCallId: 'line-anchor',
      memoryId: 'memory-reconnect',
      state: 'expired',
      text: 'Uses the blue folder for receipts.',
    };
    const path = '/api/conversations/' + id + '/events';
    app.card(card);
    app.line(id, line);
    const initial = openEvents(app.request('GET', path));
    cleanup.push(initial.close);
    expect(await initial.until((event) => event.type === 'snapshot')).toMatchObject({
      memoryCards: [card],
      memoryLines: [line],
    });
    initial.close();

    app.log.mockClear();
    const fail = () => {
      throw new Error('Biscuit must stay out of the logs.');
    };
    if (method === 'conversationState')
      spyOn(app.memory, 'conversationState').mockImplementationOnce(fail);
    else spyOn(app.memory, 'subscribe').mockImplementationOnce(fail);
    const degraded = openEvents(app.request('GET', path));
    cleanup.push(degraded.close);
    expect(await degraded.until((event) => event.type === 'snapshot')).toMatchObject({
      memoryUnavailable: true,
      memoryCards: [],
      memoryLines: [],
    });
    expect(app.log.mock.calls).toEqual([['memory_unavailable']]);

    const recovery = await app.request(
      'GET',
      '/api/conversations/' + id + '/memory-cards?includeLines=1',
    );
    expect(recovery.status).toBe(200);
    expect(await recovery.json()).toEqual({ cards: [card], lines: [line] });
    if (method === 'subscribe') {
      expect(
        await degraded.until((event) => event.type === 'snapshot' && !event.memoryUnavailable),
      ).toMatchObject({
        memoryCards: [card],
        memoryLines: [line],
      });
    }
    const updated = { ...card, revision: card.revision + 1 };
    app.card(updated);
    expect(await degraded.until((event) => event.type === 'memory.card')).toEqual({
      type: 'memory.card',
      card: updated,
    });
  },
);

test('Saved messages and live updates arrive even when every conversation memory read fails', async () => {
  const app = await fixture();
  const { id } = app.service.create();
  const path = '/api/conversations/' + id;
  const initial = openEvents(app.request('GET', path + '/events'));
  cleanup.push(initial.close);
  await initial.until((event) => event.type === 'snapshot');
  const send = async (content: string) => {
    const result = await app.request('POST', path + '/messages', {
      content,
      requestId: crypto.randomUUID(),
    });
    expect(result.status).toBe(202);
  };
  await send('Message saved before the outage.');
  await initial.until((event) => event.type === 'item' && event.item.role === 'assistant');
  initial.close();

  spyOn(app.memory, 'conversationState').mockImplementation(() => {
    throw new Error('Biscuit must stay out of the logs.');
  });
  const degraded = openEvents(app.request('GET', path + '/events'));
  cleanup.push(degraded.close);
  const snapshot = await degraded.until((event) => event.type === 'snapshot');
  if (snapshot.type !== 'snapshot') throw new Error('Expected a conversation snapshot');
  expect(snapshot.memoryUnavailable).toBe(true);
  expect(
    snapshot.items.some(
      ({ role, text }) => role === 'user' && text === 'Message saved before the outage.',
    ),
  ).toBe(true);
  const memoryPath = path + '/memory-cards?includeLines=1';
  for (const _ of [1, 2]) expect((await app.request('GET', memoryPath)).status).toBe(500);
  await send('Message sent while memory is unavailable.');
  expect(
    await degraded.until((event) => event.type === 'item' && event.item.role === 'user'),
  ).toMatchObject({
    item: { text: 'Message sent while memory is unavailable.' },
  });
  await degraded.until((event) => event.type === 'item' && event.item.role === 'assistant');
  expect(inspect(app.log.mock.calls)).not.toContain('Biscuit');
});

test('A background memory recovery read does not extend a signed-in session', async () => {
  let now = Date.now();
  const app = await fixture(() => now);
  const { id } = app.service.create();
  const path = '/api/conversations/' + id + '/memory-cards';
  now += app.sessionIdleMs - 1;
  const recovery = await app.request('GET', path + '?includeLines=1');
  expect(recovery.status).toBe(200);
  expect(recovery.headers.has('set-cookie')).toBe(false);
  now++;
  expect((await app.request('GET', path + '?includeLines=1')).status).toBe(401);
});

test('Card and Undo HTTP routes enforce sign-in, same origin and conversation ownership', async () => {
  const app = await fixture();
  const { id } = app.service.create();
  const other = app.service.create();
  const card = proposal(id);
  app.card(card);
  const cards = `/api/conversations/${id}/memory-cards`;
  const decision = { revision: card.revision, accept: true };
  for (const [method, path, body] of [
    ['GET', cards, undefined],
    ['GET', cards + '?includeLines=1', undefined],
    ['POST', `${cards}/${card.id}/decide`, decision],
    ['POST', '/api/memory/undo/undo_test', undefined],
  ] as const) {
    const signedOut = await app.request(method, path, body, { cookie: false });
    expect(signedOut.status).toBe(401);
    expect(await signedOut.text()).not.toContain('Biscuit');
    expect((await app.request(method, path, body, { origin: 'http://other.invalid' })).status).toBe(
      403,
    );
    if (method === 'POST')
      expect((await app.request(method, path, body, { origin: false })).status).toBe(403);
  }
  expect(await (await app.request('GET', cards, undefined, { origin: false })).json()).toEqual([
    card,
  ]);
  const otherPath = `/api/conversations/${other.id}/memory-cards`;
  expect(await (await app.request('GET', otherPath)).json()).toEqual([]);
  const wrong = await app.request('POST', `${otherPath}/${card.id}/decide`, decision);
  expect(wrong.status).toBe(404);
  expect(await wrong.text()).not.toContain('Biscuit');
  expect(app.decide).not.toHaveBeenCalled();
  expect(app.undo).not.toHaveBeenCalled();
});

test('Card decisions reject malformed edits and stale revisions, then stream a text-free outcome to both tabs', async () => {
  const app = await fixture();
  const { id } = app.service.create();
  const card = proposal(id);
  app.card(card);
  const open = () => {
    const stream = openEvents(app.request('GET', `/api/conversations/${id}/events`));
    cleanup.push(stream.close);
    return stream;
  };
  const first = open();
  const second = open();
  for (const stream of [first, second])
    expect(await stream.until((e) => e.type === 'snapshot')).toMatchObject({ memoryCards: [card] });

  const path = `/api/conversations/${id}/memory-cards/${card.id}/decide`;
  const request = { revision: card.revision, accept: true };
  const edit = { itemId: 'item_test', include: true };
  for (const [body, status, refused] of [
    [{ ...request, items: null }, 400, 'bad_input'],
    [{ ...request, items: [{ ...edit, text: null }] }, 400, 'bad_input'],
    [
      {
        ...request,
        revision: 1,
        items: Array.from({ length: 21 }, (_, i) => ({ ...edit, itemId: String(i) })),
      },
      400,
      'bad_input',
    ],
    [{ ...request, items: [edit, edit] }, 400, 'bad_input'],
    [{ ...request, items: [{ ...edit, topics: ['home', 'home'] }] }, 422, 'bad_input'],
    [{ ...request, items: [{ ...edit, topics: ['unknown'] }] }, 422, 'unknown_topic'],
    [{ ...request, items: [{ ...edit, text: 'tiny' }] }, 422, 'too_short'],
    [{ ...request, items: [{ ...edit, text: 'X'.repeat(301) }] }, 422, 'too_long'],
  ] as const) {
    const response = await app.request('POST', path, body);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ refused });
  }
  expect(app.decide).not.toHaveBeenCalled();
  const stale = await app.request('POST', path, { ...request, revision: 1 });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ conflict: true, card });
  const valid = {
    ...request,
    items: [{ ...edit, text: 'Biscuit is the name of my cat.', topics: ['home'] }],
  };
  const response = await app.request('POST', path, valid);
  expect(response.status).toBe(200);
  expect(app.decide.mock.calls.at(-1)).toEqual([id, card.id, valid]);
  const { reason: _reason, ...cardWithoutReason } = card;
  const decided: MemoryCard = {
    ...cardWithoutReason,
    revision: 3,
    status: 'accepted',
    items: [{ itemId: 'item_test', kind: 'add', topics: ['home'] }],
  };
  expect(await response.json()).toEqual({ ok: true, card: decided });
  for (const stream of [first, second]) {
    const event = await stream.until((e) => e.type === 'memory.card');
    expect(event).toEqual({ type: 'memory.card', card: decided });
    expect(JSON.stringify(event)).not.toContain('Biscuit');
  }
  const reopened = open();
  const snapshot = await reopened.until((e) => e.type === 'snapshot');
  expect(snapshot).toMatchObject({ memoryCards: [decided] });
  expect(JSON.stringify(snapshot)).not.toContain('Biscuit');
  expect(inspect(app.log.mock.calls)).not.toContain('Biscuit');
});

test('Undo is delegated, refuses expiry at 30 seconds, and catches up from the snapshot', async () => {
  const start = Date.parse('2026-11-30T00:00:00Z');
  let now = start;
  const app = await fixture(() => now);
  const { id } = app.service.create();
  const path = `/api/conversations/${id}/events`;
  const live = openEvents(app.request('GET', path));
  cleanup.push(live.close);
  await live.until((event) => event.type === 'snapshot');
  const line: MemoryLine = {
    kind: 'auto',
    id: 'line_test',
    action: 'add',
    toolCallId: 'call_test',
    memoryId: 'm_test',
    state: 'saved',
    undoId: 'undo_test',
    undoUntil: new Date(start + 30_000).toISOString(),
    text: 'My cat is called Biscuit.',
  };
  app.line(id, line);
  app.line(id, { ...line, id: 'line_late', undoId: 'undo_late' });
  expect(await live.until((e) => e.type === 'memory.line')).toEqual({ type: 'memory.line', line });
  now = start + 29_999;
  expect(await (await app.request('POST', '/api/memory/undo/undo_test')).json()).toEqual({
    ok: true,
  });
  const undone = await live.until(
    (e) => e.type === 'memory.line' && e.line.kind === 'auto' && e.line.state === 'undone',
  );
  expect(JSON.stringify(undone)).not.toContain('Biscuit');
  now++;
  const expired = await app.request('POST', '/api/memory/undo/undo_late');
  expect(expired.status).toBe(422);
  expect(await expired.json()).toEqual({ refused: 'no_longer_exists' });
  const reopened = openEvents(app.request('GET', path));
  cleanup.push(reopened.close);
  expect(await reopened.until((e) => e.type === 'snapshot')).toMatchObject({
    memoryLines: [
      expect.objectContaining({ id: 'line_test', state: 'undone' }),
      expect.objectContaining({ id: 'line_late' }),
    ],
  });
});

test('Unexpected card and Undo errors never expose Biscuit in an error, log or record note', async () => {
  const app = await fixture();
  const { id } = app.service.create();
  const card = proposal(id);
  app.card(card);
  const fail = () => {
    throw new Error('My cat is called Biscuit.');
  };
  app.decide.mockImplementationOnce(fail);
  app.undo.mockImplementationOnce(fail);
  app.log.mockClear();
  const log = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    for (const response of [
      await app.request('POST', `/api/conversations/${id}/memory-cards/${card.id}/decide`, {
        revision: card.revision,
        accept: true,
      }),
      await app.request('POST', '/api/memory/undo/undo_test'),
    ]) {
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain('Biscuit');
    }
    expect(app.log.mock.calls).toEqual([['memory_unavailable'], ['memory_unavailable']]);
    expect(log).not.toHaveBeenCalled();
    const stream = openEvents(app.request('GET', `/api/conversations/${id}/events`));
    cleanup.push(stream.close);
    const snapshot = await stream.until((e) => e.type === 'snapshot');
    if (snapshot.type !== 'snapshot') throw new Error('Expected conversation snapshot');
    expect(JSON.stringify(snapshot.items.filter(({ role }) => role === 'note'))).not.toContain(
      'Biscuit',
    );
  } finally {
    log.mockRestore();
  }
});
