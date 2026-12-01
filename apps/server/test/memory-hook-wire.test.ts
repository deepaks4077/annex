import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SCRIPTED_MODEL,
  type Message as ProjectedMessage,
  type MessageShare,
  type ModelId,
} from '@alexagent/protocol';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Message, Model } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
} from '@earendil-works/pi-ai/providers/faux';
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  hook,
  ToolTask,
  type Extension,
  type Registry,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { z } from 'zod';
import { allowEverything } from '../src/approvals/gate.ts';
import { summaryOf } from '../src/harness/compaction.ts';
import { shareNote, shareNoteRenderers } from '../src/harness/instructions.ts';
import { createMemoryHook } from '../src/harness/memory-hook.ts';
import type { MemoryPort, RunSnapshot } from '../src/harness/memory-port.ts';
import { memoryExtraReserve } from '../src/harness/memory-reserve.ts';
import {
  createOpenRouterProvider,
  OPENROUTER_MODEL,
  OpenRouterModels,
} from '../src/harness/models.ts';
import { openConversationHarness, type OpenOptions } from '../src/harness/open.ts';
import { conversationFile, HarnessPool } from '../src/harness/pool.ts';
import {
  approvalFollowUp,
  createScriptedModels,
  modelRefOf,
} from '../src/harness/scripted-model.ts';
import { createWebPageFixture } from '../src/harness/web-page-fixture.ts';
import { Secret } from '../src/runtime/secrets.ts';
import { openDatabase } from '../src/runtime/sqlite.ts';
import { ToolRunner } from '../src/tools/runner.ts';
import { defineHostTool, type HostToolResult } from '../src/tools/types.ts';
import { createFakeSandboxManager } from '../src/tools/sandbox/fake.ts';
import { convertEntry } from '../../web/src/candidates/studio/assistant-runtime.ts';
import { filterConversations } from '../../web/src/candidates/studio/conversation-list.ts';
import { startAgent, tempDir } from './helpers.ts';

const PART = (text: string) => ({ type: 'text' as const, text });
const SNAPSHOT = '<annex-memory>Wire snapshot sentinel</annex-memory>';
const CHANGE = '<annex-memory-changes>Wire change sentinel</annex-memory-changes>';
const counts = { added: 1, changed: 0, forgotten: 0 };
const closers: (() => Promise<void>)[] = [];
const MODEL = 'memory-test/normal';

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function standIn(
  blocks: MemoryPort['requestBlocks'] = (_conversation, { requestId }) => ({
    snapshot: SNAPSHOT,
    ...(requestId === undefined ? {} : { changes: CHANGE, line: counts }),
    frozen: { ...(requestId === undefined ? {} : { requestId }), items: [] },
    seen: { m_wire: 1 },
  }),
) {
  const read = mock(blocks);
  const seen = mock<MemoryPort['recordSeen']>(() => undefined);
  return { requestBlocks: read, recordSeen: seen, markWebPage: () => undefined };
}

type Wire = { messages: { role: string; content: string | ReturnType<typeof PART>[] }[] };

