import { expect, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { formatWithOptions } from 'node:util';
import {
  DecideResult,
  MemoryCard,
  type CardDecisionRequest,
  type ConversationEvent,
} from '@alexagent/protocol';
import type { MemoryWriteInput } from '../src/memory/types.ts';
import { piBytes, sendAndIdle, startMemoryApp } from './memory-test-app.ts';
import {
  modelReply,
  modelWire,
  REAL_MODEL,
  wireParts,
  wireUsers,
  type WireRequest,
} from './memory-wire-fixture.ts';

export type MemoryApp = Awaited<ReturnType<typeof startMemoryApp>>;
export type MemoryEvents = Awaited<ReturnType<MemoryApp['connect']>>;
export type AutoLine = Extract<
  Extract<ConversationEvent, { type: 'memory.line' }>['line'],
  { kind: 'auto' }
>;

export const BISCUIT = 'My cat is called Biscuit';
export const TOOL_CALL = 'call_mem_write';
export const TURN_END = 'Finished the turn.';

export const addMemory = (text: string, topics = ['preferences']): MemoryWriteInput => ({
  changes: [{ kind: 'add', text, topics }],
});

export const memoryCall = (args: MemoryWriteInput, id = TOOL_CALL) => ({
  id,
  name: 'memory_write',
  args,
});

export function modelProposes(input: MemoryWriteInput, id = TOOL_CALL) {
  return modelWire((_body, count) =>
    count === 1 ? modelReply('', { tool: memoryCall(input, id) }) : modelReply(TURN_END),
  );
}

export function latestWords(body: WireRequest) {
  return wireUsers(body).at(-1)?.at(-1);
}

export function toolReply(body: WireRequest | undefined, id = TOOL_CALL) {
  const results = body?.messages.filter((m) => m.role === 'tool' && m.tool_call_id === id);
  expect(results).toHaveLength(1);
  return wireParts(results?.[0]).join('');
}

export async function proposeOnce(
  input: MemoryWriteInput,
  options: Parameters<typeof startMemoryApp>[0] = {},
) {
  const wire = modelProposes(input);
  const app = await startMemoryApp({
    ...options,
    useOpenRouter: true,
    overrides: { ...options.overrides, fetch: wire.fetch },
  });
  const id = await app.create(REAL_MODEL);
  const events = await app.connect(id);
  return {
    app,
    id,
    events,
    wire,
    run: () => sendAndIdle(app, id, events, 'Please consider a memory.'),
  };
}

export async function nextCard(
  events: MemoryEvents,
  matches: (card: MemoryCard) => boolean = () => true,
) {
  const event = await events.until((e) => e.type === 'memory.card' && matches(e.card), 2_000);
  if (event.type !== 'memory.card') throw new Error('Expected a memory card event');
  return MemoryCard.parse(event.card);
}

export function cardPath(id: string, cardId?: string) {
  const path = '/api/conversations/' + id + '/memory-cards';
  return cardId === undefined ? path : path + '/' + cardId + '/decide';
}

export async function decide(
  app: MemoryApp,
  id: string,
  card: MemoryCard,
  edits: Partial<CardDecisionRequest> = {},
) {
  const response = await app.request('POST', cardPath(id, card.id), {
    revision: card.revision,
    accept: true,
    ...edits,
  });
  expect(response.status).toBe(200);
  const result = DecideResult.parse(await response.json());
  if (!('ok' in result)) throw new Error('Expected the card decision to succeed');
  return result.card;
}

export async function nextAuto(
  events: MemoryEvents,
  matches: (line: AutoLine) => boolean = () => true,
) {
  const event = await events.until(
    (e) => e.type === 'memory.line' && e.line.kind === 'auto' && matches(e.line),
    2_000,
  );
  if (event.type !== 'memory.line' || event.line.kind !== 'auto')
    throw new Error('Expected an automatic-save line');
  return event.line;
}

export function undoPath(line: AutoLine) {
  if (!line.undoId) throw new Error('Expected an Undo id for a current automatic save');
  return '/api/memory/undo/' + line.undoId;
}

export function appBytes(app: Pick<MemoryApp, 'dir'>) {
  return piBytes(join(app.dir, 'app.sqlite'));
}

export function rows<T>(app: Pick<MemoryApp, 'dir'>, sql: string) {
  using db = new Database(join(app.dir, 'app.sqlite'), { readonly: true });
  return db.query<T, []>(sql).all();
}

export function clock() {
  let milliseconds = Date.UTC(2026, 10, 30);
  return {
    now: () => new Date(milliseconds),
    advance: (by: number) => {
      milliseconds += by;
    },
  };
}

export function captureConsole() {
  const lines: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(formatWithOptions({ colors: false }, ...args));
    }),
  );
  return {
    lines,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}
