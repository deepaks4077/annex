/**
 * Summarizing long conversations (HA6): Pi Durable's own compaction, with
 * Annex's settings, on pi-ai's faux provider and a model with a tiny context window (D20: no live
 * model, no spending). The numbers in the test list are "Tests".
 */
import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { ConversationEvent, Message } from '@alexagent/protocol';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import {
  compactionOverride,
  compactionRoomCapOf,
  compactionSettings,
  COMPACTION_ROOM_CAP,
  liveCompactionSettings,
  SUMMARIZED_NOTE,
  SUMMARY_FAILED,
  summaryFailureOf,
  TOO_LONG,
} from '../src/harness/compaction.ts';
import { loadConfig } from '../src/config.ts';
import { openConversationHarness, type CompactionEvent } from '../src/harness/open.ts';
import { HarnessPool, type RunEvent } from '../src/harness/pool.ts';
import type { ProjectedView } from '../src/harness/projection.ts';
import { scriptedSummary, withCost } from '../src/harness/scripted-model.ts';
import { startAgent, tempDir } from './helpers.ts';

const PROVIDER = 'tiny';
const MODEL_ID = 'tiny-4k';
const MODEL = `${PROVIDER}/${MODEL_ID}` as const;
const WINDOW = 4000;
/** Dollars per million tokens, so every reply (and every summary) costs something. */
const COST = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

const SUMMARY = '## Goal\n- Keep the code word marigold.\n\n## Critical Context\n- `notes.txt`';
const OVERFLOW_TEXT =
  "This endpoint's maximum context length is 4000 tokens. However, you requested about 9000 tokens";

type Kind = 'summary' | 'answer';
type Reply = AssistantMessage | Promise<AssistantMessage>;
type Script = { summary: (c: Context) => Reply; answer: (c: Context) => Reply };

function textOf(m: Context['messages'][number] | undefined): string {
  if (!m || m.role === 'assistant') return '';
  return typeof m.content === 'string'
    ? m.content
    : m.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
}
const isSummaryRequest = (c: Context) => textOf(c.messages.at(-1)).startsWith('<conversation>');

/** A tiny-window model whose replies come from `script`; every request it gets is recorded. */
function tinyModels(script: Script, contextWindow = WINDOW) {
  const models = createModels();
  const calls: { kind: Kind; context: Context; reply?: AssistantMessage }[] = [];
  const faux = fauxProvider({
    provider: PROVIDER,
    models: [{ id: MODEL_ID, contextWindow, maxTokens: 1000, cost: COST }],
  });
  const step = async (context: Context): Promise<AssistantMessage> => {
    if (faux.getPendingResponseCount() < 50)
      faux.appendResponses(Array<typeof step>(100).fill(step));
    const kind: Kind = isSummaryRequest(context) ? 'summary' : 'answer';
    const call: (typeof calls)[number] = { kind, context: structuredClone(context) };
    calls.push(call);
    return script[kind](context);
  };
  faux.setResponses(Array<typeof step>(100).fill(step));
  models.setProvider(withCost(faux.provider));
  return { models, calls };
}

/** Held replies, all let go before a test's harness closes (a held reply would stall the close). */
const gates = new Set<() => void>();
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  gates.add(resolve);
  return { promise, resolve };
}

const filler = (n: number, word = 'lorem') =>
  Array.from({ length: Math.ceil(n / (word.length + 1)) }, () => word)
    .join(' ')
    .slice(0, n);

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const release of gates) release();
  gates.clear();
  for (const close of closers.reverse()) await close().catch(() => undefined);
  closers = [];
});