function wireModels(midConversation = false, reply = (_body: Wire) => 'Done.') {
  const requests: Wire[] = [];
  const fetch = ((target, init) => {
    const url =
      target instanceof Request ? target.url : target instanceof URL ? target.href : target;
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    if (typeof init?.body !== 'string') throw new Error('Missing JSON body');
    const body = JSON.parse(init.body) as Wire;
    requests.push(body);
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', content: reply(body) } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ];
    return Promise.resolve(
      new Response(
        chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    );
  }) satisfies (target: string | Request | URL, init?: RequestInit) => Promise<Response>;
  const models = createModels();
  const options = { apiKey: () => 'TESTKEY-memory-hook', fetch: fetch as typeof globalThis.fetch };
  new OpenRouterModels(models, options);
  const ref = modelRefOf(OPENROUTER_MODEL);
  const model = models.getModel(ref.provider, ref.modelId) as Model<'openai-completions'>;
  expect(model.compat?.supportsMidConvoSystemMessages).not.toBe(true);
  if (midConversation)
    models.setProvider(
      createOpenRouterProvider(options, [
        { ...model, compat: { ...model.compat, supportsMidConvoSystemMessages: true } },
      ]),
    );
  return { requests, models, fetch: options.fetch };
}

const wireUsers = (wire: Wire | undefined) => wire?.messages.filter(({ role }) => role === 'user');
function textOf(message: Message | undefined) {
  if (!message || message.role === 'assistant') return '';
  return typeof message.content === 'string'
    ? message.content
    : message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

async function open(
  options: Pick<OpenOptions, 'models'> & Omit<Partial<OpenOptions>, 'models'>,
  extension?: Extension,
) {
  const reports: unknown[] = [];
  const storagePath = options.storagePath ?? join(tempDir('annex-memory-hook-'), 'harness.sqlite');
  // Capture Pi's root at the registry seam to assert on the real stored entries and submission status.
  const realOpen = Harness.open.bind(Harness);
  let pi: Harness | undefined;
  const opening = spyOn(Harness, 'open').mockImplementation(async (storage, opts, context) => {
    if (extension) (opts.registry as unknown as Registry).install(extension);
    pi = await realOpen(storage, opts, context);
    return pi;
  });
  try {
    const app = await openConversationHarness({
      conversationId: 'memory-fixture',
      storagePath,
      model: MODEL,
      retryBaseDelayMs: 5,
      onReport: (report) => reports.push(report),
      ...options,
    });
    closers.push(() => app.close());
    if (!pi) throw new Error('Missing Pi harness');
    const root = await pi.root(ctx);
    app.resume();
    async function say(requestId: string, content: string, share?: string) {
      await app.submit({ requestId, content, ...(share ? { shareNote: share } : {}) });
      await root.waitForIdle(ctx);
      return root.commit((tx) => tx.submissionByRequest(root.id, requestId), ctx);
    }
    return { app, root, say, reports, storagePath };
  } finally {
    opening.mockRestore();
  }
}

const SHARES: MessageShare[] = [{ kind: 'file', name: 'fixture.txt' }];

for (const midConversation of [false, true]) {
  test(`sends separate memory parts and keeps instructions and stored turns exact (mid-conversation system messages ${String(midConversation)})`, async () => {
    const { models, requests } = wireModels(midConversation);
    const memory = standIn();
    const { app, root, say, reports, storagePath } = await open({
      models,
      model: OPENROUTER_MODEL,
      memory,
      instructions: 'Original instructions.',
      sharesFor: () => SHARES,
    });
    const note = shareNote(SHARES) ?? '';
    expect(await say('typed', 'Typed message.', note)).toMatchObject({ status: 'done' });
    expect(wireUsers(requests[0])?.[0]?.content).toEqual([
      PART(SNAPSHOT),
      PART(CHANGE),
      PART(note + '\n\n'),
      PART('Typed message.'),
    ]);
    const update = 'Updated instructions.';
    await app.setInstructions(update);
    const approval = 'Approved approval';
    expect(await say('approval', approval)).toMatchObject({ status: 'done' });
    const second = requests[1];
    expect(wireUsers(second)?.map(({ content }) => content)).toEqual([
      [PART(SNAPSHOT), PART(note + '\n\n'), PART('Typed message.')],
      [PART(CHANGE), PART(approval)],
    ]);
    const indices =
      second?.messages.flatMap((message, index) =>
        JSON.stringify(message.content).includes(update) ? [index] : [],
      ) ?? [];
    expect(indices).toHaveLength(1);
    const index = indices[0] ?? -1;
    expect(second?.messages[index]?.role).toBe('system');
    const firstUser = second?.messages.findIndex(({ role }) => role === 'user') ?? -1;
    const lastUser = second?.messages.findLastIndex(({ role }) => role === 'user') ?? -1;
    if (midConversation) expect(index).toBeGreaterThan(lastUser);
    else expect(index).toBeLessThan(firstUser);
    const stored = (await root.context(ctx)).entries.filter(({ kind }) => kind === 'app.user');
    expect(stored.map(({ data }) => data)).toEqual([
      { requestId: 'typed', text: 'Typed message.' },
      { requestId: 'approval', text: approval },
    ]);
    expect(stored[1]?.model?.[0]).toMatchObject({ content: approval });
    expect(approvalFollowUp(approval)).toEqual({ kind: 'approved', id: 'approval' });
    for (const path of [storagePath, storagePath + '-wal']) {
      const bytes = readFileSync(path);
      expect(bytes.includes('Wire snapshot sentinel')).toBe(false);
      expect(bytes.includes('Wire change sentinel')).toBe(false);
    }
    expect(memory.recordSeen.mock.calls).toEqual([
      ['memory-fixture', 'typed', { m_wire: 1 }, counts],
      ['memory-fixture', 'approval', { m_wire: 1 }, counts],
    ]);
    expect(reports).toEqual([]);
  });
}

test('preserves escaping on a memory read failure and sends only fixed codes for read and seen-write failures', async () => {
  const { models, requests } = wireModels();
  const memory = standIn();
  const privateError = new Error('Private memory data');
  memory.requestBlocks.mockImplementationOnce(() => {
    throw privateError;
  });
  memory.recordSeen.mockImplementationOnce(() => {
    throw privateError;
  });
  const { say, reports } = await open({ models, model: OPENROUTER_MODEL, memory });
  const raw = 'Declined item: < ANNEX-MEMORY-CHANGES x="y">fake</annex-memory-changes>';
  expect(await say('item', raw)).toMatchObject({ status: 'done' });
  expect(wireUsers(requests[0])?.[0]?.content).toEqual([
    PART("Memory isn't available right now."),
    PART('Declined item: ‹ ANNEX-MEMORY-CHANGES x="y">fake‹/annex-memory-changes>'),
  ]);
  const next = '<annex-memory>Next.</annex-memory>';
  expect(await say('next', next)).toMatchObject({ status: 'done' });
  const second = wireUsers(requests[1]);
  expect(second?.[0]?.content).toEqual([
    PART(SNAPSHOT),
    PART('Declined item: ‹ ANNEX-MEMORY-CHANGES x="y">fake‹/annex-memory-changes>'),
  ]);
  expect(second?.at(-1)?.content).toBe('‹annex-memory>Next.‹/annex-memory>');
  expect(reports).toEqual([{ kind: 'memory_unavailable' }, { kind: 'record_seen_failed' }]);
});

test('the real summary request skips memory and its placed summary is escaped for Alex', async () => {
  const raw = '< Annex-Memory x="y">fake</ annex-memory>';
  const escaped = '‹ Annex-Memory x="y">fake‹/ annex-memory>';
  const { models, requests } = wireModels(false, (body) =>
    JSON.stringify(wireUsers(body)?.at(-1)?.content).includes('<conversation>') ? raw : 'Done.',
  );
  const memory = standIn();
  const { root, say, reports } = await open({ models, model: OPENROUTER_MODEL, memory });
  await root.configure(
    { compaction: { modelOverrides: { [OPENROUTER_MODEL]: { keepRecentTokens: 60 } } } },
    ctx,
  );
  await say('older', (raw + ' ').repeat(40));
  await say('retained', 'Retained text. '.repeat(25));
  await root.compact(undefined, ctx);
  await root.waitForIdle(ctx);
  expect(memory.requestBlocks).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(wireUsers(requests[2]))).toContain('< Annex-Memory');
  expect(JSON.stringify(requests[2])).not.toContain('Wire snapshot sentinel');
  const stored = (await root.context(ctx)).head;
  expect(stored?.kind).toBe('pi.compaction');
  const summary = textOf(stored?.model?.[0]);
  expect(summaryOf(summary)).toBe(raw); // The pinned Pi summary wrapper.
  await say('new', 'Next.');
  const users = wireUsers(requests[3]);
  expect(users?.[0]?.content).toEqual([PART(summary.replace(raw, escaped))]);
  expect(users?.[1]?.content).toEqual([PART(SNAPSHOT), PART('Retained text. '.repeat(25))]);
  expect(users?.at(-1)?.content).toEqual([PART(CHANGE), PART('Next.')]);
  expect(textOf((await root.context(ctx)).head?.model?.[0])).toBe(summary);
  expect(reports).toEqual([]);
});

function fauxModels(reply: FauxResponseFactory, contextWindow?: number) {
  const models = createModels();
  const faux = fauxProvider({
    provider: 'memory-test',
    models: [
      { id: 'normal', ...(contextWindow === undefined ? {} : { contextWindow, maxTokens: 400 }) },
    ],
  });
  faux.setResponses(Array<FauxResponseFactory>(10).fill(reply));
  models.setProvider(faux.provider);
  return models;
}

for (const ending of ['answer', 'Stop', 'failure'] as const) {
  test(`passes the same frozen object on retry and drops it on idle after ${ending}`, async () => {
    const beforeRetry = Promise.withResolvers<undefined>();
    const firstEntered = Promise.withResolvers<undefined>();
    const retryEntered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const sent: string[] = [];
    const models = fauxModels(async ({ messages }, options) => {
      sent.push(textOf(messages.find(({ role }) => role === 'user')));
      if (sent.length === 1) {
        firstEntered.resolve(undefined);
        await beforeRetry.promise;
        return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429 rate limit' });
      }
      if (sent.length === 2) {
        retryEntered.resolve(undefined);
        const signal = options?.signal;
        if (signal?.aborted) release.resolve(undefined);
        else signal?.addEventListener('abort', () => release.resolve(undefined), { once: true });
        await release.promise;
        if (ending === 'Stop') return fauxAssistantMessage('', { stopReason: 'aborted' });
        if (ending === 'failure')
          return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '400 Bad Request' });
      }
      return fauxAssistantMessage('Done.');
    });
    const first: RunSnapshot = { requestId: 'original', items: [{ id: 'm_running', version: 1 }] };
    let version = 1;
    const memory = standIn((_id, { frozen }) => {
      const snapshot =
        frozen ?? (version === 1 ? first : { ...first, items: [{ id: 'm_running', version }] });
      return {
        snapshot: `<annex-memory>Version ${String(snapshot.items[0]?.version)}</annex-memory>`,
        frozen: snapshot,
        seen: {},
      };
    });
    const { app, root, reports } = await open({ models, memory });
    let active = false;
    const idle = Promise.withResolvers<undefined>();
    app.onRunState((state) => {
      if (state.running) active = true;
      if (active && !state.running && state.queued === 0) idle.resolve(undefined);
    });
    try {
      await app.submit({ requestId: 'original', content: 'Begin.' });
      await firstEntered.promise;
      // The retry stays in this run, even though the page changes before the model retries.
      version = 2;
      beforeRetry.resolve(undefined);
      await retryEntered.promise;
      expect(memory.requestBlocks.mock.calls[1]?.[1].frozen).toBe(first);
      expect(sent[0]).toContain('Version 1');
      expect(sent[1]).toBe(sent[0]);
      if (ending === 'Stop') await app.abort();
      else release.resolve(undefined);
      await idle.promise;
      await root.waitForIdle(ctx);
      const original = await root.commit((tx) => tx.submissionByRequest(root.id, 'original'), ctx);
      expect(original).toMatchObject(
        ending === 'answer'
          ? { status: 'done' }
          : { status: 'unanswered', reason: ending === 'Stop' ? 'aborted' : 'model_error' },
      );
      // Restart generation without placing a new person request, so the latest ID stays the same.
      await root.commit(
        (tx) =>
          tx.appendEntry(root.id, {
            kind: 'pi.user',
            model: [{ role: 'user', content: 'Continue', timestamp: Date.now() }],
          }),
        ctx,
      );
      const resumed = await root.submit({ type: 'continue' }, ctx);
      expect(await resumed.wait(ctx)).toMatchObject({ status: 'done' });
      expect(memory.requestBlocks.mock.calls[2]?.[1]).toEqual({ requestId: 'original' });
      expect(sent[2]).toContain('Version 2');
      expect(reports).toEqual([]);
    } finally {
      beforeRetry.resolve(undefined);
      release.resolve(undefined);
    }
  });
}

