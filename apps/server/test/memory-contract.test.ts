import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import {
  ConversationEvent,
  ListEvent,
  PROTOCOL_VERSION,
  SCRIPTED_MODEL,
  SCRIPTED_SLOW_MODEL,
  type MemoryCard,
  type MemoryLine,
} from '@alexagent/protocol';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { z } from 'zod';
import { createAlexAgent, type AlexAgentOverrides, type Log } from '../src/app.ts';
import {
  allowEverything,
  isHandedToMemory,
  issueTicket,
  type AllowedCall,
  type PermissionRequest,
} from '../src/approvals/gate.ts';
import { migrate } from '../src/conversations/service.ts';
import { conversationFile, createScriptedModels } from '../src/harness/index.ts';
import { migrateMemory } from '../src/memory/migrate.ts';
import type { MemoryPersonApi, ProposeResult } from '../src/memory/types.ts';
import { Secret } from '../src/runtime/secrets.ts';
import { openDatabase } from '../src/runtime/sqlite.ts';
import {
  defineHostTool,
  hostToolRegistration,
  type HostToolDefinition,
} from '../src/tools/types.ts';
import { openEvents, madeTempDirs, tempDir, testConfig } from './helpers.ts';
import { stepItem } from './tool-helpers.ts';

const port = 5931;
const host = `127.0.0.1:${String(port)}`;
const headers = { host, origin: `http://${host}` };
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openAgent(dataDir: string, overrides: AlexAgentOverrides = {}, log?: Log) {
  const runtimeDir = mkdtempSync('/tmp/mc');
  madeTempDirs.add(runtimeDir);
  const config = testConfig(dataDir, { port, runtimeDir, secrets: 'env' });
  const app = await createAlexAgent(config, log ?? (() => undefined), overrides);
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= app.close({ drainMs: 0 }));
  cleanups.push(close);
  return {
    ...app,
    close,
    events(id: string) {
      const stream = openEvents(app.app.request(`/api/conversations/${id}/events`, { headers }));
      cleanups.push(stream.close);
      return stream;
    },
    async listEvents() {
      const response = await app.app.request('/api/events', { headers });
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Expected the list stream');
      const close = () => reader.cancel();
      cleanups.push(close);
      return {
        close,
        async next() {
          const chunk: unknown = (await reader.read()).value;
          if (!(chunk instanceof Uint8Array)) throw new Error('Expected a list event');
          const payload = new TextDecoder().decode(chunk).match(/^data: (.+)$/m)?.[1];
          if (!payload) throw new Error('Expected a list event payload');
          return ListEvent.parse(JSON.parse(payload));
        },
      };
    },
    send: (id: string, content: string) =>
      app.service.send(id, { requestId: crypto.randomUUID(), content }),
  };
}

const searchRequest: PermissionRequest = {
  conversationId: 'test-conversation',
  toolCallId: 'test-call',
  tool: 'web_search',
  args: { query: 'coffee' },
  runsIn: 'none',
};

test('only the original ticket issued with a Memory hand-off is recognized', async () => {
  const issued = issueTicket({ ...searchRequest, tool: 'memory_write' }, { handedTo: 'memory' });
  const search = issueTicket(searchRequest);
  const allowed = await allowEverything.check({ ...searchRequest, tool: 'memory_write' });
  expect(issued.handedTo).toBe('memory');
  expect(isHandedToMemory(issued)).toBe(true);
  expect(isHandedToMemory({ ...issued, handedTo: 'memory' })).toBe(false);
  expect(isHandedToMemory({ ...search, handedTo: 'memory' })).toBe(false);
  expect(isHandedToMemory(search)).toBe(false);
  const original = { ...issued };
  for (const [key, changed] of Object.entries({
    conversationId: 'another-conversation',
    toolCallId: 'another-call',
    tool: 'web_search',
    args: { query: 'another query' },
    handedTo: undefined,
  })) {
    expect(Reflect.set(issued, key, changed)).toBe(false);
  }
  expect(issued).toEqual(original);
  expect(isHandedToMemory(issued)).toBe(true);
  if (allowed.kind !== 'allow') throw new Error('Expected the stand-in to allow the call');
  expect(isHandedToMemory(allowed.ticket)).toBe(false);
});