async function open(script: Script, o: { contextWindow?: number; roomCap?: number } = {}) {
  const { models, calls } = tinyModels(script, o.contextWindow);
  const dir = tempDir('alexagent-compaction-');
  const reports: unknown[] = [];
  const harness = await openConversationHarness({
    conversationId: 'c1',
    storagePath: join(dir, 'c1.sqlite'),
    models,
    model: MODEL,
    retryBaseDelayMs: 5,
    onReport: (r) => reports.push(r),
    ...(o.roomCap ? { compactionRoomCap: o.roomCap } : {}),
  });
  closers.push(() => harness.close());
  harness.resume();
  let view: ProjectedView | undefined;
  const views: ProjectedView[] = [];
  await harness.watch(
    (v) => {
      view = v;
      views.push(v);
    },
    { min: 500, max: 1000 },
  );
  const events: CompactionEvent[] = [];
  harness.onCompaction((e) => events.push(e));
  const current = () => {
    if (!view) throw new Error('no view yet');
    return view;
  };
  async function until(pred: (v: ProjectedView) => boolean, ms = 5000, what = 'condition') {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (view && pred(view)) return view;
      await Bun.sleep(5);
    }
    throw new Error(`timed out waiting for ${what}`);
  }
  const idle = (v: ProjectedView) => !v.live.running && v.queued.length === 0;
  let n = 0;
  /** Sends one message and waits until the answer is over. */
  async function say(text: string) {
    n++;
    await harness.submit({ requestId: `r${String(n)}`, content: text });
    await until(
      (v) => idle(v) && v.items.some((i) => i.requestId === `r${String(n)}`),
      5000,
      `answer to r${String(n)}`,
    );
  }
  return { harness, calls, views, events, reports, current, until, say, idle };
}

const notes = (v: ProjectedView) => v.items.filter((i) => i.role === 'note' && i.summary);
const summaryReply = () => fauxAssistantMessage(SUMMARY);
const longReply = (c: Context) =>
  fauxAssistantMessage(`Reply ${String(c.messages.length)}: ${filler(1200)}`);

// ---------- 7. The override formula ----------

test('7. the override formula for 64k, 200k and 1M windows (harness.md §10.4 examples)', () => {
  // Today's model: room capped at 200,000. Background at 150,000, blocking at 180,000.
  const big = compactionOverride(1_048_576, COMPACTION_ROOM_CAP);
  expect(big).toEqual({
    reserveTokens: 868_576,
    backgroundTokens: 30_000,
    keepRecentTokens: 20_000,
  });
  expect(1_048_576 - big.reserveTokens).toBe(180_000);
  expect(1_048_576 - big.reserveTokens - big.backgroundTokens).toBe(150_000);
  // The summary request's maxTokens: min(0.8 × reserve, model.maxTokens) ≈ 694,000.
  expect(Math.floor(0.8 * big.reserveTokens)).toBe(694_860);

  // Exactly the cap.
  expect(compactionOverride(200_000, COMPACTION_ROOM_CAP)).toEqual({
    reserveTokens: 20_000,
    backgroundTokens: 30_000,
    keepRecentTokens: 20_000,
  });

  // A 64,000-token model: background at 48,000, blocking at 57,600, summary capped at 5,120.
  const small = compactionOverride(64_000, COMPACTION_ROOM_CAP);
  expect(small).toEqual({ reserveTokens: 6_400, backgroundTokens: 9_600, keepRecentTokens: 6_400 });
  expect(64_000 - small.reserveTokens - small.backgroundTokens).toBe(48_000);
  expect(Math.floor(0.8 * small.reserveTokens)).toBe(5_120);

  // Integers even when the percentages aren't.
  for (const v of Object.values(compactionOverride(64_001, 20_001)))
    expect(Number.isInteger(v)).toBe(true);
  // extra room another part keeps is added to the reserve only.
  expect(compactionOverride(64_000, COMPACTION_ROOM_CAP, 1_000)).toEqual({
    ...small,
    reserveTokens: 7_400,
  });
});

test('7. one modelOverrides entry per model, built from the live model set', () => {
  const s = compactionSettings([
    { provider: 'openrouter', id: 'deepseek/deepseek-v4.1-flash-1017', contextWindow: 1_048_576 },
    { provider: 'scripted', id: 'scripted-1', contextWindow: 128_000 },
  ]);
  expect(s.enabled).toBe(true);
  expect(Object.keys(s.modelOverrides ?? {})).toEqual([
    'openrouter/deepseek/deepseek-v4.1-flash-1017',
    'scripted/scripted-1',
  ]);
  // A model added later (OpenRouterModels.ensure) gets its own entry at the next read.
  const models = createModels();
  const read = liveCompactionSettings(models, 20_000);
  expect(read().modelOverrides).toEqual({});
  const faux = fauxProvider({ provider: 'later', models: [{ id: 'm', contextWindow: 64_000 }] });
  models.setProvider(faux.provider);
  expect(read().modelOverrides?.['later/m']).toEqual(compactionOverride(64_000, 20_000));
  expect(read()).toBe(read()); // unchanged models: the same object
});