test('the scripted model accepts and declines approvals and acknowledges both share formats with memory in front', async () => {
  const ran: unknown[] = [];
  let needsApproval = true;
  const approvalId = 'fixture-approval';
  const extension = defineExtension({
    name: 'scripted-approval-fixture',
    tools: [
      defineTool({
        name: 'bash',
        description: 'Record the command without running it.',
        parameters: {
          type: 'object',
          properties: { command: { type: 'string' } },
          required: ['command'],
        },
        execute: (args) => {
          ran.push(args);
          return Promise.resolve({ output: [PART('Fixture ran')] });
        },
      }),
    ],
    hooks: [
      hook(ToolTask, {
        beforeTool: () =>
          needsApproval ? { block: `Needs approval (request ${approvalId})` } : undefined,
      }),
    ],
  });
  const { root, say, reports } = await open(
    {
      models: createScriptedModels({ normal: 100_000, slow: 100_000 }),
      model: SCRIPTED_MODEL,
      memory: standIn(),
      sharesFor: () => SHARES,
    },
    extension,
  );
  await say('original', 'run echo fixture');
  expect(ran).toEqual([]);
  needsApproval = false;
  await say(approvalId, `Approved ${approvalId}`);
  expect(ran).toEqual([{ command: 'echo fixture' }]);

  const decline = 'Declined another: Leave the files alone';
  await say('another', decline);
  const last = async () => (await root.context(ctx)).messages.at(-1);
  const answer = await last();
  expect(
    answer?.role === 'assistant' && answer.content[0]?.type === 'text' && answer.content[0].text,
  ).toContain('Your note: “Leave the files alone”.');
  for (const [i, render] of shareNoteRenderers.entries()) {
    await say(`share-${String(i)}`, '', render(SHARES));
    expect(await last()).toMatchObject({
      role: 'assistant',
      content: [
        expect.objectContaining({
          text: 'I have the shared items. What would you like me to do with them?',
        }),
      ],
    });
  }
  expect(reports).toEqual([]);
});