test('app.sqlite migration adds the memory schema and preserves its metadata revision', async () => {
  const dataDir = tempDir();
  const existing = openDatabase(join(dataDir, 'app.sqlite'));
  migrate(existing);
  existing.close();
  const first = await openAgent(dataDir);
  const { id } = first.service.create({ title: 'Before reopening' });
  const revisionQuery = 'SELECT revision FROM memory_meta';
  expect(first.db.query(revisionQuery).all()).toEqual([{ revision: 0 }]);
  first.db.run('UPDATE memory_meta SET revision = 7');
  migrateMemory(first.db);
  expect(first.db.query(revisionQuery).all()).toEqual([{ revision: 7 }]);
  await first.close();

  const reopened = await openAgent(dataDir);
  expect(reopened.service.titleOf(id)).toBe('Before reopening');
  expect(reopened.db.query(revisionQuery).all()).toEqual([{ revision: 7 }]);
  const primaryKeys = {
    conversation_memory: ['conversation_id'],
    memories: ['id'],
    memory_card_items: ['card_id', 'position'],
    memory_cards: ['id'],
    memory_known: ['conversation_id', 'memory_id'],
    memory_lines: ['id'],
    memory_meta: [],
    memory_seen: ['conversation_id', 'request_id'],
    memory_tool_results: ['conversation_id', 'tool_call_id'],
    memory_topics: ['memory_id', 'topic_id'],
    memory_undo: ['id'],
    topics: ['id'],
  };
  const tables = Object.keys(primaryKeys);
  const tableNames = reopened.db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
    )
    .all()
    .map(({ name }) => name);
  expect(
    tableNames.filter((name) => /^(memories|memory_|conversation_memory|topics)/.test(name)),
  ).toEqual(tables);
  for (const [table, key] of Object.entries(primaryKeys)) {
    if (table === 'topics') {
      expect(reopened.db.query('SELECT id, reserved FROM topics ORDER BY sort').all()).toEqual(
        ['personal', 'family', 'work', 'home', 'health', 'money', 'interests', 'preferences'].map(
          (id) => ({ id, reserved: 1 }),
        ),
      );
    } else if (table !== 'memory_meta')
      expect(reopened.db.query(`SELECT * FROM ${table}`).all()).toEqual([]);
    const columns = reopened.db
      .query<{ name: string }, [string]>(
        'SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk',
      )
      .all(table);
    expect(columns.map(({ name }) => name)).toEqual(key);
  }
  const indexes = reopened.db
    .query<{ name: string; tableName: string }, []>(
      `
    SELECT name, tbl_name AS tableName FROM sqlite_schema
    WHERE type = 'index' AND name LIKE 'memory_%' ORDER BY tbl_name, name
  `,
    )
    .all();
  const indexColumns = (name: string) =>
    reopened.db
      .query<{ name: string }, [string]>('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
      .all(name)
      .map((column) => column.name);
  expect(
    indexes.map(({ name, tableName }) => ({ tableName, columns: indexColumns(name) })),
  ).toEqual([
    { tableName: 'memory_cards', columns: ['conversation_id', 'status'] },
    { tableName: 'memory_lines', columns: ['conversation_id'] },
    { tableName: 'memory_undo', columns: ['expires_at'] },
  ]);
  const uniqueLineIndexes = reopened.db
    .query<{ name: string }, []>(
      "SELECT name FROM pragma_index_list('memory_lines') WHERE origin = 'u'",
    )
    .all();
  expect(uniqueLineIndexes.map(({ name }) => indexColumns(name))).toEqual([
    ['conversation_id', 'request_id'],
  ]);
  const foreignKeys = reopened.db.query<
    {
      parent: string;
      fromColumn: string;
      toColumn: string;
      onDelete: string;
    },
    [string]
  >(`SELECT "table" AS parent, "from" AS fromColumn, "to" AS toColumn, on_delete AS onDelete
    FROM pragma_foreign_key_list(?) ORDER BY "from"`);
  for (const table of tables) {
    const expected =
      table === 'memory_topics'
        ? [
            { parent: 'memories', fromColumn: 'memory_id', toColumn: 'id', onDelete: 'CASCADE' },
            { parent: 'topics', fromColumn: 'topic_id', toColumn: 'id', onDelete: 'NO ACTION' },
          ]
        : table === 'memory_card_items'
          ? [{ parent: 'memory_cards', fromColumn: 'card_id', toColumn: 'id', onDelete: 'CASCADE' }]
          : [];
    expect(foreignKeys.all(table)).toEqual(expected);
  }
});