test('ALEXAGENT_COMPACTION_ROOM_CAP can only lower the cap', () => {
  expect(compactionRoomCapOf(undefined)).toBe(200_000);
  expect(compactionRoomCapOf('20000')).toBe(20_000);
  expect(() => compactionRoomCapOf('300000')).toThrow(/only lower/);
  expect(() => compactionRoomCapOf('20k')).toThrow(/whole number/);
  expect(() => compactionRoomCapOf('10')).toThrow(/1000 to 200000/);
  expect(loadConfig({ ALEXAGENT_COMPACTION_ROOM_CAP: '20000' }).compactionRoomCap).toBe(20_000);
  expect(loadConfig({}).compactionRoomCap).toBe(200_000);
});

test('a failed summary is logged by kind and status code, never by its text', () => {
  expect(summaryFailureOf('Summarization failed: 429 Too Many Requests: rate limit')).toEqual({
    kind: 'model_error',
    status: 429,
  });
  expect(
    summaryFailureOf('Compaction failed: Summarization failed: OpenAI API error (500): echo'),
  ).toEqual({ kind: 'model_error', status: 500 });
  expect(summaryFailureOf('Summarization failed: connection lost')).toEqual({
    kind: 'model_error',
  });
  expect(summaryFailureOf('Compaction failed: Compaction was interrupted 5')).toEqual({
    kind: 'restart_limit',
  });
  expect(summaryFailureOf('Summarization hit the token limit; the summary is incomplete')).toEqual({
    kind: 'length',
  });
});

// ---------- 1. Background ----------

test('1. background: starts below the blocking point, the answer is not delayed, and the summary is placed at the turn boundary', async () => {
  const summaryGate = deferred();
  const answerGate = { held: false, gate: deferred() };
  const c = await open({
    summary: async () => {
      await summaryGate.promise;
      return summaryReply();
    },
    answer: async (ctx) => {
      if (answerGate.held) await answerGate.gate.promise;
      return longReply(ctx);
    },
  });
  // Long answers until a summary starts. Each answer still finishes while it runs.
  for (let i = 0; i < 20 && !c.calls.some((x) => x.kind === 'summary'); i++)
    await c.say(`Turn ${String(i)}. The code word is marigold.`);
  const started = c.calls.findIndex((x) => x.kind === 'summary');
  expect(started).toBeGreaterThan(0);
  // The request that crossed the start point went ahead: its answer is saved, the summary isn't.
  expect(c.calls[started - 1]?.kind).toBe('answer');
  const answered = c.current();
  expect(answered.live.running).toBe(false);
  expect(answered.live.summarizing).toEqual({ waiting: false }); // shown between answers too
  expect(notes(answered)).toHaveLength(0);

  // Next answer is held; the summary finishes meanwhile. It waits for the turn boundary.
  answerGate.held = true;
  await c.harness.submit({ requestId: 'held', content: 'One more, please.' });
  // Wait for the held request itself: a summary done before that request is prepared lets Pi start
  // a second one (the first is no longer listed while it waits to be placed).
  await c.until(() => c.calls.at(-1)?.kind === 'answer', 2000, 'held answer requested');
  summaryGate.resolve();
  await c.until((v) => v.live.summarizing === undefined, 2000, 'summary finished');
  await Bun.sleep(50);
  expect(notes(c.current())).toHaveLength(0); // not placed mid-turn
  answerGate.gate.resolve();
  const done = await c.until((v) => c.idle(v) && notes(v).length === 1, 5000, 'note placed');
  // The note follows the held answer: placed at the boundary, not before it.
  const kinds = done.items.slice(-3).map((i) => i.role);
  expect(kinds).toEqual(['user', 'assistant', 'note']);
  expect(c.events.filter((e) => e.type === 'compacted')).toEqual([
    { type: 'compacted', entryId: expect.any(String) as string, reason: 'threshold' },
  ]);
});

// ---------- 2, 3, 4. Blocking wait, the note, the model's context ----------