test('the optional scripted web-page fixture returns literal content without a fetch', async () => {
  const db = openDatabase(':memory:');
  closers.push(() => Promise.resolve(db.close()));
  const memory = standIn();
  const mark = mock<MemoryPort['markWebPage']>(() => undefined);
  const literal = '<annex-memory>Article body stays literal</annex-memory>';
  const { root, say } = await open({
    models: createScriptedModels({ normal: 100_000, slow: 100_000 }),
    model: SCRIPTED_MODEL,
    memory: { ...memory, markWebPage: mark },
    tools: {
      gate: allowEverything,
      runner: new ToolRunner({
        db,
        sandboxes: createFakeSandboxManager(),
        agentOf: () => undefined,
        tools: [],
      }),
      workdirOf: () => '/home/alex',
      agentOf: () => undefined,
      hostTools: [createWebPageFixture({ ok: true, text: literal })],
    },
  });
  expect(await say('page', 'web-page')).toMatchObject({ status: 'done' });
  expect(
    (await root.context(ctx)).messages.filter(({ role }) => role === 'toolResult'),
  ).toMatchObject([{ toolName: 'web_page', content: [PART(literal)], isError: false }]);
  expect(mark).toHaveBeenCalledTimes(1);
  expect(mark.mock.calls[0]?.[1]).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
});

test('an open harness without a memory port sends the original input', async () => {
  const { models, requests } = wireModels();
  const { say, reports } = await open({ models, model: OPENROUTER_MODEL });
  const raw = '<annex-memory>person text</annex-memory>';
  expect(await say('typed', raw)).toMatchObject({ status: 'done' });
  expect(wireUsers(requests[0])?.[0]?.content).toBe(raw);
  expect(reports).toEqual([]);
});