test('titleOf and isLive reflect renames and hide a conversation as soon as deletion starts', async () => {
  const { service, db } = await openAgent(tempDir());
  const { id } = service.create({ title: 'First title' });
  expect(service.titleOf(id)).toBe('First title');
  expect(service.isLive(id)).toBe(true);
  await service.update(id, { title: 'Current title' });
  expect(service.titleOf(id)).toBe('Current title');
  const deleting = service.delete(id);
  const marked = db
    .query<{ deleted_at: string | null }, [string]>(
      'SELECT deleted_at FROM conversations WHERE id = ?',
    )
    .get(id);
  expect(typeof marked?.deleted_at).toBe('string');
  expect(service.titleOf(id)).toBeUndefined();
  expect(service.isLive(id)).toBe(false);
  await deleting;
  expect(service.titleOf(id)).toBeUndefined();
  expect(service.isLive(id)).toBe(false);
});

test('contextWindow returns undefined for scripted and unknown models', async () => {
  const { registry } = await openAgent(tempDir());
  expect(registry.contextWindow(SCRIPTED_MODEL)).toBeUndefined();
  expect(registry.contextWindow(SCRIPTED_SLOW_MODEL)).toBeUndefined();
  expect(registry.contextWindow('openrouter/unknown-model')).toBeUndefined();
});

test('both streams read empty state from the Memory stub and deletion calls its cleanup', async () => {
  const agent = await openAgent(tempDir());
  const { id } = agent.service.create();
  const conversationState = spyOn(agent.memory, 'conversationState');
  const view = spyOn(agent.memory, 'view');
  const forgetConversation = spyOn(agent.memory, 'forgetConversation');
  const events = agent.events(id);
  const snapshot = await events.until((event) => event.type === 'snapshot');
  expect(ConversationEvent.parse(snapshot)).toMatchObject({
    protocolVersion: PROTOCOL_VERSION,
    memoryCards: [],
    memoryLines: [],
  });
  expect(conversationState).toHaveBeenCalledWith(id);

  const list = await agent.listEvents();
  expect(await list.next()).toMatchObject({
    type: 'snapshot',
    protocolVersion: PROTOCOL_VERSION,
    memory: { revision: 0, count: 0 },
    conversations: [{ id }],
  });
  await list.close();
  expect(view).toHaveBeenCalledTimes(1);
  await agent.service.delete(id);
  expect(forgetConversation).toHaveBeenCalledWith(id);
});

test.each(['reads', 'subscriptions'] as const)(
  'memory %s can fail without logging text or breaking either stream',
  async (source) => {
    const marker = 'private memory failure marker';
    const fail = () => {
      throw new Error(marker);
    };
    const log = mock<Log>(() => undefined);
    const agent = await openAgent(tempDir(), {}, log);
    const { id } = agent.service.create();
    if (source === 'reads') {
      spyOn(agent.memory, 'view').mockImplementation(fail);
      spyOn(agent.memory, 'conversationState').mockImplementation(fail);
    } else {
      spyOn(agent.memory, 'onChange').mockImplementation(fail);
      spyOn(agent.memory, 'subscribe').mockImplementation(fail);
    }
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const conversation = agent.events(id);
      expect(await conversation.until(() => true)).toMatchObject({
        type: 'snapshot',
        memoryCards: [],
        memoryLines: [],
      });
      const list = await agent.listEvents();
      expect(await list.next()).toMatchObject({
        type: 'snapshot',
        memory: { revision: 0, count: 0 },
      });
      await agent.service.update(id, { title: 'Still connected' });
      const summary = { id, title: 'Still connected' };
      expect(await conversation.until(({ type }) => type === 'conversation')).toMatchObject({
        conversation: summary,
      });
      expect(await list.next()).toMatchObject({ type: 'upsert', conversation: summary });
      expect(log.mock.calls.filter(([code]) => code === 'memory_unavailable')).toEqual([
        ['memory_unavailable'],
        ['memory_unavailable'],
      ]);
      expect(Bun.inspect(log.mock.calls)).not.toContain(marker);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  },
);