test('2–4. blocking: the answer waits (summarizing.waiting), the note shows the summary, earlier messages stay, and the model context starts with the summary', async () => {
  const summaryGate = deferred();
  const c = await open({
    summary: async () => {
      await summaryGate.promise;
      return summaryReply();
    },
    answer: (ctx) => fauxAssistantMessage(`OK ${String(ctx.messages.length)}`),
  });
  await c.say(`The code word is "marigold". ${filler(1600)}`);
  await c.say(`Second. ${filler(1600)}`);
  expect(c.calls.every((x) => x.kind === 'answer')).toBe(true);
  // One message that jumps past the wait point (90% of room) at once.
  await c.harness.submit({ requestId: 'big', content: `Big one. ${filler(12000)}` });
  const waiting = await c.until((v) => v.live.summarizing?.waiting === true, 3000, 'waiting');
  expect(waiting.live.running).toBe(true);
  const answersBefore = c.calls.filter((x) => x.kind === 'answer').length;
  await Bun.sleep(50);
  expect(c.calls.filter((x) => x.kind === 'answer')).toHaveLength(answersBefore); // it waits
  summaryGate.resolve();
  const v = await c.until(
    (x) => c.idle(x) && x.items.some((i) => i.role === 'assistant' && x.items.indexOf(i) > 4),
    5000,
    'answer after the summary',
  );

  // 3. The note, with Pi's summary text unwrapped, and everything before it still there.
  const note = notes(v)[0] as Message;
  expect(note).toMatchObject({ role: 'note', text: SUMMARIZED_NOTE, summary: SUMMARY });
  expect(v.items.filter((i) => i.role === 'user').map((i) => i.requestId)).toEqual([
    'r1',
    'r2',
    'big',
  ]);
  expect(v.items.filter((i) => i.role === 'assistant')).toHaveLength(3);
  expect(v.live.summarizing).toBeUndefined();
  expect(v.live.failure).toBeNull();

  // 4. The next request's context starts with the summary, as a user message.
  const after = c.calls.filter((x) => x.kind === 'answer').at(-1)?.context;
  const first = after?.messages.find((m) => m.role !== ('system' as never));
  expect(first?.role).toBe('user');
  expect(textOf(first)).toBe(
    `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${SUMMARY}\n</summary>`,
  );
  expect(textOf(after?.messages.at(-1))).toStartWith('Big one.'); // kept word for word
  expect(after?.messages.some((m) => textOf(m).includes('The code word is'))).toBe(false);

  // The summary request: Pi's own system prompt, the transcript, no cache.
  const summaryCall = c.calls.find((x) => x.kind === 'summary');
  expect(textOf(summaryCall?.context.messages.at(-1))).toContain('[User]: The code word is');
});

// ---------- 5. Failures ----------

test('5. a background summary that fails shows nothing; the next request above the start point tries again', async () => {
  let fail = true;
  const c = await open({
    summary: () =>
      fail
        ? fauxAssistantMessage('', {
            stopReason: 'error',
            errorMessage: '400 Bad Request: echo of the request SECRET-TESTKEY',
          })
        : summaryReply(),
    answer: longReply,
  });
  for (let i = 0; i < 20 && !c.calls.some((x) => x.kind === 'summary'); i++)
    await c.say(`Turn ${String(i)}.`);
  await c.until((v) => v.live.summarizing === undefined, 3000, 'summary over');
  await c.until(() => c.events.some((e) => e.type === 'failed'), 3000, 'failure event');
  const v = c.current();
  expect(notes(v)).toHaveLength(0);
  expect(v.live.failure).toBeNull();
  expect(JSON.stringify(v)).not.toContain('SECRET-TESTKEY');
  // The log gets the kind and status, not the text.
  expect(c.events).toEqual([
    { type: 'failed', trigger: 'threshold', blocking: false, kind: 'model_error', status: 400 },
  ]);
  expect(JSON.stringify(c.events)).not.toContain('SECRET');

  fail = false;
  await c.say('And again.');
  await c.until((v2) => notes(v2).length === 1, 3000, 'retried summary placed');
  expect(c.calls.filter((x) => x.kind === 'summary')).toHaveLength(2);
});