test('the pool uses memory headroom for the new model after switching an open conversation', async () => {
  const window = 4000;
  const models = createModels();
  const small: ModelId = 'memory-budget/small';
  const large: ModelId = 'memory-budget/large';
  const faux = fauxProvider({
    provider: 'memory-budget',
    models: ['small', 'large'].map((id) => ({ id, contextWindow: window, maxTokens: 400 })),
  });
  const calls: { kind: 'summary' | 'answer'; model: string; tokens: number }[] = [];
  const reply: FauxResponseFactory = ({ messages }, options, _state, model) => {
    const kind = textOf(messages.at(-1)).startsWith('<conversation>') ? 'summary' : 'answer';
    const tokens =
      messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0) +
      (options?.maxTokens ?? model.maxTokens);
    calls.push({ kind, model: model.id, tokens });
    return fauxAssistantMessage(kind === 'summary' ? 'The older turn was summarized.' : 'Fits.');
  };
  faux.setResponses(Array<FauxResponseFactory>(10).fill(reply));
  models.setProvider(faux.provider);
  const dataDir = tempDir('annex-memory-reserve-');
  const id = 'reserve';
  const storagePath = conversationFile(dataDir, id);
  const seeded = await Harness.open(
    await openNodeSqliteStorage(storagePath),
    { models, registry: createRegistry() },
    ctx,
  );
  try {
    const root = await seeded.root(ctx, { agent: { model: modelRefOf(small) } });
    const texts = ['Older '.padEnd(10_395, 'x'), 'Recent '.padEnd(1680, 'y')];
    await root.commit(async (tx) => {
      for (const [i, text] of texts.entries())
        await tx.appendEntry(root.id, {
          kind: 'app.user',
          data: { requestId: `seed-${String(i)}`, text },
          model: [{ role: 'user', content: text, timestamp: i + 1 }],
        });
    }, ctx);
  } finally {
    await seeded.close(ctx);
  }
  const memory = standIn((_conversation, { requestId }) => ({
    snapshot: '<annex-memory>' + 'a'.repeat(500) + '</annex-memory>',
    changes: '<annex-memory-changes>' + 'b'.repeat(125) + '</annex-memory-changes>',
    frozen: { ...(requestId ? { requestId } : {}), items: [] },
    seen: {},
  }));
  const extra = ({ id }: { id: string }) => memoryExtraReserve(id === 'large' ? 160 : 40, window);
  expect(extra({ id: 'small' })).toBe(50);
  expect(extra({ id: 'large' })).toBe(200);
  expect(memoryExtraReserve(500, 4000, 2000)).toBe(100);
  const idle = Promise.withResolvers<undefined>();
  let active = false;
  const pool = new HarnessPool({
    dataDir,
    models,
    memory,
    modelOf: () => small,
    idleCloseMs: 10_000,
    compactionExtraReserve: extra,
    onRunState: (_id, state) => {
      if (state.running) active = true;
      if (active && !state.running && state.queued === 0) idle.resolve(undefined);
    },
  });
  closers.push(() => pool.drain());
  const app = await pool.get(id);
  await app.setModel(large);
  await app.submit({ requestId: 'near-limit', content: 'Near the limit.' });
  await idle.promise;
  expect(calls.map(({ kind, model }) => [kind, model])).toEqual([
    ['summary', 'large'],
    ['answer', 'large'],
  ]);
  expect(calls[1]?.tokens).toBeLessThan(window);
  expect(memory.requestBlocks).toHaveBeenCalledTimes(1);
  expect(memory.recordSeen).toHaveBeenCalledWith(id, 'near-limit', {}, undefined);
});

async function waitFor(predicate: () => boolean, description: string) {
  const deadline = performance.now() + 5000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await Bun.sleep(5);
  }
}

test('a retry repeats the change note and records the queued approval only once Pi places it', async () => {
  const first = Promise.withResolvers<undefined>();
  const allowRetry = Promise.withResolvers<undefined>();
  const users: Message[][] = [];
  const models = fauxModels(async ({ messages }) => {
    users.push(messages.filter(({ role }) => role === 'user'));
    if (users.length === 1) {
      await first.promise;
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429 rate limit' });
    }
    if (users.length === 2) await allowRetry.promise;
    return fauxAssistantMessage('Done.');
  });
  const memory = standIn();
  const { app, root } = await open({ models, memory });
  const seenIds = () => memory.recordSeen.mock.calls.map(([, requestId]) => requestId);
  try {
    await app.submit({ requestId: 'original', content: 'Original question' });
    await waitFor(() => users.length === 1, 'first model attempt');
    await app.submit({ requestId: 'queued', content: 'Approved queued' });
    first.resolve(undefined);
    await waitFor(() => users.length === 2, 'model retry');
    const queued = await root.commit((tx) => tx.submissionByRequest(root.id, 'queued'), ctx);
    expect(queued?.status).toBe('queued');
    expect(seenIds()).toEqual(['original', 'original']);
    expect(users[0]?.[0]).toMatchObject({
      content: [PART(SNAPSHOT), PART(CHANGE), PART('Original question')],
    });
    expect(users[1]).toEqual(users[0]);
  } finally {
    first.resolve(undefined);
    allowRetry.resolve(undefined);
  }
  await root.waitForIdle(ctx);
  expect(seenIds()).toEqual(['original', 'original', 'queued']);
  expect(users[2]?.at(-1)).toMatchObject({ content: [PART(CHANGE), PART('Approved queued')] });
});