test('memory streams send state before live updates and unsubscribe when closed', async () => {
  const agent = await openAgent(tempDir());
  const { id } = agent.service.create();
  const card: MemoryCard = {
    id: 'card-1',
    conversationId: id,
    toolCallId: 'call-1',
    revision: 1,
    kind: 'single',
    status: 'open',
    webPage: false,
    sensitive: false,
    flaggedByAlex: false,
    items: [{ itemId: 'item-1', kind: 'add', text: 'Likes examples' }],
  };
  const line: MemoryLine = {
    kind: 'changed',
    id: 'line-1',
    requestId: 'request-1',
    added: 1,
    changed: 0,
    forgotten: 0,
  };
  const item = {
    id: 'memory-1',
    text: 'Likes examples',
    version: 1,
    topics: ['preferences'],
    source: 'Added by you',
    createdAt: '2026-11-30T00:00:00Z',
    updatedAt: '2026-11-30T00:00:00Z',
  };
  const releaseConversation = Promise.withResolvers<undefined>();
  const releaseList = Promise.withResolvers<undefined>();
  const stopConversation = mock(() => releaseConversation.resolve(undefined));
  const stopList = mock(() => releaseList.resolve(undefined));
  const view = { revision: 1, items: [item] };
  let emitConversation: Parameters<MemoryPersonApi['subscribe']>[1] | undefined;
  let emitList: Parameters<MemoryPersonApi['onChange']>[0] | undefined;
  spyOn(agent.memory, 'conversationState').mockReturnValue({ cards: [card], lines: [line] });
  spyOn(agent.memory, 'view').mockReturnValue(view);
  const subscribe = spyOn(agent.memory, 'subscribe').mockImplementation((_id, emit) => {
    emitConversation = emit;
    emit({ card }); // Caller should see the snapshot before any memory events.
    return stopConversation;
  });
  spyOn(agent.memory, 'onChange').mockImplementation((emit) => {
    emitList = emit;
    emit(view);
    return stopList;
  });

  const conversation = agent.events(id);
  expect(await conversation.until(() => true)).toMatchObject({
    type: 'snapshot',
    memoryCards: [card],
    memoryLines: [line],
  });
  expect(subscribe.mock.calls[0]?.[0]).toBe(id);
  const list = await agent.listEvents();
  expect(await list.next()).toMatchObject({ type: 'snapshot', memory: { revision: 1, count: 1 } });
  if (!emitConversation || !emitList) throw new Error('Expected both memory subscriptions');
  const updatedCard = { ...card, revision: 2 };
  const updatedLine = { ...line, added: 2 };
  emitConversation({ card: updatedCard });
  emitConversation({ line: updatedLine });
  emitList({ revision: 2, items: [] });
  expect(await conversation.until(({ type }) => type === 'memory.card')).toEqual({
    type: 'memory.card',
    card: updatedCard,
  });
  expect(await conversation.until(({ type }) => type === 'memory.line')).toEqual({
    type: 'memory.line',
    line: updatedLine,
  });
  expect(await list.next()).toEqual({ type: 'memory', revision: 2, count: 0 });
  conversation.close();
  await list.close();
  await Promise.all([releaseConversation.promise, releaseList.promise]);
  expect(stopConversation).toHaveBeenCalledTimes(1);
  expect(stopList).toHaveBeenCalledTimes(1);
});

test('a conversation created during list subscription appears only in the first snapshot', async () => {
  const agent = await openAgent(tempDir());
  const title = 'Created during subscription';
  spyOn(agent.memory, 'onChange').mockImplementation(() => {
    agent.service.create({ title });
    return () => undefined;
  });

  const list = await agent.listEvents();
  expect(await list.next()).toMatchObject({ type: 'snapshot', conversations: [{ title }] });
  const later = agent.service.create({ title: 'Created after the snapshot' });
  expect(await list.next()).toEqual({ type: 'upsert', conversation: later });
  await list.close();
});