test('5. a blocking summary that fails stops the answer with the plain text; the raw error stays out of the view', async () => {
  const c = await open({
    summary: () =>
      fauxAssistantMessage('', {
        stopReason: 'error',
        errorMessage: '400 Bad Request: echo of the request SECRET-TESTKEY',
      }),
    answer: (ctx) => fauxAssistantMessage(`OK ${String(ctx.messages.length)}`),
  });
  await c.say(`First. ${filler(1600)}`);
  await c.say(`Second. ${filler(1600)}`);
  await c.harness.submit({ requestId: 'big', content: `Big one. ${filler(12000)}` });
  const v = await c.until((x) => c.idle(x) && x.live.failure !== null, 5000, 'failure');
  expect(v.live.failure).toEqual({ reason: 'model_error', detail: SUMMARY_FAILED });
  expect(JSON.stringify(v)).not.toContain('SECRET-TESTKEY');
  expect(notes(v)).toHaveLength(0);
  // No answer was requested for the big message.
  expect(c.calls.map((x) => x.kind)).toEqual(['answer', 'answer', 'summary']);
  expect(c.events).toEqual([
    { type: 'failed', trigger: 'threshold', blocking: true, kind: 'model_error', status: 400 },
  ]);
});

// ---------- 6. Overflow ----------

test('6. the model says too long: Pi summarizes and retries once; the failed attempt is not shown', async () => {
  const c = await open({
    summary: summaryReply,
    // The host refuses any request that still holds the oldest message.
    answer: (ctx) =>
      ctx.messages.some((m) => textOf(m).includes('OLDEST'))
        ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: OVERFLOW_TEXT })
        : fauxAssistantMessage('Fits now.'),
  });
  // Too small for Pi's own thresholds: only the host's refusal starts the summary.
  await c.harness.submit({ requestId: 'r0', content: `OLDEST ${filler(200)}` });
  await c.until((v) => c.idle(v) && v.live.failure !== null, 3000, 'first refusal');
  // Nothing to summarize yet (one message): the plain text.
  expect(c.current().live.failure?.detail).toBe(TOO_LONG);
  await c.say(`Next. ${filler(2000)}`);
  const v = await c.until((x) => c.idle(x) && notes(x).length === 1, 3000, 'note');
  expect(c.calls.map((x) => x.kind)).toEqual(['answer', 'answer', 'summary', 'answer']);
  expect(v.live.failure).toBeNull();
  // r0's refusal stays (it ended that run); r2's refused attempt is hidden: a summary fixed it.
  const assistants = v.items.filter((i) => i.role === 'assistant');
  expect(assistants.map((a) => a.status)).toEqual(['error', 'done']);
  expect(assistants[1]?.text).toBe('Fits now.');
  expect(c.events.find((e) => e.type === 'compacted')).toMatchObject({ reason: 'overflow' });
});

test('6. one huge message: overflow, summarize and retry once, then the plain "too long" text', async () => {
  const c = await open({
    summary: summaryReply,
    answer: (ctx) =>
      ctx.messages.some((m) => textOf(m).includes('HUGE'))
        ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: OVERFLOW_TEXT })
        : fauxAssistantMessage('OK'),
  });
  await c.say(`Earlier. ${filler(800)}`);
  await c.say(`Also earlier. ${filler(800)}`);
  // Stands in for one huge tool result: kept word for word, so the summary can't make it fit.
  await c.harness.submit({ requestId: 'huge', content: `HUGE ${filler(2000)}` });
  const v = await c.until((x) => c.idle(x) && x.live.failure !== null, 5000, 'failure');
  expect(c.calls.map((x) => x.kind)).toEqual(['answer', 'answer', 'answer', 'summary', 'answer']);
  expect(v.live.failure).toEqual({ reason: 'model_error', detail: TOO_LONG });
  expect(notes(v)).toHaveLength(1);
  // Only the last refused attempt is shown, in plain words.
  const errors = v.items.filter((i) => i.role === 'assistant' && i.status === 'error');
  expect(errors.map((e) => e.error)).toEqual([TOO_LONG]);
});

// ---------- 8. Spending ----------