test('stopping a queued turn before it reaches the model leaves no seen write for it', async () => {
  const didEnter = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const reply = mock<FauxResponseFactory>(async (_context, options) => {
    const signal = options?.signal;
    if (signal?.aborted) release.resolve(undefined);
    else signal?.addEventListener('abort', () => release.resolve(undefined), { once: true });
    didEnter.resolve(undefined);
    await release.promise;
    return fauxAssistantMessage('', { stopReason: 'aborted' });
  });
  const memory = standIn();
  const { app, root } = await open({ models: fauxModels(reply), memory });
  try {
    await app.submit({ requestId: 'active', content: 'Active turn' });
    await didEnter.promise;
    await app.submit({ requestId: 'withdrawn', content: 'Never sent to the model' });
    expect(
      await root.commit((tx) => tx.submissionByRequest(root.id, 'withdrawn'), ctx),
    ).toMatchObject({ status: 'queued' });
    await app.abort();
    await root.waitForIdle(ctx);
    expect(
      await root.commit((tx) => tx.submissionByRequest(root.id, 'withdrawn'), ctx),
    ).toMatchObject({ status: 'unanswered', reason: 'aborted' });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(memory.recordSeen.mock.calls.map(([, requestId]) => requestId)).toEqual(['active']);
  } finally {
    release.resolve(undefined);
  }
});

test('reopening after a model call is interrupted repeats the mapped request ID and change note', async () => {
  const dir = tempDir('annex-memory-recovery-');
  const storagePath = join(dir, 'pi.sqlite');
  const marker = join(dir, 'in-flight.json');
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'memory-hook-crash-child.ts'), storagePath, marker],
    { stdout: 'ignore', stderr: 'inherit', env: { PATH: process.env.PATH } },
  );
  try {
    await waitFor(() => existsSync(marker) || child.exitCode !== null, 'child model call');
    expect(child.exitCode).toBeNull();
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
  }
  const interrupted = JSON.parse(readFileSync(marker, 'utf8')) as { user: Message; seen: string[] };
  const change = '<annex-memory-changes>Recovery note</annex-memory-changes>';
  const requestId = 'crash-approval';
  expect(interrupted.seen).toEqual([requestId]);
  expect(interrupted.user).toMatchObject({
    content: [PART(change), PART('Approved crash-approval')],
  });
  const attempts: Message[] = [];
  const models = fauxModels(({ messages }) => {
    const latest = messages.findLast(({ role }) => role === 'user');
    if (latest) attempts.push(latest);
    return fauxAssistantMessage('Recovered.');
  });
  const memory = standIn((_id, { requestId }) => ({
    ...(requestId === undefined ? {} : { changes: change }),
    frozen: { ...(requestId === undefined ? {} : { requestId }), items: [] },
    seen: {},
  }));
  const { root, reports } = await open({ models, storagePath, memory });
  await root.waitForIdle(ctx);
  expect(await root.commit((tx) => tx.submissionByRequest(root.id, requestId), ctx)).toMatchObject({
    status: 'done',
  });
  expect(attempts).toEqual([interrupted.user]);
  expect(memory.requestBlocks.mock.calls).toEqual([['memory-fixture', { requestId }]]);
  expect(memory.recordSeen.mock.calls).toEqual([['memory-fixture', requestId, {}, undefined]]);
  expect(reports).toEqual([]);
});

test('title, copyable projected text and search use the original words while the wire carries memory', async () => {
  const { requests, fetch } = wireModels();
  const agent = await startAgent(
    tempDir('annex-memory-projection-'),
    {},
    {
      secrets: { openRouter: new Secret('TESTKEY-memory-projection'), tinyFish: undefined },
      fetch,
    },
  );
  closers.push(() => agent.dispose());
  const conversation = await agent.create({ model: OPENROUTER_MODEL });
  const memory = standIn();
  const extension = createMemoryHook({ conversationId: conversation.id, memory }).extension;
  // Wave 1 leaves app.ts wiring for a follow-up. Install the shipped extension at the registry seam.
  const realOpen = Harness.open.bind(Harness);
  const opening = spyOn(Harness, 'open').mockImplementation((storage, options, context) => {
    (options.registry as unknown as Registry).install(extension);
    return realOpen(storage, options, context);
  });
  const harness = await agent.pool.get(conversation.id).finally(() => opening.mockRestore());
  const raw = 'Copper notebook by the window';
  const requestId = crypto.randomUUID();
  const projected = Promise.withResolvers<ProjectedMessage>();
  const stop = await harness.watch((view) => {
    const item = view.items.find((item) => item.requestId === requestId);
    if (item && !view.live.running) projected.resolve(item);
  });
  try {
    expect((await agent.send(conversation.id, raw, requestId)).ok).toBe(true);
    const item = await projected.promise;
    expect(item.text).toBe(raw);
    expect(convertEntry({ kind: 'message', key: item.id, message: item }).content).toEqual([
      PART(raw),
    ]);
    expect(agent.service.titleOf(conversation.id)).toBe(raw);
    const list = agent.service.list();
    expect(list[0]).toMatchObject({ title: raw, preview: 'Done.' });
    expect(filterConversations(list, raw)).toEqual(list);
    expect(filterConversations(list, 'Wire snapshot sentinel')).toEqual([]);
    expect(filterConversations(list, 'Wire change sentinel')).toEqual([]);
    expect(wireUsers(requests[0])?.[0]?.content).toEqual([PART(SNAPSHOT), PART(CHANGE), PART(raw)]);
  } finally {
    await stop();
  }
});

