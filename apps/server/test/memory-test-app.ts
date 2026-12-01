import { expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ConversationSummary,
  MemoryItem,
  SCRIPTED_MODEL,
  type AppSettings,
  type ConversationEvent,
  type ListEvent,
  type ModelId,
} from '@alexagent/protocol';
import type { Context } from '@earendil-works/pi-ai';
import { allowEverything, type PermissionRequest } from '../src/approvals/gate.ts';
import { createAlexAgent, type AlexAgentOverrides } from '../src/app.ts';
import { loadConfig, type Config } from '../src/config.ts';
import * as scripted from '../src/harness/scripted-model.ts';
import { Secret } from '../src/runtime/secrets.ts';
import { madeTempDirs, openEvents, stagingDirFor, tempDir } from './helpers.ts';

// Enable each group when its product dependency lands. Keeping the callbacks as todos on the
// baseline lets Bun typecheck all the fixtures without actually running unfinished paths.
const memoryBuilt = { routes: true, hook: true };
export const memoryHttp = memoryBuilt.routes ? test : test.todo;
export const memoryHook = memoryBuilt.hook ? test : test.todo;
export const memoryRun = memoryBuilt.hook && memoryBuilt.routes ? test : test.todo;

// Wave 2: switch on only the suites whose lanes have landed.
const memoryWritesBuilt = { tool: true, service: true, routes: true };
export const memoryTool = memoryWritesBuilt.tool ? test : test.todo;
export const memoryWrite = memoryWritesBuilt.tool && memoryWritesBuilt.service ? test : test.todo;
export const memoryCards =
  memoryWritesBuilt.tool && memoryWritesBuilt.service && memoryWritesBuilt.routes
    ? test
    : test.todo;

const HOST = '127.0.0.1:45392';
const ORIGIN = 'http://' + HOST;
const LAUNCH = 'mem2-launch-FAKE-0123456789abcdef';
const KEY = 'sk-or-v1-FAKEKEY-0000111122223333444455556666';

type Snapshot = Extract<ConversationEvent, { type: 'snapshot' }>;
type Events = Omit<ReturnType<typeof openEvents<ConversationEvent>>, 'close'> & { close(): void };
type StartOptions = {
  config?: Partial<Config>;
  overrides?: AlexAgentOverrides;
  midConversation?: boolean;
  useOpenRouter?: boolean;
  useTinyFish?: boolean;
  allowFixtureTools?: string[];
  deferBoot?: boolean;
};

const closers: (() => Promise<void>)[] = [];
export async function closeMemoryApps() {
  for (const close of closers.splice(0).reverse()) await close();
}