test('the Memory sweep runs at boot, every minute, and stops on close', async () => {
  let now = new Date('2026-11-30T00:00:00Z');
  const agent = await openAgent(tempDir(), { now: () => now });
  const sweep = spyOn(agent.memory, 'sweep');
  const schedule = spyOn(globalThis, 'setInterval');
  const cancel = spyOn(globalThis, 'clearInterval');
  try {
    expect(sweep).not.toHaveBeenCalled();
    await agent.boot();
    expect(schedule.mock.calls.filter(([, delay]) => delay === 60_000)).toHaveLength(1);
    expect(sweep.mock.calls).toEqual([[now]]);
    const scheduled = schedule.mock.calls.findIndex(([, delay]) => delay === 60_000);
    const callback: unknown = schedule.mock.calls[scheduled]?.[0];
    const timer: unknown = schedule.mock.results[scheduled]?.value;
    if (typeof callback !== 'function' || !timer) throw new Error('Expected the sweep timer');
    // Drive the timer callback with an injected clock instead of waiting a real minute.
    const tick = callback as () => void;
    const first = now;
    now = new Date('2026-11-30T00:01:00Z');
    tick();
    const second = now;
    now = new Date('2026-11-30T00:02:00Z');
    tick();
    await agent.close();
    expect(cancel.mock.calls.some(([handle]) => handle === timer)).toBe(true);
    tick(); // Also ignore a tick queued just before closing.
    expect(sweep.mock.calls).toEqual([[first], [second], [now]]);
  } finally {
    schedule.mockRestore();
    cancel.mockRestore();
  }
});

test('page edits emit list changes and missing Undo or conversation is refused', async () => {
  const { memory } = await openAgent(tempDir());
  const conversationListener = mock(() => undefined);
  const listListener = mock(() => undefined);
  const stopConversation = memory.subscribe('conversation', conversationListener);
  const stopList = memory.onChange(listListener);
  expect(memory.apply({ kind: 'add', text: 'An example', topics: ['personal'] })).toMatchObject({
    ok: true,
    item: { text: 'An example' },
  });
  expect(listListener).toHaveBeenCalledTimes(1);
  expect(listListener).toHaveBeenCalledWith(memory.view());
  expect(memory.undo('undo')).toEqual({ refused: 'no_longer_exists' });
  expect(memory.decide('conversation', 'card', { revision: 1, accept: true })).toEqual({
    refused: 'conversation_gone',
  });
  expect(memory.forgetAll('forget')).toBeUndefined();
  expect(conversationListener).not.toHaveBeenCalled();
  expect(listListener).toHaveBeenCalledTimes(2);
  expect(listListener).toHaveBeenLastCalledWith({ revision: 2, items: [] });
  stopConversation();
  stopList();
});

test('a duplicate tool proposal result carries the existing memory id', () => {
  function duplicateId(result: ProposeResult): string | undefined {
    return 'refused' in result && result.refused === 'already_saved' ? result.memoryId : undefined;
  }
  expect(duplicateId({ refused: 'already_saved', memoryId: 'm_existing' })).toBe('m_existing');
  expect(duplicateId({ refused: 'memory_off' })).toBeUndefined();
});

const tinyFish = {
  openRouter: undefined,
  tinyFish: new Secret('tf-FAKEKEY-for-memory-contract'),
};

function interrupted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('Tool cancelled')), { once: true });
  });
}

async function savedToolResult(dataDir: string, id: string) {
  const ctx = BACKGROUND_CONTEXT;
  const storage = await openNodeSqliteStorage(conversationFile(dataDir, id));
  const models = createScriptedModels({ normal: 5000, slow: 20 });
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, ctx);
  try {
    const root = await harness.root(ctx);
    const page = await root.entries({ order: 'ascending' }, 100, undefined, ctx);
    const result = page.items.find((entry) => entry.kind === 'pi.tool-result');
    const model = z.object({ isError: z.boolean(), content: z.array(z.unknown()) });
    const data = z.object({ diagnostics: z.array(z.unknown()) });
    return { ...model.parse(result?.model?.[0]), ...data.parse(result?.data) };
  } finally {
    await harness.close(ctx);
  }
}