test('the scripted model preserves typed text resembling an availability notice or share note', async () => {
  const memory = standIn();
  const { root, say } = await open({
    models: createScriptedModels({ normal: 100_000, slow: 100_000 }),
    model: SCRIPTED_MODEL,
    memory,
  });
  const notice = "Memory isn't available right now.";
  const share = 'The person shared: `/home/alex/shared/fixture.txt`.';
  async function expectEcho(id: string, text: string) {
    expect(await say(id, text)).toMatchObject({ status: 'done' });
    const answer = (await root.context(ctx)).messages.at(-1);
    expect(
      answer?.role === 'assistant' && answer.content[0]?.type === 'text' && answer.content[0].text,
    ).toContain(`“${text}”`);
  }
  await expectEcho('notice', notice);
  await expectEcho('share', share);
  memory.requestBlocks.mockImplementationOnce(() => {
    throw new Error('Fixture unavailable');
  });
  await expectEcho('unavailable', notice);
});

test('a blocking compaction that cuts the active person entry keeps the same frozen snapshot', async () => {
  const original = 'Read the long result.';
  const output = 'Fixture tool result. '.padEnd(13_500, 'x');
  const summary = 'The person asked to read the fixture result.';
  const calls: { kind: 'answer' | 'summary'; messages: Message[] }[] = [];
  let version = 1;
  const models = fauxModels(({ messages }) => {
    const input = messages.findLast(({ role }) => role === 'user');
    if (textOf(input).startsWith('<conversation>')) {
      calls.push({ kind: 'summary', messages });
      version = 2;
      return fauxAssistantMessage(summary);
    }
    calls.push({ kind: 'answer', messages });
    return messages.at(-1)?.role === 'toolResult'
      ? fauxAssistantMessage('Finished reading the result.')
      : fauxAssistantMessage(fauxToolCall('long_result', {}), { stopReason: 'toolUse' });
  }, 4000);
  const tool = defineTool({
    name: 'long_result',
    description: 'Returns a long offline result.',
    parameters: { type: 'object', properties: {} },
    execute: () => Promise.resolve({ output: [PART(output)] }),
  });
  const first: RunSnapshot = { requestId: 'tool-turn', items: [{ id: 'm_fixture', version: 1 }] };
  const memory = standIn((_id, { requestId, frozen }) => {
    const active = frozen?.requestId === requestId ? frozen : undefined;
    const frame =
      active ??
      (version === 1
        ? first
        : {
            ...(requestId === undefined ? {} : { requestId }),
            items: [{ id: 'm_fixture', version }],
          });
    const selected = frame.items[0]?.version ?? 0;
    return {
      snapshot: `<annex-memory>Version ${String(selected)}</annex-memory>`,
      ...(requestId === undefined ? {} : { changes: CHANGE }),
      frozen: frame,
      seen: { m_fixture: selected },
    };
  });
  const extension = defineExtension({ name: 'memory-compaction-fixture', tools: [tool] });
  const { root, say, reports } = await open({ models, memory }, extension);
  expect(await say('tool-turn', original)).toMatchObject({ status: 'done' });
  expect(calls.map(({ kind }) => kind)).toEqual(['answer', 'summary', 'answer']);
  expect(calls[0]?.messages.find(({ role }) => role === 'user')).toMatchObject({
    content: [PART('<annex-memory>Version 1</annex-memory>'), PART(CHANGE), PART(original)],
  });
  expect(textOf(calls[1]?.messages.at(-1))).toContain(original);
  expect(textOf(calls[1]?.messages.at(-1))).not.toContain('<annex-memory>');
  expect(version).toBe(2);

  const view = await root.context(ctx);
  expect(view.head?.kind).toBe('pi.compaction');
  const placed = textOf(view.head?.model?.[0]);
  expect(summaryOf(placed)).toBe(summary);
  expect(calls[2]?.messages.filter(({ role }) => role === 'user')).toMatchObject([
    { content: [PART('<annex-memory>Version 1</annex-memory>'), PART(placed)] },
  ]);
  expect(calls[2]?.messages.at(-1)).toMatchObject({ role: 'toolResult', content: [PART(output)] });
  expect(memory.requestBlocks).toHaveBeenCalledTimes(2);
  expect(memory.requestBlocks.mock.calls[1]?.[1].requestId).toBe('tool-turn');
  expect(memory.requestBlocks.mock.calls[1]?.[1].frozen).toBe(first);
  expect(memory.recordSeen.mock.calls).toEqual([
    ['memory-fixture', 'tool-turn', { m_fixture: 1 }, undefined],
  ]);
  expect(reports).toEqual([{ kind: 'no_person' }]);
});

const CARD_WAITING = 'Your reply has ended; the card is waiting for the person.';