test('8. the summary is paid for in pi.usage, so it counts toward the spending limits', async () => {
  const gate = deferred();
  const c = await open({
    summary: async () => {
      await gate.promise;
      return summaryReply();
    },
    answer: longReply,
  });
  for (let i = 0; i < 20 && !c.calls.some((x) => x.kind === 'summary'); i++)
    await c.say(`Turn ${String(i)}.`);
  // Every answer is in; only the summary is outstanding.
  const before = await c.harness.usage();
  const requests = c.calls.length;
  gate.resolve();
  await c.until((v) => notes(v).length === 1, 3000, 'note');
  const after = await c.harness.usage();
  expect(c.calls).toHaveLength(requests); // no other request in between
  // Pi recorded the summary request in pi.usage, priced like any other request. usage() is what
  // ConversationService.refreshSpend records against the limits (CS4).
  expect(after.costUsd).toBeGreaterThan(before.costUsd);
  expect(after.totalTokens).toBeGreaterThan(before.totalTokens);
  // Its input is the summarized transcript (about 3,000 tokens at $3 per million) plus the reply.
  expect(after.costUsd - before.costUsd).toBeGreaterThan(0.005);
});

test('8. end to end: a summary in the app is counted in the conversation’s spend', async () => {
  const agent = await startAgent(undefined, {
    compactionRoomCap: 3_000,
    speed: { normal: 100_000, slow: 100_000 },
  });
  closers.push(() => agent.dispose());
  const { id } = await agent.create();
  const events = agent.events(id);
  await events.until((e) => e.type === 'snapshot');
  const summarized = (e: ConversationEvent) =>
    e.type === 'item' && e.item.role === 'note' && e.item.summary !== undefined;
  for (let i = 0; i < 12 && !events.events.some(summarized); i++) {
    await agent.send(id, `long ${String(i)}`);
    await events.until((e) => e.type === 'item' && e.item.role === 'assistant', 10_000);
    while (agent.pool.runState(id)?.running) await Bun.sleep(5);
    await Bun.sleep(100); // a background summary started by this answer
  }
  const note = events.events.find(summarized);
  expect(note?.type === 'item' && note.item.text).toBe(SUMMARIZED_NOTE);
  expect(note?.type === 'item' && note.item.summary).toContain('## Goal');
  const harness = await agent.pool.get(id);
  const { costUsd } = await harness.usage();
  const list = (await (await agent.request('GET', '/api/conversations')).json()) as {
    id: string;
    spentUsd?: number;
  }[];
  expect(list.find((c) => c.id === id)?.spentUsd).toBeCloseTo(costUsd, 9);
  events.close();
});

// ---------- the pool's RunEvent ----------

test('the pool emits RunEvent.compacted once per summary (harness-pool.md §8)', async () => {
  const { models } = tinyModels({ summary: summaryReply, answer: longReply });
  const events: RunEvent[] = [];
  const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
  const pool = new HarnessPool({
    dataDir: tempDir('alexagent-compaction-pool-'),
    models,
    modelOf: () => MODEL,
    onRunState: () => undefined,
    onRunEvent: (_id, e) => events.push(e),
    idleCloseMs: 60_000,
    retryBaseDelayMs: 5,
    log: (msg, extra) => logs.push({ msg, ...(extra ? { extra } : {}) }),
  });
  closers.push(() => pool.drain());
  const harness = await pool.get('p1');
  let n = 0;
  const end = Date.now() + 10_000;
  while (!events.length && Date.now() < end) {
    n++;
    await harness.submit({ requestId: `p${String(n)}`, content: `Turn ${String(n)}.` });
    while (harness.runState().running || harness.runState().queued) await Bun.sleep(5);
    await Bun.sleep(20);
  }
  expect(events).toEqual([
    { type: 'compacted', entryId: expect.any(String) as string, reason: 'threshold' },
  ]);
  expect(logs.some((l) => l.msg === 'older messages summarized')).toBe(true);
});

test('the scripted model answers a summary request with the outline', () => {
  const s = scriptedSummary(
    '<conversation>\n[User]: hello\n\n[Assistant]: hi\n</conversation>\n\nThe messages above… Use this EXACT format:',
  );
  expect(s).toContain('## Goal');
  expect(s).toContain('Answered: "hello"');
  expect(scriptedSummary('hello')).toBeUndefined();
});