test.each([
  ['allows with a fresh ticket', 'coffee', 'ok'],
  ['blocks through Locked and records the refusal', 'keychain', 'blocked'],
] as const)('web_search recovery %s', async (_name, query, status) => {
  const dataDir = tempDir();
  const requests: PermissionRequest[] = [];
  const fetchStarted = Promise.withResolvers<undefined>();
  const first = await openAgent(dataDir, {
    secrets: tinyFish,
    gate: {
      check: (request) => {
        requests.push(request);
        return allowEverything.check(request);
      },
    },
    fetch: mock((_input: unknown, init?: RequestInit) => {
      fetchStarted.resolve(undefined);
      if (!init?.signal) return Promise.reject(new Error('Expected the tool abort signal'));
      return interrupted(init.signal);
    }) as unknown as typeof fetch,
  });
  const { id } = first.service.create();
  await first.send(id, `search ${query}`);
  await fetchStarted.promise;
  expect(requests).toHaveLength(1);
  const firstCheck = requests[0];
  if (!firstCheck) throw new Error('Expected the original permission check');
  const { toolCallId } = firstCheck;
  expect(firstCheck).toEqual({ ...searchRequest, conversationId: id, toolCallId, args: { query } });
  await first.close();

  const fetchResult = mock(() =>
    Promise.resolve(
      Response.json({
        results: [{ title: 'Mock search result', url: 'https://example.test/search' }],
      }),
    ),
  );
  const reopened = await openAgent(dataDir, {
    secrets: tinyFish,
    fetch: fetchResult as unknown as typeof fetch,
  });
  const checked = spyOn(reopened.approvals, 'check');
  const lockedRefused = spyOn(reopened.service, 'noteLockedRefusal');
  await reopened.boot();
  const events = reopened.events(id);
  const stepOf = (event: ConversationEvent) =>
    event.type === 'snapshot'
      ? event.items.find((item) => item.step?.tool === 'web_search')?.step
      : stepItem(event);
  const recovered = stepOf(await events.until((event) => stepOf(event) !== undefined));
  expect(checked.mock.calls).toEqual([[firstCheck]]);
  expect(recovered).toMatchObject({
    tool: 'web_search',
    toolCallId,
    status,
  });

  if (status === 'ok') {
    expect(fetchResult).toHaveBeenCalledTimes(1);
    expect(recovered?.output).toContain('Mock search result');
    expect(lockedRefused).not.toHaveBeenCalled();
  } else {
    expect(fetchResult).not.toHaveBeenCalled();
    expect(lockedRefused.mock.calls).toEqual([[id, toolCallId]]);
    const fresh = reopened.service.create();
    const normal = reopened.events(fresh.id);
    await normal.until((event) => event.type === 'snapshot');
    await reopened.send(fresh.id, `search ${query}`);
    const refused = stepItem(await normal.until((event) => stepItem(event) !== undefined));
    expect(refused?.status).toBe('blocked');
    expect(recovered?.output).toBe(refused?.output);
    expect(recovered?.output).toStartWith('Not allowed:');
    events.close();
    normal.close();
    await reopened.close();
    const result = await savedToolResult(dataDir, id);
    expect(result.isError).toBe(true);
    expect(result).toEqual(await savedToolResult(dataDir, fresh.id));
  }
});

test('a Pi report reaches the app logger with its kind only', async () => {
  const reported = Promise.withResolvers<unknown>();
  const log = mock<Log>((msg, extra) => {
    if (msg === 'harness report') reported.resolve(extra);
  });
  const agent = await openAgent(tempDir(), {}, log);
  const { id } = agent.service.create();
  const harness = await agent.pool.get(id);
  const stop = await harness.watch((view) => {
    if (view.items.some(({ text }) => text === 'Test note')) throw new Error('private report text');
  });
  cleanups.push(stop);
  await harness.note('Test note');
  expect(await reported.promise).toEqual({ kind: 'listener_error' });
  expect(JSON.stringify(log.mock.calls)).not.toContain('private report text');
});