async function openPauseHarness(
  reply: FauxResponseFactory,
  showCard = () => Promise.resolve(),
  memory = standIn(),
) {
  const db = openDatabase(':memory:');
  closers.push(() => Promise.resolve(db.close()));
  const other = mock(() => Promise.resolve({ ok: true, text: 'Other step ran.', details: {} }));
  const host = (name: string, run: () => Promise<HostToolResult>) =>
    defineHostTool({
      name,
      description: name,
      parameters: z.object({}),
      runsIn: 'none',
      replaySafe: true,
      content: 'other',
      summary: () => name,
      run,
    });
  const harness = await open({
    models: fauxModels(reply),
    memory,
    tools: {
      gate: allowEverything,
      runner: new ToolRunner({
        db,
        sandboxes: createFakeSandboxManager(),
        agentOf: () => undefined,
        tools: [],
      }),
      hostTools: [
        host('card_fixture', async () => {
          await showCard();
          return { ok: true, text: 'Card shown.', details: {}, endsReply: true };
        }),
        host('other_fixture', other),
      ],
    },
  });
  return { ...harness, other };
}

test('a terminating host result ends the run as done and the idle watch clears frozen memory', async () => {
  let version = 1;
  let calls = 0;
  const memory = standIn((_id, { frozen, requestId }) => {
    const current = frozen ?? { items: [{ id: 'm_fixture', version }] };
    return {
      snapshot: '<annex-memory>Version ' + String(current.items[0]?.version) + '</annex-memory>',
      frozen: { ...current, ...(requestId === undefined ? {} : { requestId }) },
      seen: {},
    };
  });
  const { app, root, say } = await openPauseHarness(
    () => {
      calls++;
      return calls === 1
        ? fauxAssistantMessage(fauxToolCall('card_fixture', {}), { stopReason: 'toolUse' })
        : fauxAssistantMessage('A separate run.');
    },
    undefined,
    memory,
  );
  const idle = Promise.withResolvers<undefined>();
  let active = false;
  app.onRunState((state) => {
    active ||= state.running;
    if (active && !state.running && state.queued === 0) idle.resolve(undefined);
  });
  expect(await say('card', 'Suggest a memory.')).toMatchObject({ status: 'done' });
  await idle.promise;
  expect(calls).toBe(1);
  expect(app.runState()).toMatchObject({ running: false, queued: 0 });
  version = 2;
  // Continue with the same latest app.user entry so only the idle watch can clear its snapshot.
  const resumed = await root.submit({ type: 'continue' }, ctx);
  expect(await resumed.wait(ctx)).toMatchObject({ status: 'done' });
  expect(memory.requestBlocks.mock.calls[1]?.[1]).toEqual({ requestId: 'card' });
});

test('a typed message queued during a terminating host step starts a fresh run', async () => {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const requests: string[] = [];
  const { app, root, other } = await openPauseHarness(
    ({ messages }) => {
      requests.push(textOf(messages.filter(({ role }) => role === 'user').at(-1)));
      if (requests.length === 1)
        return fauxAssistantMessage(fauxToolCall('card_fixture', {}), { stopReason: 'toolUse' });
      if (requests.length === 2)
        return fauxAssistantMessage(fauxToolCall('other_fixture', {}), { stopReason: 'toolUse' });
      return fauxAssistantMessage('Answered the new message.');
    },
    () => {
      entered.resolve(undefined);
      return release.promise;
    },
  );
  try {
    await app.submit({ requestId: 'card', content: 'Suggest a memory.' });
    await entered.promise;
    await app.submit({ requestId: 'typed', content: 'Answer a new question.' });
    release.resolve(undefined);
    await root.waitForIdle(ctx);
    const status = (id: string) => root.commit((tx) => tx.submissionByRequest(root.id, id), ctx);
    expect(await status('card')).toMatchObject({ status: 'done' });
    expect(await status('typed')).toMatchObject({ status: 'done' });
    expect(requests).toHaveLength(3);
    expect(requests[1]).toContain('Answer a new question.');
    expect(other).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve(undefined);
  }
});

for (const next of ['step', 'words'] as const) {
  test(
    'a mixed card round allows one more request with ' + next + ' and ends as done',
    async () => {
      let calls = 0;
      const { root, say, other } = await openPauseHarness(() => {
        calls++;
        if (calls === 1)
          return fauxAssistantMessage(
            [
              fauxToolCall('card_fixture', {}, { id: 'call_card' }),
              fauxToolCall('other_fixture', {}, { id: 'call_other' }),
            ],
            { stopReason: 'toolUse' },
          );
        if (calls === 2 && next === 'step')
          return fauxAssistantMessage(
            [
              fauxToolCall('other_fixture', {}, { id: 'call_later' }),
              fauxToolCall('unoffered_fixture', {}, { id: 'call_unknown' }),
            ],
            { stopReason: 'toolUse' },
          );
        return fauxAssistantMessage('A words-only answer.');
      });
      expect(await say('mixed', 'Suggest a memory alongside another step.')).toMatchObject({
        status: 'done',
      });
      expect(calls).toBe(2);
      expect(other).toHaveBeenCalledTimes(1);
      const messages = (await root.context(ctx)).messages;
      if (next === 'step') {
        expect(messages.filter((m) => m.role === 'toolResult').slice(-2)).toMatchObject([
          { toolCallId: 'call_later', content: [PART(CARD_WAITING)], isError: true },
          { toolCallId: 'call_unknown', content: [PART(CARD_WAITING)], isError: true },
        ]);
      } else {
        expect(messages.at(-1)).toMatchObject({
          role: 'assistant',
          content: [PART('A words-only answer.')],
        });
      }
    },
  );
}