export async function startMemoryApp(options: StartOptions = {}) {
  const dir = options.config?.dataDir ?? tempDir('mem2-');
  const runtimeDir = options.config?.runtimeDir ?? mkdtempSync('/tmp/m2');
  madeTempDirs.add(runtimeDir);
  const logs: string[] = [];
  const scriptedRequests: Context['messages'][] = [];
  const streams = new Set<{ close(): void }>();
  const createModels = scripted.createScriptedModels;
  const modelSpy = spyOn(scripted, 'createScriptedModels').mockImplementation((speed) => {
    const models = createModels(speed);
    const provider = models.getProvider('scripted');
    if (!provider) throw new Error('Missing scripted model');
    models.setProvider({
      ...provider,
      streamSimple(model, context, streamOptions) {
        scriptedRequests.push(structuredClone(context.messages));
        return provider.streamSimple(model, context, streamOptions);
      },
    });
    if (options.midConversation) {
      // Change just the test model's compat flag. Its normal provider still serializes the body.
      const getModel = models.getModel.bind(models);
      models.getModel = (providerId, id) => {
        const model = getModel(providerId, id);
        if (providerId !== 'openrouter' || !model || model.api !== 'openai-completions')
          return model;
        return { ...model, compat: { ...model.compat, supportsMidConvoSystemMessages: true } };
      };
    }
    return models;
  });

  const config: Config = {
    ...loadConfig({ NODE_ENV: 'test', ALEXAGENT_SECRETS: 'env' }),
    port: 45392,
    launchSecret: LAUNCH,
    dataDir: dir,
    stagingDir: stagingDirFor(dir),
    runtimeDir,
    sandbox: 'fake',
    speed: { normal: 5_000, slow: 20 },
    retryBaseDelayMs: 10,
    ...options.config,
  };
  const fixtureTools = options.allowFixtureTools ?? [];
  const create = (): ReturnType<typeof createAlexAgent> =>
    createAlexAgent(config, (msg, fields) => logs.push(JSON.stringify({ msg, ...fields })), {
      auth: true,
      now: () => new Date(2026, 10, 30),
      fetch: Object.assign(() => Promise.reject(new Error('Unexpected network request')), {
        preconnect: () => undefined,
      }),
      ...(options.useOpenRouter || options.useTinyFish
        ? {
            secrets: {
              openRouter: options.useOpenRouter ? new Secret(KEY) : undefined,
              tinyFish: options.useTinyFish ? new Secret('tf-FAKEKEY-memory-fixture') : undefined,
              sources: { openRouter: 'test', tinyFish: 'test' },
            },
          }
        : {}),
      ...options.overrides,
      ...(fixtureTools.length
        ? {
            gate: {
              check: (call: PermissionRequest) =>
                fixtureTools.includes(call.tool)
                  ? allowEverything.check(call)
                  : app.approvals.check(call),
            },
          }
        : {}),
    });
  const app: Awaited<ReturnType<typeof createAlexAgent>> = await create().finally(() =>
    modelSpy.mockRestore(),
  );

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const events of streams) events.close();
    await app.close({ drainMs: 0 });
  };
  closers.push(close);
  if (!options.deferBoot) await app.boot();

  const signIn = await app.app.request(ORIGIN + '/?launch=' + LAUNCH, { headers: { host: HOST } });
  expect(signIn.status).toBe(302);
  const cookie = signIn.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('Missing sign-in cookie');
  const request = (
    method: string,
    path: string,
    body?: unknown,
    access: { signedIn?: boolean; origin?: string | null } = {},
  ) =>
    app.app.request(ORIGIN + path, {
      method,
      headers: {
        host: HOST,
        ...(access.origin === null ? {} : { origin: access.origin ?? ORIGIN }),
        ...(access.signedIn === false ? {} : { cookie }),
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const memoryPath = (item: MemoryItem) => '/api/memory/' + encodeURIComponent(item.id);
  const view = async () => {
    const response = await request('GET', '/api/memory');
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      items: unknown[];
      enabled: boolean;
      askFirst: boolean;
      revision: number;
    };
    return { ...payload, items: MemoryItem.array().parse(payload.items) };
  };
  const findMemory = async (text: string) => {
    const item = (await view()).items.find((memory) => memory.text === text);
    if (!item) throw new Error('Saved memory missing from the Memory page response');
    return item;
  };
  return {
    dir,
    logs,
    scriptedRequests,
    close,
    boot: () => app.boot(),
    request,
    view,
    async settings(body: unknown) {
      const response = await request('PUT', '/api/settings', body);
      expect(response.status).toBe(200);
      return (await response.json()) as AppSettings;
    },
    async add(text: string, topics = ['personal']) {
      expect((await request('POST', '/api/memory', { text, topics })).ok).toBe(true);
      return findMemory(text);
    },
    async edit(item: MemoryItem, text: string, topics = item.topics) {
      expect(
        (await request('PATCH', memoryPath(item), { text, topics, expectedVersion: item.version }))
          .ok,
      ).toBe(true);
      return findMemory(text);
    },
    async forget(item: MemoryItem) {
      expect(
        (await request('DELETE', memoryPath(item) + '?expectedVersion=' + String(item.version))).ok,
      ).toBe(true);
    },
    async create(model: ModelId = SCRIPTED_MODEL) {
      const response = await request('POST', '/api/conversations', { model });
      expect(response.status).toBe(201);
      return ConversationSummary.parse(await response.json()).id;
    },
    async send(id: string, content: string, requestId: string = crypto.randomUUID()) {
      expect(
        (await request('POST', '/api/conversations/' + id + '/messages', { requestId, content }))
          .status,
      ).toBe(202);
      return requestId;
    },
    async connect(id: string) {
      const response = await request('GET', '/api/conversations/' + id + '/events');
      expect(response.status).toBe(200);
      const stream = openEvents(response);
      streams.add(stream);
      const first = await stream.until((event) => event.type === 'snapshot', 4_000);
      return {
        ...stream,
        snapshot: first as Snapshot,
        close() {
          stream.close();
          streams.delete(stream);
        },
      };
    },
    async connectList() {
      const response = await request('GET', '/api/events');
      expect(response.status).toBe(200);
      const stream = openEvents<ListEvent>(response);
      streams.add(stream);
      const snapshot = await stream.until((event) => event.type === 'snapshot', 4_000);
      if (snapshot.type !== 'snapshot') throw new Error('Expected list snapshot');
      return { ...stream, snapshot };
    },
    piPath(id: string) {
      return join(dir, 'conversations', id + '.sqlite');
    },
  };
}

export async function answerAfter(events: Events, requestId: string, after: number) {
  const isPerson = (event: ConversationEvent) =>
    event.type === 'item' && event.item.role === 'user' && event.item.requestId === requestId;
  const person = await events.until(isPerson, 4_000);
  const assistant = await events.until(
    (event) =>
      events.events.indexOf(event) > Math.max(after - 1, events.events.indexOf(person)) &&
      event.type === 'item' &&
      event.item.role === 'assistant',
    4_000,
  );
  await events.until(
    (event) =>
      events.events.indexOf(event) > events.events.indexOf(assistant) &&
      event.type === 'live' &&
      !event.live.running &&
      event.queued.length === 0,
    4_000,
  );
  if (assistant.type !== 'item') throw new Error('Expected assistant item');
  return assistant.item;
}

export async function say(
  app: Awaited<ReturnType<typeof startMemoryApp>>,
  id: string,
  events: Events,
  text: string,
) {
  const after = events.events.length;
  const requestId = await app.send(id, text);
  const assistant = await answerAfter(events, requestId, after);
  return { requestId, assistant };
}

/** Card turns can finish without an assistant text entry. Wait for Pi to return to idle. */
export async function sendAndIdle(
  app: Awaited<ReturnType<typeof startMemoryApp>>,
  id: string,
  events: Events,
  text: string,
) {
  const requestId = await app.send(id, text);
  await idleAfter(events, requestId);
  return requestId;
}

export async function idleAfter(events: Events, requestId: string) {
  const person = await events.until(
    (event) => event.type === 'item' && event.item.requestId === requestId,
    4_000,
  );
  return events.until(
    (event) =>
      events.events.indexOf(event) > events.events.indexOf(person) &&
      event.type === 'live' &&
      !event.live.running &&
      event.queued.length === 0,
    4_000,
  );
}

export async function waitFor(predicate: () => boolean, description: string) {
  const deadline = performance.now() + 3_000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting for ' + description);
    await Bun.sleep(5);
  }
}

// These are read-only observations of the pinned Pi SQLite file.
export function piEntries(path: string) {
  using db = new Database(path, { readonly: true });
  return db.query<{ record: string }, []>('SELECT record FROM entries ORDER BY id').all();
}

export function piBytes(path: string) {
  const wal = path + '-wal';
  return Buffer.concat([readFileSync(path), existsSync(wal) ? readFileSync(wal) : Buffer.alloc(0)]);
}