test('registered host tools reject copied schemas and preserve writable receiver state', async () => {
  const parameters = z.object({ value: z.string() });
  const definition: HostToolDefinition<z.infer<typeof parameters>> & { calls: number } = {
    name: 'method_tool',
    description: 'A test tool with methods',
    parameters,
    runsIn: 'none',
    content: 'other',
    replaySafe: true,
    calls: 0,
    summary({ value }) {
      expect(this).toBe(definition);
      return `${this.name}: ${value}`;
    },
    run({ value }) {
      expect(this).toBe(definition);
      this.calls += 1;
      return Promise.resolve({ ok: true, text: `${this.name} ran ${value}`, details: {} });
    },
    endAnswer() {
      expect(this).toBe(definition);
      this.calls = 0;
    },
  };
  const tool = defineHostTool(definition);
  expect(Object.isFrozen(tool)).toBe(true);
  const registration = hostToolRegistration(tool);
  expect(Object.isFrozen(registration)).toBe(true);
  expect(registration.parameters).toBe(parameters);
  const args = { value: 'example' };
  const prepared = registration.prepare(args);
  if (!prepared.success) throw new Error('Expected valid host tool arguments');
  expect(prepared.summary()).toBe('method_tool: example');
  const request = { ...searchRequest, args, tool: definition.name };
  const result = await allowEverything.check(request);
  if (result.kind !== 'allow') throw new Error('Expected an allowed test call');
  expect(
    await prepared.run({
      conversationId: request.conversationId,
      toolCallId: request.toolCallId,
      ticket: result.ticket,
      signal: new AbortController().signal,
    }),
  ).toMatchObject({ text: 'method_tool ran example' });
  expect(definition.calls).toBe(1);
  registration.endAnswer?.(request.conversationId);
  expect(definition.calls).toBe(0);
  const copy = { ...tool, parameters: z.object({ value: z.number() }) };
  const error: unknown = await openAgent(tempDir(), { hostTools: [copy] }).catch(
    (error: unknown) => error,
  );
  expect(error).toMatchObject({ message: 'Host tools must be registered with defineHostTool' });
});

test('an injected host tool receives the exact ticket on its first call and on recovery', async () => {
  const parameters = z.object({ value: z.string() });
  const started = Promise.withResolvers<undefined>();
  const run = mock<HostToolDefinition<z.infer<typeof parameters>>['run']>()
    .mockImplementationOnce((_args, ctx) => {
      started.resolve(undefined);
      return interrupted(ctx.signal);
    })
    .mockResolvedValue({ ok: true, text: 'stand-in result', details: {} });
  const standIn = defineHostTool({
    name: 'stand_in',
    description: 'A test tool',
    parameters,
    runsIn: 'none',
    content: 'web-page',
    replaySafe: true,
    summary: () => 'stand-in',
    run,
  });
  const reply = JSON.stringify({
    id: 'chat-1',
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call-1',
              type: 'function',
              function: { name: standIn.name, arguments: '{"value":"example"}' },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
  });
  const done = JSON.stringify({
    id: 'chat-2',
    choices: [{ index: 0, delta: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }],
  });
  const replies = [reply, done];
  const issued: AllowedCall[] = [];
  const overrides: AlexAgentOverrides = {
    secrets: {
      openRouter: new Secret('sk-or-v1-FAKEKEY-for-memory-contract'),
      tinyFish: undefined,
    },
    gate: {
      check: async (request) => {
        const result = await allowEverything.check(request);
        if (result.kind === 'allow') issued.push(result.ticket);
        return result;
      },
    },
    hostTools: [standIn],
    fetch: mock(() =>
      Promise.resolve(
        new Response(`data: ${replies.shift() ?? done}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
      ),
    ) as unknown as typeof fetch,
  };
  const dataDir = tempDir();
  const agent = await openAgent(dataDir, overrides);
  const { id } = agent.service.create();
  await agent.send(id, 'Use the stand-in tool');
  await started.promise;
  expect(issued).toHaveLength(1);
  expect(run.mock.calls[0]?.[1].ticket).toBe(issued[0]);
  await agent.close();

  const reopened = await openAgent(dataDir, overrides);
  await reopened.boot();
  const events = reopened.events(id);
  const stepOf = (event: ConversationEvent) =>
    event.type === 'snapshot'
      ? event.items.find((item) => item.step?.tool === standIn.name)?.step
      : stepItem(event);
  const step = stepOf(await events.until((event) => stepOf(event) !== undefined));
  expect(step).toMatchObject({ tool: standIn.name, status: 'ok', output: 'stand-in result' });
  expect(issued).toHaveLength(2);
  expect(run).toHaveBeenCalledTimes(2);
  expect(issued[1]).not.toBe(issued[0]);
  const [args, ctx] = run.mock.calls[1] ?? [];
  expect(args).toEqual({ value: 'example' });
  expect(ctx).toMatchObject({ conversationId: id, toolCallId: step?.toolCallId });
  expect(ctx?.ticket).toBe(issued[1]);
});
