import { Database } from 'bun:sqlite';
import { expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEFAULT_MEMORY_LIMITS,
  type MemoryCard,
  type MemoryItem,
  type MemoryLine,
  type MemoryLimits,
  type MemoryView,
  type RefusalCode,
} from '@alexagent/protocol';
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { allowEverything, issueTicket } from '../src/approvals/gate.ts';
import { loadConfig } from '../src/config.ts';
import { estimateTokens } from '../src/memory/estimate.ts';
import { migrateMemory } from '../src/memory/migrate.ts';
import { createMemoryService } from '../src/memory/service.ts';
import type { MemoryDeps, MemoryWriteInput } from '../src/memory/types.ts';
import { openDatabase } from '../src/runtime/sqlite.ts';

const FIRST = 'conversation-a';
const SECOND = 'conversation-b';
const SMALL = 'test/small';
const DEFAULT = 'test/default';
const AT = '2026-11-30T12:00:00.000Z';
const LATER = '2026-11-30T12:00:01.000Z';

type Memory = ReturnType<typeof createMemoryService>;

function setup({
  path = ':memory:',
  limits: overrides = {},
  buildView,
}: {
  path?: string;
  limits?: Partial<MemoryLimits>;
  buildView?: (stored: MemoryView) => MemoryView;
} = {}) {
  const db = openDatabase(path);
  migrateMemory(db);
  const limits = { ...DEFAULT_MEMORY_LIMITS, ...overrides };
  const settings = { enabled: true, askFirst: true };
  const windows = new Map<string, number>();
  const models = new Map<string, string>();
  const titles = new Map([
    [FIRST, 'Lisbon trip plan'],
    [SECOND, 'Another conversation'],
  ]);
  const logs: string[] = [];
  let now = AT;
  const deps: MemoryDeps = {
    db,
    limits,
    settings: () => settings,
    windowOf: (model) => windows.get(model),
    defaultModel: () => DEFAULT,
    modelOf: (id) => models.get(id),
    titleOf: (id) => titles.get(id),
    isLive: (id) => titles.has(id),
    sendFollowUp: () => Promise.resolve(),
    followUpPlacement: () => Promise.resolve(undefined),
    secretPatterns: undefined,
    now: () => new Date(now),
    log: (code) => logs.push(code),
  };
  return {
    db,
    deps,
    memory: createMemoryService(deps, buildView),
    settings,
    windows,
    models,
    titles,
    limits,
    logs,
    time: (at: string) => {
      now = at;
    },
    [Symbol.dispose]: () => db.close(),
  };
}

function tempDatabase() {
  const dir = mkdtempSync(join(tmpdir(), 'annex-memory-'));
  return {
    path: join(dir, 'app.sqlite'),
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function add(memory: Memory, text: string, topics = ['personal']): MemoryItem {
  const result = memory.apply({ kind: 'add', text, topics });
  if (!('ok' in result) || !result.item) throw new Error('Expected a memory to be added');
  return result.item;
}

function edit(memory: Memory, item: MemoryItem, text: string, topics?: string[]): MemoryItem {
  const result = memory.apply({
    kind: 'change',
    memoryId: item.id,
    expectedVersion: item.version,
    text,
    ...(topics ? { topics } : {}),
  });
  if (!('ok' in result) || !result.item) throw new Error('Expected a memory to be edited');
  return result.item;
}

function forget(memory: Memory, item: MemoryItem) {
  return memory.apply({ kind: 'forget', memoryId: item.id, expectedVersion: item.version });
}

function show(memory: Memory, request: string, conversation = FIRST) {
  const blocks = memory.requestBlocks(conversation, { requestId: request });
  memory.recordSeen(conversation, request, blocks.seen, blocks.line);
  return blocks;
}

test('page add, edit and forget update the revision and publish committed views', () => {
  using fixture = setup();
  const { db, memory } = fixture;
  const revisions: number[] = [];
  const unsubscribe = memory.onChange((view) => {
    expect(db.inTransaction).toBe(false);
    expect(memory.view()).toEqual(view);
    revisions.push(view.revision);
  });
  const first = add(memory, '  Lives near the river.  ', ['home', 'personal']);
  expect(first).toMatchObject({
    text: 'Lives near the river.',
    version: 1,
    topics: ['home', 'personal'],
    source: 'added by you',
    createdAt: AT,
    updatedAt: AT,
  });
  expect(first.id).toMatch(/^m_[A-Za-z0-9_-]{8}$/);
  fixture.time(LATER);
  const second = edit(memory, first, 'Lives near the lake.', ['personal', 'home']);
  expect(second).toMatchObject({
    id: first.id,
    version: 2,
    topics: ['personal', 'home'],
    createdAt: AT,
    updatedAt: LATER,
  });
  expect(forget(memory, second)).toEqual({ ok: true });
  expect(memory.view()).toEqual({ revision: 3, items: [] });
  expect(db.query('SELECT * FROM memory_topics').all()).toEqual([]);
  unsubscribe();
  add(memory, 'Enjoys pickup soccer.');
  expect(revisions).toEqual([1, 2, 3]);
});

test('duplicate adds and stale edits or deletes leave the list unchanged across service instances', () => {
  using fixture = setup();
  const { memory, deps } = fixture;
  const other = createMemoryService(deps);
  const first = add(memory, 'Lives near the river.');
  expect(
    other.apply({ kind: 'add', text: '  LIVES  near\tTHE river. ', topics: ['home'] }),
  ).toEqual({
    refused: 'already_saved',
    memoryId: first.id,
  });
  const current = edit(other, first, 'Lives near the lake.');
  expect(
    memory.apply({
      kind: 'change',
      memoryId: first.id,
      expectedVersion: 1,
      text: 'Lives on the coast.',
    }),
  ).toEqual({
    conflict: true,
    current,
  });
  expect(forget(memory, first)).toEqual({ conflict: true, current });
  expect(forget(other, current)).toEqual({ ok: true });
  expect(forget(memory, current)).toEqual({ conflict: true });
  expect(memory.view()).toEqual({ revision: 3, items: [] });
});

test('the reserved topic catalog persists, validates ids, and drives rendered topic labels', () => {
  using fixture = setup();
  const { db, deps, memory } = fixture;
  const catalog = memory.topics();
  expect(catalog.map(({ id }) => id)).toEqual([
    'personal',
    'family',
    'work',
    'home',
    'health',
    'money',
    'interests',
    'preferences',
  ]);
  expect(catalog.filter(({ sensitive }) => sensitive).map(({ id }) => id)).toEqual([
    'health',
    'money',
  ]);
  db.run("UPDATE topics SET name = 'Household' WHERE id = 'home'");
  const reopened = createMemoryService(deps);
  expect(reopened.topics().find(({ id }) => id === 'home')?.name).toBe('Household');
  expect(
    reopened.apply({ kind: 'add', text: 'Checks the mail at noon.', topics: ['made-up'] }),
  ).toEqual({
    refused: 'unknown_topic',
  });
  add(reopened, 'Checks the mail at noon.', ['home']);
  expect(reopened.requestBlocks(FIRST, {}).snapshot).toContain('### Household');
});

test('empty, repeated and too many topics are refused before a write', () => {
  using fixture = setup();
  for (const topics of [[], ['home', 'home'], ['personal', 'family', 'work', 'home']]) {
    expect(fixture.memory.apply({ kind: 'add', text: 'Keeps a paper planner.', topics })).toEqual({
      refused: 'bad_input',
    });
  }
  expect(fixture.memory.view()).toEqual({ revision: 0, items: [] });
});

test('trimmed item lengths count Unicode code points at the 10 and 300 bounds', () => {
  using fixture = setup();
  const { memory } = fixture;
  const attempt = (text: string) => memory.apply({ kind: 'add', text, topics: ['personal'] });
  expect(attempt('  \n\u3000')).toEqual({ refused: 'too_short' });
  expect(attempt('🙂'.repeat(9))).toEqual({ refused: 'too_short' });
  expect(attempt('  ' + '🙂'.repeat(10) + '  ')).toMatchObject({ ok: true });
  expect(attempt('文'.repeat(300))).toMatchObject({ ok: true });
  expect(attempt('文'.repeat(301))).toEqual({ refused: 'too_long' });
  expect(estimateTokens('abc🙂文🙂def', 1)).toBe(9);
  expect(estimateTokens('abcdefg')).toBe(2);
});

test('the estimator agrees with the pinned Pi estimator across ASCII rounding boundaries', () => {
  for (let length = 0; length <= 32; length++) {
    const ascii = 'A'.repeat(length);
    expect(estimateTokens(ascii)).toBe(estimateTextTokens(ascii));
  }
  expect(estimateTokens('abcdef🙂')).toBe(2);
  expect(estimateTextTokens('abcdef🙂')).toBe(3);
});

test('adds and edits refuse unpaired surrogates without rewriting text or advancing the revision', () => {
  using fixture = setup();
  const { memory } = fixture;
  const saved = add(memory, 'Keeps a 🙂 notebook.');
  for (const surrogate of ['\uD800', '\uDC00']) {
    const text = 'Keeps a ' + surrogate + ' notebook.';
    const input = { kind: 'add' as const, text, topics: ['personal'] };
    expect(memory.apply(input)).toEqual({ refused: 'bad_input' });
    expect(memory.apply(input)).toEqual({ refused: 'bad_input' });
    expect(memory.apply({ kind: 'change', memoryId: saved.id, expectedVersion: 1, text })).toEqual({
      refused: 'bad_input',
    });
  }
  expect(memory.view()).toEqual({ revision: 1, items: [saved] });
  expect(saved.text).toBe('Keeps a 🙂 notebook.');
});

test('adds and edits refuse shared secret shapes and accept ordinary numbers', () => {
  using fixture = setup();
  const { memory } = fixture;
  const ordinary = add(memory, 'Has two children, aged 8 and 11.');
  for (const text of [
    'sk-or-v1-FAKE' + 'a'.repeat(30),
    'tf-FAKE' + 'b'.repeat(24),
    'sk-ant-FAKE' + 'c'.repeat(25),
    'sk-proj-FAKE' + 'd'.repeat(32),
    '-----BEGIN ' + 'PRIVATE KEY-----',
    'Authorization: Bearer TESTKEY_demo_987654321',
    'FAKE' + 'h8WmY'.repeat(7) + 'K3Rp',
  ]) {
    expect(memory.apply({ kind: 'add', text, topics: ['personal'] })).toEqual({
      refused: 'looks_like_secret',
    });
    expect(
      memory.apply({ kind: 'change', memoryId: ordinary.id, expectedVersion: 1, text }),
    ).toEqual({
      refused: 'looks_like_secret',
    });
  }
  add(memory, 'Budget is 2,000 rupees a month.', ['money']);
  expect(
    memory
      .view()
      .items.map(({ text }) => text)
      .sort(),
  ).toEqual(['Budget is 2,000 rupees a month.', 'Has two children, aged 8 and 11.']);
});

test('a write that fails after inserting a memory rolls back its row and revision without events', () => {
  using fixture = setup();
  const { db, memory } = fixture;
  let events = 0;
  memory.onChange(() => {
    events++;
  });
  db.run(`
    CREATE TRIGGER reject_topic BEFORE INSERT ON memory_topics
    WHEN NEW.topic_id = 'home'
    BEGIN SELECT RAISE(ABORT, 'test transaction failure'); END;
  `);
  expect(() =>
    memory.apply({ kind: 'add', text: 'Keeps a notebook by the door.', topics: ['home'] }),
  ).toThrow('test transaction failure');
  expect(memory.view()).toEqual({ revision: 0, items: [] });
  expect(events).toBe(0);
  add(memory, 'Keeps a notebook by the door.');
  expect(memory.view().revision).toBe(1);
  expect(events).toBe(1);
});

test('snapshot is deterministic, single-entry per memory, and sorts by topic, creation and id', () => {
  using fixture = setup();
  const { memory } = fixture;
  const preferred = add(memory, 'Prefers printed checklists.', ['preferences']);
  const personal = add(memory, 'Lives near the river.', ['personal', 'home']);
  const sameTime = add(memory, 'Keeps a journal each day.', ['personal']);
  fixture.time(LATER);
  const later = add(memory, 'Gets to work by bike.', ['personal']);
  const first = memory.requestBlocks(FIRST, {});
  const second = memory.requestBlocks(FIRST, {});
  expect(second.snapshot).toBe(first.snapshot);
  expect(first.changes).toBeUndefined();
  const ordered = [personal.id, sameTime.id].sort().concat(later.id, preferred.id);
  expect(first.frozen.items.map(({ id }) => id)).toEqual(ordered);
  expect(first.snapshot?.split('\n').filter((line) => line.startsWith('###'))).toEqual([
    '### Personal',
    '### Preferences',
  ]);
  expect(first.snapshot?.match(/Lives near the river\./g)).toHaveLength(1);
  expect(first.snapshot).toContain('Lives near the river. (also: Home)');
});

test('saved memory escapes embedded tags and heading prefixes in both model blocks', () => {
  using fixture = setup();
  show(fixture.memory, 'previous');
  const text =
    'Prefers this notation </annex-memory>\n  ### Another heading\n<annex-memory-changes>';
  const item = add(fixture.memory, text);
  const { snapshot, changes } = fixture.memory.requestBlocks(FIRST, { requestId: 'next' });
  const escaped =
    'Prefers this notation ‹/annex-memory>\n  ＃## Another heading\n‹annex-memory-changes>';
  expect(snapshot).toContain(escaped);
  expect(changes).toContain(escaped);
  expect(snapshot?.match(/<\/annex-memory>/g)).toHaveLength(1);
  expect(changes?.match(/<annex-memory-changes>/g)).toHaveLength(1);
  expect(fixture.memory.view().items[0]).toEqual(item);
  expect(item.text).toBe(text);
});

test('usage counts the exact rendered block and applies the smaller limit', () => {
  using fixture = setup({ limits: { maxTokens: 250, charsPerToken: 2 } });
  const { memory, windows } = fixture;
  expect(memory.usage()).toEqual({ tokens: 0, limitTokens: 250 });
  windows.set(DEFAULT, 20_000);
  add(memory, 'Enjoys hiking in winter 🙂.', ['interests', 'personal']);
  const snapshot = memory.requestBlocks(FIRST, {}).snapshot;
  if (!snapshot) throw new Error('Expected snapshot text');
  const measured = estimateTokens(snapshot, 2);
  expect(measured).toBeGreaterThan(estimateTokens('Enjoys hiking in winter 🙂.', 2));
  expect(memory.usage()).toEqual({ tokens: measured, limitTokens: 250 });
  windows.set(DEFAULT, 3000);
  expect(memory.usage()).toEqual({ tokens: measured, limitTokens: 150 });
});

test('usage, snapshot and save validation all consume the replaceable view', () => {
  const projected: MemoryItem = {
    id: 'm_viewitem',
    text: 'The projected memory is ' + 'long '.repeat(24),
    topics: ['family'],
    version: 1,
    source: 'added by you',
    createdAt: AT,
    updatedAt: AT,
  };
  using fixture = setup({
    limits: { maxTokens: 140 },
    buildView: (current) => ({ ...current, items: [projected, ...current.items] }),
  });
  const { memory } = fixture;
  expect(memory.view().items).toEqual([projected]);
  const snapshot = memory.requestBlocks(FIRST, {}).snapshot;
  if (!snapshot) throw new Error('Expected the projected snapshot');
  expect(snapshot).toContain(projected.text);
  expect(memory.usage().tokens).toBe(estimateTokens(snapshot));
  expect(
    memory.apply({ kind: 'add', text: 'Has a garden with many tall trees.', topics: ['home'] }),
  ).toEqual({
    refused: 'memory_full',
  });
  expect(memory.view().revision).toBe(0);
});

test('a smaller default allows shortening and deletion while over cap and refuses growth and adds', () => {
  using fixture = setup();
  const { memory, windows } = fixture;
  const first = add(memory, 'Prefers ' + 'short bullet points, '.repeat(10) + 'and a summary.');
  const second = add(
    memory,
    'Likes ' + 'weekend hikes in the mountains, '.repeat(6) + 'and camping.',
    ['interests'],
  );
  const exact = memory.usage().tokens;
  windows.set(DEFAULT, exact * 20);
  expect(
    memory.apply({
      kind: 'change',
      memoryId: first.id,
      expectedVersion: 1,
      text: first.text + ' Add an example.',
    }),
  ).toEqual({
    refused: 'memory_full',
  });
  windows.set(DEFAULT, (exact - 40) * 20);
  expect(
    memory.apply({ kind: 'add', text: 'Plays piano after lunch.', topics: ['interests'] }),
  ).toEqual({
    refused: 'memory_full',
  });
  expect(
    memory.apply({ kind: 'change', memoryId: first.id, expectedVersion: 1, text: first.text }),
  ).toEqual({
    refused: 'memory_full',
  });
  const shorter = edit(memory, first, first.text.slice(0, -21));
  expect(shorter.version).toBe(2);
  expect(memory.usage().tokens).toBeGreaterThan(memory.usage().limitTokens);
  expect(forget(memory, second)).toEqual({ ok: true });
  expect(memory.usage().tokens).toBeLessThan(memory.usage().limitTokens);
});

test('a conversation budget fits a topic-ordered prefix and excludes overflow from change notes', () => {
  using fixture = setup();
  const { memory, models, windows } = fixture;
  const first = add(memory, 'Likes reading by the river.');
  const forgotten = add(memory, 'Is learning a new dance.', ['family']);
  show(memory, 'before');
  expect(forget(memory, forgotten)).toEqual({ ok: true });
  const overflow = add(
    memory,
    'Likes ' + 'weekend hikes in the mountains, '.repeat(7) + 'and camping.',
    ['work'],
  );
  const last = add(memory, 'Has a new favorite mug.', ['preferences']);
  models.set(FIRST, SMALL);
  windows.set(SMALL, 3200);
  const request = memory.requestBlocks(FIRST, { requestId: 'after' });
  expect(request.seen).toEqual({ [first.id]: 1 });
  expect(request.snapshot).toContain(
    'Some memories were left out because this model can take in less text.',
  );
  expect(estimateTokens(request.snapshot ?? '')).toBeLessThanOrEqual(160);
  expect(request.snapshot).not.toContain(overflow.text);
  expect(request.snapshot).not.toContain(last.text);
  expect(request.changes).not.toContain(overflow.id);
  expect(request.changes).not.toContain(last.id);
  expect(request.line).toEqual({ added: 0, changed: 0, forgotten: 1 });
  windows.set(SMALL, 20);
  const tiny = memory.requestBlocks(FIRST, { requestId: 'tiny' });
  expect(tiny.snapshot).toBeUndefined();
  expect(tiny.seen).toEqual({});
  expect(tiny.changes).toContain('Many memories changed.');
  expect(tiny.line).toEqual({ added: 0, changed: 0, forgotten: 1 });
});

test('change notes use the net delta, and retries keep the same note and only one page line', () => {
  using fixture = setup();
  const { db, memory } = fixture;
  const first = add(memory, 'Lives by the old bridge.');
  const gone = add(memory, 'Transient memory marker for the river.');
  expect(show(memory, 'old').changes).toBeUndefined();
  expect(show(memory, 'old', SECOND).changes).toBeUndefined();
  const transient = add(memory, 'Practises violin on Thursdays.');
  forget(memory, transient);
  forget(memory, gone);
  const mid = edit(memory, first, 'Lives by the new bridge.');
  const final = edit(memory, mid, 'Lives by the tallest bridge.');
  const newMemory = add(memory, 'Is learning Portuguese.', ['interests']);
  const lines: MemoryLine[] = [];
  const stop = memory.subscribe(FIRST, (event) => {
    if ('line' in event && event.line.kind === 'changed') {
      expect(db.inTransaction).toBe(false);
      lines.push(event.line);
    }
  });
  expect(memory.conversationState(FIRST).lines).toEqual([]);
  const next = memory.requestBlocks(FIRST, { requestId: 'new' });
  expect(
    db.query('SELECT request_id FROM memory_seen WHERE conversation_id = ?').all(FIRST),
  ).toEqual([{ request_id: 'old' }]);
  expect(next.line).toEqual({ added: 1, changed: 1, forgotten: 1 });
  expect(next.changes).toContain('New: [' + newMemory.id + '] ' + newMemory.text);
  expect(next.changes).toContain('Changed: [' + final.id + '] now says: ' + final.text);
  expect(next.changes).toContain('Forgotten: [' + gone.id + ']');
  expect(next.changes).not.toContain(gone.text);
  expect(next.changes).not.toContain(mid.text);
  expect(next.changes).not.toContain(transient.id);
  expect(memory.recordSeen(FIRST, 'new', next.seen, next.line)).toBeUndefined();
  expect(memory.requestBlocks(FIRST, { requestId: 'new', frozen: next.frozen })).toEqual(next);
  expect(show(memory, 'new')).toEqual(next);
  expect(lines).toHaveLength(1);
  expect(memory.conversationState(FIRST).lines).toEqual(lines);
  expect(memory.conversationState(SECOND).lines).toEqual([]);
  expect(show(memory, 'next-new').changes).toBeUndefined();
  expect(
    db
      .query('SELECT request_id FROM memory_seen WHERE conversation_id = ? ORDER BY rowid')
      .all(FIRST),
  ).toEqual([{ request_id: 'new' }, { request_id: 'next-new' }]);
  stop();
  add(memory, 'Likes rides on the train.');
  show(memory, 'after-unsubscribe');
  expect(lines).toHaveLength(1);
});

test('a restart rebuilds the same blocks for an unchanged view and a retry of the same request', () => {
  using temp = tempDatabase();
  let sent: ReturnType<Memory['requestBlocks']>;
  {
    using first = setup({ path: temp.path });
    const item = add(first.memory, 'Travels with a paper map.');
    show(first.memory, 'one');
    edit(first.memory, item, 'Travels with a printed map.');
    sent = show(first.memory, 'two');
    expect(sent.line).toEqual({ added: 0, changed: 1, forgotten: 0 });
    first.settings.enabled = false;
    const off = first.memory.requestBlocks(FIRST, { requestId: 'two', frozen: sent.frozen });
    first.memory.recordSeen(FIRST, 'two', off.seen, off.line);
    first.settings.enabled = true;
    const resumed = first.memory.requestBlocks(FIRST, { requestId: 'two', frozen: off.frozen });
    expect(resumed).toEqual(sent);
    first.memory.recordSeen(FIRST, 'two', resumed.seen, resumed.line);
  }
  using reopened = setup({ path: temp.path });
  const retry = show(reopened.memory, 'two');
  expect(retry).toEqual(sent);
  expect(reopened.memory.requestBlocks(FIRST, { requestId: 'two', frozen: retry.frozen })).toEqual(
    sent,
  );
  expect(reopened.memory.conversationState(FIRST).lines).toHaveLength(1);
  const backOn = show(reopened.memory, 'three');
  expect(backOn.changes).toContain('Memory is turned back on.');
  expect(backOn.line).toBeUndefined();
  expect(createMemoryService(reopened.deps).requestBlocks(FIRST, { requestId: 'three' })).toEqual(
    backOn,
  );
  expect(show(reopened.memory, 'four').changes).toBeUndefined();
});

test('restarting a wider-model request preserves its note when the snapshot also re-shows a known item', () => {
  using temp = tempDatabase();
  let firstAttempt: ReturnType<Memory['requestBlocks']>;
  {
    using fixture = setup({ path: temp.path });
    const { memory, models, windows } = fixture;
    const known = add(memory, 'Enjoys ' + 'reading classic novels, '.repeat(8) + 'and writing.', [
      'interests',
    ]);
    show(memory, 'wide');
    models.set(FIRST, SMALL);
    windows.set(SMALL, 3000);
    const narrow = show(memory, 'narrow');
    expect(narrow.seen).toEqual({});
    expect(narrow.changes).toBeUndefined();
    models.delete(FIRST);
    const fresh = add(memory, 'Likes breakfast at sunrise.', ['preferences']);
    firstAttempt = show(memory, 'wide-again');
    expect(firstAttempt.snapshot).toContain(known.text);
    expect(firstAttempt.changes).toContain(fresh.text);
    expect(firstAttempt.changes).not.toContain(known.text);
    expect(firstAttempt.line).toEqual({ added: 1, changed: 0, forgotten: 0 });
  }
  using reopened = setup({ path: temp.path });
  expect(show(reopened.memory, 'wide-again')).toEqual(firstAttempt);
  expect(show(reopened.memory, 'following-request').changes).toBeUndefined();
});

test('a frozen run keeps the old text and topics for edits and applies forget and off immediately', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  const source = add(memory, 'Reads the paper every morning.', ['home']);
  const forgotten = add(memory, 'Uses a pen with purple ink.');
  show(memory, 'earlier');
  const first = show(memory, 'current');
  const changed = edit(memory, source, 'Reads the news on the train.', ['work']);
  const extra = add(memory, 'Plays the viola in an orchestra.', ['interests']);
  expect(memory.requestBlocks(FIRST, { requestId: 'current', frozen: first.frozen })).toEqual(
    first,
  );
  const fresh = memory.requestBlocks(FIRST, {
    requestId: 'current',
    frozen: structuredClone(first.frozen),
  });
  expect(fresh.snapshot).toContain(changed.text);
  forget(memory, forgotten);
  const afterForget = memory.requestBlocks(FIRST, { requestId: 'current', frozen: first.frozen });
  expect(afterForget.seen).toEqual({ [source.id]: 1 });
  expect(afterForget.snapshot).toContain('### Home');
  expect(afterForget.snapshot).not.toContain(forgotten.text);
  expect(afterForget.changes).toContain(forgotten.id);
  settings.enabled = false;
  const off = memory.requestBlocks(FIRST, { requestId: 'current', frozen: afterForget.frozen });
  expect(off.snapshot).toBeUndefined();
  expect(off.seen).toBe('off');
  expect(off.changes).toContain('Memory is turned off.');
  expect(off.line).toBeUndefined();
  memory.recordSeen(FIRST, 'current', off.seen, { added: 0, changed: 0, forgotten: 0 });
  expect(memory.conversationState(FIRST).lines).toEqual([]);
  settings.enabled = true;
  const resumed = memory.requestBlocks(FIRST, { requestId: 'current', frozen: off.frozen });
  expect(resumed).toEqual(afterForget);
  expect(resumed.snapshot).not.toContain(extra.text);
  expect(resumed.snapshot).not.toContain(changed.text);
  memory.recordSeen(FIRST, 'current', resumed.seen, resumed.line);
  const next = memory.requestBlocks(FIRST, { requestId: 'next', frozen: off.frozen });
  expect(next.seen).toEqual({ [source.id]: 2, [extra.id]: 1 });
  expect(next.snapshot).toContain(changed.text);
  expect(next.line).toEqual({ added: 1, changed: 1, forgotten: 0 });
});

test('switching off after an enabled request sends the Off note on the same run and its retries', () => {
  using fixture = setup();
  const { deps, memory, settings } = fixture;
  const saved = add(memory, 'Likes meeting friends for tea.');
  settings.enabled = false;
  show(memory, 'earlier-off');
  settings.enabled = true;
  const shown = show(memory, 'current');
  expect(shown.snapshot).toContain(saved.text);

  settings.enabled = false;
  const off = memory.requestBlocks(FIRST, { requestId: 'current', frozen: shown.frozen });
  expect(off.snapshot).toBeUndefined();
  expect(off.changes).toContain("Memory is turned off. Don't use memories from earlier");
  expect(off.seen).toBe('off');
  expect(off.line).toBeUndefined();
  memory.recordSeen(FIRST, 'current', off.seen, off.line);
  expect(memory.requestBlocks(FIRST, { requestId: 'current', frozen: off.frozen })).toEqual(off);

  const reopened = createMemoryService(deps);
  const recovered = reopened.requestBlocks(FIRST, { requestId: 'current' });
  expect(recovered.snapshot).toBeUndefined();
  expect(recovered.changes).toBe(off.changes);
  expect(recovered.seen).toBe(off.seen);
  expect(show(reopened, 'next-off').changes).toBeUndefined();
});

test('the Off note remembers an earlier step even after the run sent an empty snapshot', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  const saved = add(memory, 'Likes meeting friends for tea.');
  settings.enabled = false;
  show(memory, 'earlier-off');
  settings.enabled = true;
  const shown = show(memory, 'current');
  expect(shown.seen).toEqual({ [saved.id]: 1 });
  forget(memory, saved);
  const forgotten = memory.requestBlocks(FIRST, { requestId: 'current', frozen: shown.frozen });
  expect(forgotten.snapshot).toBeUndefined();
  memory.recordSeen(FIRST, 'current', forgotten.seen, forgotten.line);

  settings.enabled = false;
  expect(
    memory.requestBlocks(FIRST, { requestId: 'current', frozen: forgotten.frozen }).changes,
  ).toContain('Memory is turned off.');
  expect(memory.requestBlocks(FIRST, { requestId: 'current' }).changes).toContain(
    'Memory is turned off.',
  );
});

test('forgetting the full list removes the omission notice from a clipped frozen snapshot', () => {
  using fixture = setup();
  const { memory, models, windows } = fixture;
  const first = add(memory, 'Likes reading by the river.');
  add(memory, 'Likes ' + 'weekend hikes in the mountains, '.repeat(7) + 'and camping.', ['work']);
  models.set(FIRST, SMALL);
  windows.set(SMALL, 3200);
  const clipped = show(memory, 'clipped');
  expect(clipped.seen).toEqual({ [first.id]: 1 });
  expect(clipped.snapshot).toContain('Some memories were left out');
  memory.forgetAll('forget');
  const erased = memory.requestBlocks(FIRST, {
    requestId: 'clipped',
    frozen: clipped.frozen,
  });
  expect(erased.seen).toEqual({});
  expect(erased.snapshot).toBeUndefined();
});

test('forgetting the only omitted memory removes the notice from the frozen snapshot', () => {
  using fixture = setup();
  const { memory, models, windows } = fixture;
  const shown = add(memory, 'Likes reading by the river.');
  const omitted = add(
    memory,
    'Likes ' + 'weekend hikes in the mountains, '.repeat(7) + 'and camping.',
    ['work'],
  );
  models.set(FIRST, SMALL);
  windows.set(SMALL, 3200);
  const clipped = show(memory, 'clipped');
  expect(clipped.seen).toEqual({ [shown.id]: 1 });
  expect(clipped.snapshot).toContain('Some memories were left out');

  forget(memory, omitted);
  const after = memory.requestBlocks(FIRST, { requestId: 'clipped', frozen: clipped.frozen });
  expect(after.seen).toEqual(clipped.seen);
  expect(after.snapshot).toContain(shown.text);
  expect(after.snapshot).not.toContain('Some memories were left out');
});

test('forgetting all visible memories keeps a surviving omission and avoids pointing to an absent list', () => {
  using fixture = setup();
  const { memory, models, windows } = fixture;
  const visible = add(memory, 'Likes reading by the river.');
  const omitted = add(
    memory,
    'Likes ' + 'weekend hikes in the mountains, '.repeat(7) + 'and camping.',
    ['work'],
  );
  show(memory, 'previous');
  models.set(FIRST, SMALL);
  windows.set(SMALL, 3200);
  const clipped = show(memory, 'clipped');
  expect(clipped.seen).toEqual({ [visible.id]: 1 });
  expect(clipped.snapshot).toContain('Some memories were left out');

  forget(memory, visible);
  const after = memory.requestBlocks(FIRST, { requestId: 'clipped', frozen: clipped.frozen });
  expect(after.seen).toEqual({});
  expect(after.snapshot).toStartWith('<annex-memory>\n');
  expect(after.snapshot).toContain('Some memories were left out');
  expect(after.snapshot).not.toContain(omitted.text);
  expect(after.snapshot).not.toContain(visible.text);
  expect(after.changes).toContain('Many memories changed.');
  expect(after.changes).not.toMatch(
    /the list\s+at the start of this conversation is (?:now )?current/i,
  );
  expect(after.line).toEqual({ added: 0, changed: 0, forgotten: 1 });
});

test('when all earlier memories are gone the note has one aggregate sentence', () => {
  using fixture = setup();
  const { memory } = fixture;
  const a = add(memory, 'Prefers a printed checklist.');
  const b = add(memory, 'Uses graph paper for drafts.', ['work']);
  show(memory, 'before');
  memory.forgetAll('forget');
  const result = show(memory, 'after');
  expect(result.snapshot).toBeUndefined();
  expect(result.changes?.split('\n')).toEqual([
    '<annex-memory-changes>',
    "All the memories you were shown were forgotten. Don't use them any more.",
    '</annex-memory-changes>',
  ]);
  expect(result.changes).not.toContain(a.id);
  expect(result.changes).not.toContain(b.id);
  expect(result.line).toEqual({ added: 0, changed: 0, forgotten: 2 });
});

test('when all previously seen IDs are gone the aggregate note also lists new memories', () => {
  using fixture = setup({ limits: { maxTokens: 360 } });
  const { memory } = fixture;
  const first = add(memory, 'Prefers a printed checklist.');
  const second = add(memory, 'Uses graph paper for drafts.', ['work']);
  show(memory, 'before');
  memory.forgetAll('forget');
  const fresh = add(memory, 'Likes to visit independent bookstores.', ['interests']);
  const result = show(memory, 'after');
  expect(result.changes).toContain('All the memories you were shown were forgotten.');
  expect(result.changes).toContain('New: [' + fresh.id + '] ' + fresh.text);
  expect(estimateTokens(result.changes ?? '')).toBeGreaterThan(90);
  expect(result.changes).not.toContain(first.id);
  expect(result.changes).not.toContain(second.id);
  expect(result.line).toEqual({ added: 1, changed: 0, forgotten: 2 });
});

test('required notices are sent and recorded under a valid budget below their token cost', () => {
  const { memoryLimits } = loadConfig({
    ALEXAGENT_MEMORY_ITEM_MAX_CHARS: '12',
    ALEXAGENT_MEMORY_MAX_TOKENS: '120',
  });
  using fixture = setup({ limits: memoryLimits });
  const { db, memory, settings } = fixture;
  const item = add(memory, 'Owns a bike.');
  expect(show(memory, 'before').snapshot).toContain(item.text);
  edit(memory, item, 'Owns a boat.');
  const fallback = show(memory, 'fallback');
  expect(estimateTokens(fallback.changes ?? '')).toBeGreaterThan(30);
  expect(fallback.changes).toContain('Many memories changed.');
  expect(fallback.line).toEqual({ added: 0, changed: 1, forgotten: 0 });

  memory.forgetAll('forget');
  const forgot = show(memory, 'forget');
  expect(estimateTokens(forgot.changes ?? '')).toBeGreaterThan(30);
  expect(forgot.changes).toContain('All the memories you were shown were forgotten.');
  expect(forgot.line).toEqual({ added: 0, changed: 0, forgotten: 1 });
  expect(memory.conversationState(FIRST).lines).toMatchObject([
    { requestId: 'fallback', changed: 1, forgotten: 0 },
    { requestId: 'forget', changed: 0, forgotten: 1 },
  ]);

  settings.enabled = false;
  const off = show(memory, 'off');
  expect(estimateTokens(off.changes ?? '')).toBeGreaterThan(30);
  expect(off.changes).toContain('Memory is turned off.');
  expect(off.line).toBeUndefined();
  expect(db.query("SELECT seen FROM memory_seen WHERE request_id = 'off'").get()).toEqual({
    seen: 'off',
  });
  settings.enabled = true;
  const backOn = show(memory, 'back-on');
  expect(estimateTokens(backOn.changes ?? '')).toBeGreaterThan(30);
  expect(backOn.changes).toContain('Memory is turned back on.');
  expect(backOn.line).toBeUndefined();
  expect(memory.conversationState(FIRST).lines).toHaveLength(2);
});

test('a mid-run forget updates the page line in place and an identical retry emits no duplicate', () => {
  using fixture = setup();
  const { db, memory } = fixture;
  const gone = add(memory, 'Prefers a printed checklist.');
  const kept = add(memory, 'Uses graph paper for drafts.', ['work']);
  show(memory, 'before');
  edit(memory, kept, 'Uses blank paper for drafts.');
  const lines: MemoryLine[] = [];
  memory.subscribe(FIRST, (event) => {
    if ('line' in event) {
      expect(db.inTransaction).toBe(false);
      lines.push(event.line);
    }
  });
  const first = show(memory, 'current');
  expect(first.line).toEqual({ added: 0, changed: 1, forgotten: 0 });
  forget(memory, gone);
  const updated = memory.requestBlocks(FIRST, { requestId: 'current', frozen: first.frozen });
  expect(updated.line).toEqual({ added: 0, changed: 1, forgotten: 1 });
  memory.recordSeen(FIRST, 'current', updated.seen, updated.line);
  memory.recordSeen(FIRST, 'current', updated.seen, updated.line);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toMatchObject({
    id: lines[0]?.id,
    requestId: 'current',
    added: 0,
    changed: 1,
    forgotten: 1,
  });
  expect(memory.conversationState(FIRST).lines).toEqual(lines.slice(1));
});

test('a long note falls back to one short note with the true counts', () => {
  using fixture = setup({ limits: { maxTokens: 600 } });
  const { memory } = fixture;
  show(memory, 'before');
  const a = add(memory, 'Plays ' + 'the piano, '.repeat(20) + 'usually before lunch.');
  const b = add(memory, 'Works ' + 'on several projects, '.repeat(10) + 'on weekdays.', ['work']);
  const result = show(memory, 'after');
  expect(result.snapshot).toContain(a.text);
  expect(result.snapshot).toContain(b.text);
  expect(result.changes).toContain(
    'Many memories changed. The list at the start of this conversation is current.',
  );
  expect(result.changes).not.toContain(a.id);
  expect(estimateTokens(result.changes ?? '')).toBeLessThanOrEqual(150);
  expect(result.line).toEqual({ added: 2, changed: 0, forgotten: 0 });
});

test('records known ids and versions, suppresses already-known versions and resists an older retry', () => {
  using fixture = setup();
  const { db, memory } = fixture;
  const item = add(memory, 'Reads novels in Spanish.');
  show(memory, 'first');
  const current = edit(memory, item, 'Reads novels in Portuguese.');
  // Stand in for this conversation already knowing a later version from its own save.
  db.query('UPDATE memory_known SET version = ? WHERE conversation_id = ? AND memory_id = ?').run(
    current.version,
    FIRST,
    current.id,
  );
  const next = show(memory, 'second');
  expect(next.seen).toEqual({ [current.id]: 2 });
  expect(next.changes).toBeUndefined();
  memory.recordSeen(FIRST, 'first', { [current.id]: 1 });
  expect(db.query('SELECT memory_id, version FROM memory_known').all()).toEqual([
    { memory_id: current.id, version: 2 },
  ]);
});

test('zero counts and memory-off writes never add a page line', () => {
  using fixture = setup();
  const { memory } = fixture;
  let events = 0;
  memory.subscribe(FIRST, () => {
    events++;
  });
  memory.recordSeen(FIRST, 'empty', {}, { added: 0, changed: 0, forgotten: 0 });
  memory.recordSeen(FIRST, 'off', 'off', { added: 0, changed: 0, forgotten: 1 });
  expect(events).toBe(0);
  expect(memory.conversationState(FIRST).lines).toEqual([]);
});

test('setting memory off preserves settings-page writes and the model only sees the off note', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  const saved = add(memory, 'Enjoys a walk after lunch.');
  show(memory, 'before');
  settings.enabled = false;
  const off = show(memory, 'while-off');
  expect(off).toMatchObject({ frozen: { items: [] }, seen: 'off' });
  expect(off.changes).toContain(
    "Memory is turned off. Don't use memories from earlier in this conversation.",
  );
  expect(off.snapshot).toBeUndefined();
  expect(off.line).toBeUndefined();
  const stillOff = show(memory, 'still-off');
  expect(stillOff.changes).toBeUndefined();
  expect(memory.requestBlocks(FIRST, {}).changes).toBeUndefined();
  const edited = edit(memory, saved, 'Enjoys a long walk after lunch.');
  expect(memory.view().items).toEqual([edited]);
  settings.enabled = true;
  const sameTurn = memory.requestBlocks(FIRST, {
    requestId: 'still-off',
    frozen: stillOff.frozen,
  });
  expect(sameTurn.snapshot).toBeUndefined();
  expect(sameTurn.changes).toBeUndefined();
  const backOn = show(memory, 'back-on');
  expect(backOn.snapshot).toContain(edited.text);
  expect(backOn.changes).toContain('Memory is turned back on.');
});

test('a page marker is set once and per-conversation writes check liveness in the transaction', () => {
  using fixture = setup();
  const { db, deps, titles } = fixture;
  let checks = 0;
  const memory = createMemoryService({
    ...deps,
    isLive: (id) => {
      expect(db.inTransaction).toBe(true);
      checks++;
      return titles.has(id);
    },
  });
  expect(memory.markWebPage(FIRST, AT)).toBeUndefined();
  memory.markWebPage(FIRST, LATER);
  expect(db.query('SELECT outside_since FROM conversation_memory').all()).toEqual([
    { outside_since: AT },
  ]);
  titles.delete(FIRST);
  expect(memory.recordSeen(FIRST, 'deleted', { m_saved: 1 })).toBeUndefined();
  expect(() => memory.markWebPage(FIRST, LATER)).toThrow('conversation_gone');
  expect(() => memory.markWebPage(SECOND, LATER)).not.toThrow();
  expect(db.query('SELECT * FROM memory_seen').all()).toEqual([]);
  expect(db.query('SELECT * FROM memory_known').all()).toEqual([]);
  expect(checks).toBe(5);
});

test('conversation cleanup erases text from SQLite and WAL, is repeatable, and keeps saved memory', () => {
  using temp = tempDatabase();
  using fixture = setup({ path: temp.path });
  const { db, memory, titles } = fixture;
  const item = add(memory, 'Prefers a bakery by the river.');
  db.query("UPDATE memories SET source_by = 'card', source_conversation_id = ? WHERE id = ?").run(
    FIRST,
    item.id,
  );
  expect(memory.view().items[0]?.source).toBe('from Lisbon trip plan');
  titles.set(FIRST, 'Renamed travel plan');
  expect(memory.view().items[0]?.source).toBe('from Renamed travel plan');
  const edited = edit(memory, item, 'Prefers the bakery on the hill.');
  expect(edited.source).toBe('from Renamed travel plan · edited by you');
  expect(JSON.stringify(db.query('SELECT * FROM memories').all())).not.toContain(
    'Renamed travel plan',
  );
  const reason = 'A made-up reason marker for the old card.';
  const proposal = 'A made-up suggestion marker awaiting review.';
  const undo = 'A made-up copy marker for a departed conversation.';
  db.query(
    `
    INSERT INTO memory_cards
    (id, conversation_id, revision, kind, web_page, sensitive, flagged_by_alex, status, tool_call_id, created_at, reason)
    VALUES ('c_seed', ?, 1, 'single', 0, 0, 0, 'open', 'tool', ?, ?)
  `,
  ).run(FIRST, AT, reason);
  seedUndo(fixture, item.id, undo, LATER);
  db.query('PRAGMA wal_checkpoint(TRUNCATE)').get();
  expect(bytes(temp.path).includes(reason)).toBe(true);
  expect(bytes(temp.path).includes(undo)).toBe(true);
  db.query(
    "INSERT INTO memory_card_items (card_id, position, item_id, kind, text) VALUES ('c_seed', 0, 'item', 'add', ?)",
  ).run(proposal);
  expect(bytes(temp.path + '-wal').includes(proposal)).toBe(true);
  db.query("INSERT INTO memory_tool_results VALUES (?, 'tool', '{}')").run(FIRST);
  memory.markWebPage(FIRST, AT);
  memory.recordSeen(FIRST, 'request', { [item.id]: 2 }, { added: 0, changed: 1, forgotten: 0 });
  memory.recordSeen(SECOND, 'other', { [item.id]: 2 });
  titles.delete(FIRST);
  memory.forgetConversation(FIRST);
  for (const marker of [reason, proposal, undo]) {
    expect(bytes(temp.path).includes(marker)).toBe(false);
    expect(bytes(temp.path + '-wal').includes(marker)).toBe(false);
  }
  memory.forgetConversation(FIRST);
  for (const table of [
    'memory_cards',
    'memory_undo',
    'memory_seen',
    'memory_known',
    'memory_lines',
    'memory_tool_results',
    'conversation_memory',
  ]) {
    expect(db.query('SELECT * FROM ' + table + ' WHERE conversation_id = ?').all(FIRST)).toEqual(
      [],
    );
  }
  expect(db.query('SELECT * FROM memory_card_items').all()).toEqual([]);
  expect(db.query('SELECT conversation_id FROM memory_seen').all()).toEqual([
    { conversation_id: SECOND },
  ]);
  expect(memory.view().items).toEqual([
    { ...edited, source: 'from a deleted conversation · edited by you' },
  ]);
});

function seedUndo(
  fixture: ReturnType<typeof setup>,
  memoryId: string,
  marker: string,
  expires: string,
) {
  fixture.db
    .query(
      `
    INSERT INTO memory_undo (id, conversation_id, kind, memory_id, before, after_revision, expires_at)
    VALUES (?, ?, 'change', ?, ?, 1, ?)
  `,
    )
    .run('u_' + memoryId, FIRST, memoryId, marker, expires);
}

function bytes(path: string) {
  return existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
}

test('opening app.sqlite enables full secure deletion and leaves other stores at SQLite defaults', () => {
  using temp = tempDatabase();
  using memory = openDatabase(temp.path);
  using sandbox = openDatabase(join(dirname(temp.path), 'sandboxes.sqlite'));
  using baseline = new Database(':memory:');
  expect(memory.query('PRAGMA secure_delete').get()).toEqual({ secure_delete: 1 });
  expect(sandbox.query('PRAGMA secure_delete').get()).toEqual(
    baseline.query('PRAGMA secure_delete').get(),
  );
});

test('secure delete removes edited and forgotten text from the database and its WAL', () => {
  using temp = tempDatabase();
  using fixture = setup({ path: temp.path });
  const { db, memory } = fixture;
  expect(db.query('PRAGMA secure_delete').get()).toEqual({ secure_delete: 1 });
  const marker = 'A made-up marker for the fountain by the square.';
  const secondMarker = 'Another made-up marker for a tea garden.';
  show(memory, 'before');
  const first = add(memory, marker);
  const second = add(memory, secondMarker);
  show(memory, 'after');
  for (const table of ['memory_seen', 'memory_known', 'memory_lines', 'memory_tool_results']) {
    expect(JSON.stringify(db.query('SELECT * FROM ' + table).all())).not.toContain(marker);
  }
  const wal = temp.path + '-wal';
  expect(bytes(wal).includes(marker)).toBe(true);
  db.query('PRAGMA wal_checkpoint(TRUNCATE)').get();
  expect(bytes(temp.path).includes(marker)).toBe(true);
  const edited = edit(memory, first, 'An updated memory about the fountain.');
  expect(bytes(temp.path).includes(marker)).toBe(false);
  expect(bytes(wal).includes(marker)).toBe(false);
  expect(forget(memory, second)).toEqual({ ok: true });
  expect(bytes(temp.path).includes(secondMarker)).toBe(false);
  expect(bytes(wal).includes(secondMarker)).toBe(false);
  expect(bytes(temp.path).includes(edited.text)).toBe(true);
  seedUndo(fixture, edited.id, 'Made-up marker for an older version.', LATER);
  memory.forgetAll('forget');
  expect(memory.view()).toEqual({ revision: 5, items: [] });
  expect(db.query('SELECT * FROM memory_undo').all()).toEqual([]);
  for (const marker of [edited.text, 'Made-up marker for an older version.']) {
    expect(bytes(temp.path).includes(marker)).toBe(false);
    expect(bytes(wal).includes(marker)).toBe(false);
  }
});

test('a busy truncation is retried by the next sweep and by a new service at startup', () => {
  using temp = tempDatabase();
  using fixture = setup({ path: temp.path });
  const { db, memory, deps } = fixture;
  using reader = openDatabase(temp.path);
  db.run('PRAGMA busy_timeout = 0');
  const wal = temp.path + '-wal';
  const now = new Date(AT);
  const eraseWithReader = (text: string, retry: () => void) => {
    const item = add(memory, text);
    reader.run('BEGIN');
    try {
      expect(reader.query('SELECT text FROM memories WHERE id = ?').get(item.id)).toEqual({ text });
      expect(forget(memory, item)).toEqual({ ok: true });
      expect(statSync(wal).size).toBeGreaterThan(0);
      expect(bytes(wal).includes(text)).toBe(true);
    } finally {
      reader.run('COMMIT');
    }
    retry();
    expect(bytes(wal).length).toBe(0);
    expect(bytes(temp.path).includes(text)).toBe(false);
  };
  eraseWithReader('Made-up marker waiting on a held reader.', () => memory.sweep(now));
  eraseWithReader('Made-up marker waiting on startup retry.', () =>
    createMemoryService(deps).sweep(now),
  );
});

test('sweep removes expired Undo copies and checkpoints their text while keeping unexpired rows', () => {
  using temp = tempDatabase();
  using fixture = setup({ path: temp.path });
  const { db, memory } = fixture;
  const marker = 'An expired Undo marker for the test.';
  seedUndo(fixture, 'm_old', marker, AT);
  seedUndo(fixture, 'm_new', 'A live Undo copy for this test.', LATER);
  db.query('PRAGMA wal_checkpoint(TRUNCATE)').get();
  expect(bytes(temp.path).includes(marker)).toBe(true);
  memory.sweep(new Date(AT));
  expect(db.query('SELECT memory_id FROM memory_undo').all()).toEqual([{ memory_id: 'm_new' }]);
  expect(bytes(temp.path).includes(marker)).toBe(false);
  expect(bytes(temp.path + '-wal').includes(marker)).toBe(false);
});

test('events isolate failures and log only fixed codes', () => {
  using fixture = setup();
  const privateText = 'Text in subscriber error must stay private.';
  fixture.memory.onChange(() => {
    throw new Error(privateText);
  });
  fixture.memory.subscribe(FIRST, () => {
    throw new Error(privateText);
  });
  const item = add(fixture.memory, privateText);
  fixture.memory.recordSeen(
    FIRST,
    'request-with-text-' + privateText,
    { [item.id]: 1 },
    {
      added: 1,
      changed: 0,
      forgotten: 0,
    },
  );
  expect(fixture.logs).toEqual(['memory_listener_failed', 'memory_listener_failed']);
});

const suggestion = {
  kind: 'add',
  text: 'Prefers to read short replies.',
  topics: ['preferences'],
} satisfies MemoryWriteInput['changes'][number];

function toolRequest(toolCallId: string, conversationId = FIRST, tool = 'memory_write') {
  return { conversationId, toolCallId, tool, args: {}, runsIn: 'none' as const };
}

function propose(memory: Memory, input: MemoryWriteInput, call = 'call', conversation = FIRST) {
  return memory.propose(
    issueTicket(toolRequest(call, conversation), { handedTo: 'memory' }),
    input,
  );
}

function suggest(memory: Memory, input: MemoryWriteInput, call = 'call'): MemoryCard {
  const result = propose(memory, input, call);
  if (!('cardId' in result)) throw new Error('Expected a memory card');
  const card = memory.conversationState(FIRST).cards.find(({ id }) => id === result.cardId);
  if (!card) throw new Error('Expected a memory card in the conversation');
  return card;
}

function autoLine(memory: Memory, call = 'call') {
  const line = memory
    .conversationState(FIRST)
    .lines.find((line) => line.kind === 'auto' && line.toolCallId === call);
  if (line?.kind !== 'auto') throw new Error('Expected an automatic memory line');
  return line;
}

function undoId(memory: Memory, call = 'call'): string {
  const id = autoLine(memory, call).undoId;
  if (!id) throw new Error('Expected a pending Undo');
  return id;
}

function automaticAdd(memory: Memory, call = 'call'): MemoryItem {
  const result = propose(memory, { changes: [suggestion] }, call);
  if (!('saved' in result)) throw new Error('Expected an automatic save');
  const item = memory.view().items.find(({ id }) => id === result.saved);
  if (!item) throw new Error('Expected the saved memory in the list');
  return item;
}

test('rule table: a tidy-up creates one card with every applicable reason', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  settings.askFirst = false;
  const target = add(memory, 'Walks home on weekday afternoons.');
  const merged = add(memory, 'Prefers low-impact exercise.', ['health']);
  show(memory, 'before');
  memory.markWebPage(FIRST, AT);
  const card = suggest(memory, {
    changes: [
      {
        kind: 'change',
        memoryId: target.id,
        text: 'Walks home for exercise.',
        merges: [merged.id],
      },
      suggestion,
    ],
    makesRoomFor: 1,
    askFirst: true,
    reason: 'These memories overlap.',
  });
  expect(card).toMatchObject({
    kind: 'tidy-up',
    makesRoomFor: card.items[2]?.itemId,
    sensitive: true,
    webPage: true,
    flaggedByAlex: true,
    reason: 'These memories overlap.',
    items: [
      { kind: 'change', memoryId: target.id, mergedFrom: [merged.id] },
      { kind: 'forget', memoryId: merged.id, memoryVersion: merged.version, oldText: merged.text },
      { kind: 'add', text: suggestion.text },
    ],
  });
  expect(memory.conversationState(FIRST).cards).toHaveLength(1);
  expect(memory.view().items).toHaveLength(2);
});

test('a full-memory tidy-up keeps only the real add and merge and re-indexes makesRoomFor', () => {
  using fixture = setup();
  const { memory, settings, windows } = fixture;
  settings.askFirst = false;
  const first = add(memory, 'Walks home on weekday afternoons.', ['health']);
  const second = add(memory, 'Likes to keep reference books nearby.', ['work', 'interests']);
  const target = add(memory, 'Stores sketches and diagrams at home.');
  const merged = add(memory, 'Keeps paper sketches in the cabinet. '.repeat(7));
  show(memory, 'before');
  windows.set(DEFAULT, memory.usage().tokens * 20);
  expect(propose(memory, { changes: [suggestion] }, 'full')).toMatchObject({
    refused: 'memory_full',
  });
  const card = suggest(memory, {
    changes: [
      { kind: 'change', memoryId: first.id, text: first.text },
      {
        kind: 'change',
        memoryId: target.id,
        text: 'Keeps sketches and diagrams at home.',
        merges: [merged.id],
      },
      { kind: 'change', memoryId: second.id, text: second.text, topics: second.topics },
      suggestion,
    ],
    makesRoomFor: 3,
  });
  expect(card).toMatchObject({
    kind: 'tidy-up',
    makesRoomFor: 'i_3',
    sensitive: false,
    items: [
      { kind: 'change', itemId: 'i_1', memoryId: target.id, mergedFrom: [merged.id] },
      { kind: 'forget', itemId: 'i_2', memoryId: merged.id },
      { kind: 'add', itemId: 'i_3', text: suggestion.text },
    ],
  });
  expect(memory.decide(FIRST, card.id, { revision: card.revision, accept: true })).toMatchObject({
    ok: true,
  });
  expect(memory.view().items).toContainEqual(first);
  expect(memory.view().items).toContainEqual(second);
  expect(memory.usage().tokens).toBeLessThanOrEqual(memory.usage().limitTokens);
});

test('a single no-op returns a stored text-free refusal that survives restart', () => {
  using temp = tempDatabase();
  const refusal = { refused: 'no_change' } as const;
  let item: MemoryItem;
  {
    using first = setup({ path: temp.path });
    const { memory } = first;
    item = add(memory, 'Keeps a travel journal for long trips.');
    show(memory, 'before');
    const before = memory.view();
    expect(
      propose(memory, {
        changes: [{ kind: 'change', memoryId: item.id, text: item.text }],
      }),
    ).toEqual(refusal);
    expect(first.db.query('SELECT result FROM memory_tool_results').all()).toEqual([
      { result: JSON.stringify(refusal) },
    ]);
    expect(memory.view()).toEqual(before);
    expect(memory.conversationState(FIRST)).toEqual({ cards: [], lines: [] });
  }
  using second = setup({ path: temp.path });
  second.settings.enabled = false;
  expect(propose(second.memory, { changes: [] })).toEqual(refusal);
  expect(second.memory.view().items).toEqual([item]);
  expect(second.memory.conversationState(FIRST)).toEqual({ cards: [], lines: [] });
});

test('a merge keeps its change and forget even when the surviving text is identical', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  settings.askFirst = false;
  const target = add(memory, 'Stores sketches and diagrams at home.');
  const merged = add(memory, 'Stores sketches in the hall.');
  show(memory, 'before');
  const card = suggest(memory, {
    changes: [{ kind: 'change', memoryId: target.id, text: target.text, merges: [merged.id] }],
  });
  expect(card).toMatchObject({
    kind: 'tidy-up',
    items: [
      { kind: 'change', memoryId: target.id, text: target.text, mergedFrom: [merged.id] },
      { kind: 'forget', memoryId: merged.id },
    ],
  });
});

test('a topic-only change is kept when it changes the primary topic', () => {
  using fixture = setup();
  const { memory } = fixture;
  const item = add(memory, 'Keeps reference books nearby.', ['work', 'interests']);
  show(memory, 'before');
  const card = suggest(memory, {
    changes: [
      { kind: 'change', memoryId: item.id, text: item.text, topics: ['interests', 'work'] },
    ],
  });
  expect(card).toMatchObject({
    kind: 'single',
    items: [{ kind: 'change', memoryId: item.id, text: item.text, topics: ['interests', 'work'] }],
  });
});

test('a tidy-up loses makesRoomFor when its target is dropped', () => {
  using fixture = setup();
  const { memory } = fixture;
  const unchanged = add(memory, 'Keeps reference books nearby.');
  const forgotten = add(memory, 'Stores sketches in the hall.');
  show(memory, 'before');
  const card = suggest(memory, {
    changes: [
      suggestion,
      { kind: 'change', memoryId: unchanged.id, text: unchanged.text },
      { kind: 'forget', memoryId: forgotten.id },
    ],
    makesRoomFor: 1,
  });
  expect(card).not.toHaveProperty('makesRoomFor');
  expect(card).toMatchObject({
    kind: 'tidy-up',
    items: [
      { kind: 'add', itemId: 'i_1' },
      { kind: 'forget', itemId: 'i_2', memoryId: forgotten.id },
    ],
  });
});

test.each(['add', 'change', 'forget'] as const)(
  'a tidy-up reduced to one %s follows the ordinary automatic-save rule',
  (kind) => {
    using fixture = setup();
    const { memory, settings } = fixture;
    settings.askFirst = false;
    const unchanged = add(memory, 'Keeps reference books nearby.', ['health']);
    const target = add(memory, 'Stores sketches in the hall.');
    show(memory, 'before');
    const operations: Record<typeof kind, MemoryWriteInput['changes'][number]> = {
      add: suggestion,
      change: { kind: 'change', memoryId: target.id, text: 'Stores sketches in the hallway.' },
      forget: { kind: 'forget', memoryId: target.id },
    };
    const result = propose(memory, {
      changes: [{ kind: 'change', memoryId: unchanged.id, text: unchanged.text }, operations[kind]],
      makesRoomFor: 1,
    });
    if (!('saved' in result)) throw new Error('Expected an automatic save');
    if (kind !== 'add') expect(result.saved).toBe(target.id);
    expect(memory.conversationState(FIRST).cards).toEqual([]);
    expect(autoLine(memory)).toMatchObject({ action: kind, memoryId: result.saved });
    expect(memory.view().items).toContainEqual(unchanged);
  },
);

test('a tidy-up reduced to one change uses the single-change token limit', () => {
  using fixture = setup();
  const { memory, windows } = fixture;
  const unchanged = add(memory, 'Keeps reference books nearby.');
  const shortened = add(memory, 'Stores watercolour sketches in the hall. '.repeat(5));
  show(memory, 'before');
  const before = memory.usage().tokens;
  windows.set(DEFAULT, 20 * 20);
  const result = propose(memory, {
    changes: [
      { kind: 'change', memoryId: unchanged.id, text: unchanged.text },
      { kind: 'change', memoryId: shortened.id, text: 'Stores sketches in the hall.' },
    ],
  });
  expect(result).toMatchObject({ refused: 'memory_full', limit: 20 });
  if (!('wouldUse' in result)) throw new Error('Expected projected token usage');
  expect(result.wouldUse).toBeLessThan(before);
  expect(result.wouldUse).toBeGreaterThan(result.limit);
  expect(memory.conversationState(FIRST).cards).toEqual([]);
});

test('rule table: Ask before saving creates a card for each single operation', () => {
  using fixture = setup();
  const { memory } = fixture;
  const target = add(memory, 'Prefers the first train in the morning.');
  show(memory, 'before');
  const changes: MemoryWriteInput['changes'] = [
    suggestion,
    { kind: 'change', memoryId: target.id, text: 'Prefers the last train at night.' },
    { kind: 'forget', memoryId: target.id },
  ];
  for (const [index, change] of changes.entries()) {
    const card = suggest(memory, { changes: [change] }, `call-${index}`);
    expect(card.status).toBe('open');
    expect(card.items[0]?.kind).toBe(change.kind);
  }
  expect(memory.view().items).toEqual([target]);
});

test('rule table: sensitive old and new topics each force a card', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  settings.askFirst = false;
  const target = add(memory, 'Budgets weekly for the household.', ['money']);
  show(memory, 'before');
  const changed = suggest(memory, {
    changes: [
      { kind: 'change', memoryId: target.id, text: 'Reviews costs monthly.', topics: ['home'] },
    ],
  });
  const added = suggest(
    memory,
    {
      changes: [{ ...suggestion, topics: ['health'] }],
    },
    'second',
  );
  expect(changed.sensitive).toBe(true);
  expect(added.sensitive).toBe(true);
  expect(memory.view().items).toEqual([target]);
});

test('rule table: Alex can request a card and show its reason', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  settings.askFirst = false;
  const card = suggest(memory, {
    changes: [suggestion],
    askFirst: true,
    reason: 'It may be a one-off.',
  });
  expect(card).toMatchObject({
    kind: 'single',
    flaggedByAlex: true,
    reason: 'It may be a one-off.',
  });
  expect(memory.view().items).toEqual([]);
});

test('rule table: a whole-page mark forces later cards in its own conversation', () => {
  using fixture = setup();
  const { memory, settings, deps } = fixture;
  settings.askFirst = false;
  memory.markWebPage(FIRST, AT);
  const reopened = createMemoryService(deps);
  const card = suggest(reopened, { changes: [suggestion], askFirst: false });
  expect(card).toMatchObject({ webPage: true, flaggedByAlex: false });
  expect(propose(reopened, { changes: [suggestion] }, 'call', SECOND)).toHaveProperty('saved');
});

test('rule table: a plain single proposal saves immediately and emits an Undo line', () => {
  using fixture = setup();
  const { db, memory, settings } = fixture;
  settings.askFirst = false;
  const lines: MemoryLine[] = [];
  memory.subscribe(FIRST, (event) => {
    expect(db.inTransaction).toBe(false);
    if ('line' in event) lines.push(event.line);
  });
  // Outside content is determined by Memory's own record, even with a forged input flag.
  const input = { changes: [suggestion], outsideSince: AT, webPage: true, askFirst: false };
  const result = propose(memory, input);
  expect(result).toHaveProperty('saved');
  expect(memory.conversationState(FIRST).cards).toEqual([]);
  expect(lines).toEqual(memory.conversationState(FIRST).lines);
  expect(lines[0]).toMatchObject({
    kind: 'auto',
    action: 'add',
    state: 'saved',
    toolCallId: 'call',
    text: suggestion.text,
    undoUntil: '2026-11-30T12:00:30.000Z',
  });
});

test('propose requires the original hand-off ticket for memory_write', async () => {
  using fixture = setup();
  const { db, memory } = fixture;
  const request = toolRequest('call');
  const plain = await allowEverything.check(request);
  if (plain.kind !== 'allow') throw new Error('Expected a plain ticket');
  const handed = issueTicket(request, { handedTo: 'memory' });
  const otherTool = issueTicket({ ...request, tool: 'web_search' });
  for (const candidate of [
    plain.ticket,
    issueTicket(request),
    { ...handed },
    issueTicket({ ...request, tool: 'web_search' }, { handedTo: 'memory' }),
    { ...otherTool, handedTo: 'memory' as const },
  ]) {
    expect(memory.propose(candidate, { changes: [suggestion] })).toEqual({
      refused: 'not_handed_off',
    });
  }
  expect(db.query('SELECT * FROM memory_tool_results').all()).toEqual([]);
});

test('tool results survive restart and are replayed before settings or argument checks', () => {
  using temp = tempDatabase();
  let saved: string;
  {
    using first = setup({ path: temp.path });
    first.settings.askFirst = false;
    saved = automaticAdd(first.memory).id;
  }
  using second = setup({ path: temp.path });
  second.settings.enabled = false;
  expect(propose(second.memory, { changes: [] })).toEqual({ saved });
  expect(propose(second.memory, { changes: [suggestion] }, 'call', SECOND)).toEqual({
    refused: 'memory_off',
  });
  second.settings.enabled = true;
  expect(propose(second.memory, { changes: [] }, 'call', SECOND)).toEqual({
    refused: 'memory_off',
  });
  expect(
    propose(
      second.memory,
      {
        changes: [{ ...suggestion, text: '  PREFERS to READ\tshort replies.  ' }],
      },
      'duplicate',
    ),
  ).toEqual({ refused: 'already_saved', memoryId: saved });
  expect(second.memory.view().items).toHaveLength(1);
  expect(second.memory.conversationState(FIRST).lines).toHaveLength(1);
  expect(
    JSON.stringify(second.db.query('SELECT result FROM memory_tool_results').all()),
  ).not.toContain(suggestion.text);
});

test('proposal validation rejects invalid targets, tidy-up indices, topics, lengths, and secrets', () => {
  using fixture = setup();
  const { memory, db } = fixture;
  const target = add(memory, 'Lives close to two primary schools.');
  const forgotten = add(memory, 'Keeps a red bicycle in the garage.');
  show(memory, 'before');
  expect(forget(memory, forgotten)).toEqual({ ok: true });
  const remove = { kind: 'forget', memoryId: target.id } as const;
  const change = {
    kind: 'change',
    memoryId: target.id,
    text: 'Moved close to a middle school.',
  } as const;
  const key = 'sk-or-v1-TESTKEY' + 'a'.repeat(57);
  const cases: [
    MemoryWriteInput,
    Exclude<RefusalCode, 'already_saved' | 'memory_full' | 'still_too_full'>,
  ][] = [
    [{ changes: [] }, 'bad_input'],
    [{ changes: [suggestion, remove], makesRoomFor: 2 }, 'bad_input'],
    [{ changes: [change, remove] }, 'bad_input'],
    [{ changes: [{ ...change, merges: ['unknown'] }] }, 'unknown_memory'],
    [{ changes: [{ ...remove, memoryId: forgotten.id }] }, 'no_longer_exists'],
    [{ changes: [{ ...remove, memoryId: '' }] }, 'bad_input'],
    [{ changes: [{ ...suggestion, topics: ['made-up'] }] }, 'unknown_topic'],
    [{ changes: [{ ...suggestion, topics: ['home', 'home'] }] }, 'bad_input'],
    [{ changes: [{ ...suggestion, topics: [] }] }, 'bad_input'],
    [{ changes: [{ ...suggestion, topics: ['home', 'work', 'family', 'personal'] }] }, 'bad_input'],
    [{ changes: [{ ...suggestion, text: '123456789' }] }, 'too_short'],
    [{ changes: [{ ...suggestion, text: 'x'.repeat(301) }] }, 'too_long'],
    [{ changes: [{ ...suggestion, text: key }] }, 'looks_like_secret'],
    [{ changes: [suggestion], reason: key }, 'looks_like_secret'],
    [{ changes: [suggestion], reason: 'x'.repeat(121) }, 'too_long'],
  ];
  for (const [index, [input, refused]] of cases.entries()) {
    expect(propose(memory, input, `bad-${index}`)).toMatchObject({ refused });
  }
  expect(db.query('SELECT * FROM memory_card_items').all()).toEqual([]);
  expect(db.query('SELECT * FROM memory_undo').all()).toEqual([]);
  expect(JSON.stringify(db.query('SELECT result FROM memory_tool_results').all())).not.toContain(
    key,
  );
  expect(memory.view().items).toEqual([target]);
});

test('invalid Unicode in a proposal stores only the code and position', () => {
  using fixture = setup();
  const { memory, db, logs } = fixture;
  const text = 'My cat is called Biscuit\ud800';
  const invalidText = { refused: 'bad_input', detail: 'invalid_text', index: 0 } as const;
  const invalidReason = { refused: 'bad_input', detail: 'invalid_reason' } as const;
  expect(propose(memory, { changes: [{ ...suggestion, text }] }, 'invalid-text')).toEqual(
    invalidText,
  );
  expect(propose(memory, { changes: [suggestion], reason: text }, 'invalid-reason')).toEqual(
    invalidReason,
  );
  const results = db.query<{ result: string }, []>('SELECT result FROM memory_tool_results').all();
  expect(results.map(({ result }) => JSON.parse(result) as unknown)).toEqual([
    invalidText,
    invalidReason,
  ]);
  expect(logs.join('\n')).not.toContain('Biscuit');
});

test('proposal caps count open cards and items after merge expansion', () => {
  using fixture = setup();
  const { memory } = fixture;
  for (const call of ['one', 'two', 'three']) suggest(memory, { changes: [suggestion] }, call);
  expect(propose(memory, { changes: [suggestion] }, 'four')).toEqual({
    refused: 'too_many_open_cards',
  });
  expect(
    propose(
      memory,
      {
        changes: [
          {
            kind: 'change',
            memoryId: 'target',
            text: suggestion.text,
            merges: Array.from({ length: 20 }, (_, index) => `merged-${index}`),
          },
        ],
      },
      'oversized',
    ),
  ).toEqual({ refused: 'card_too_large' });
});

test('card edits are validated and decisions publish and persist without text', () => {
  using temp = tempDatabase();
  using fixture = setup({ path: temp.path });
  const { db, memory, deps } = fixture;
  const events: MemoryCard[] = [];
  memory.subscribe(FIRST, (event) => {
    expect(db.inTransaction).toBe(false);
    if ('card' in event) events.push(event.card);
  });
  const card = suggest(memory, { changes: [suggestion] });
  expect(events).toHaveLength(1);
  const [item] = card.items;
  if (!item) throw new Error('Expected a card item');
  const reopened = createMemoryService(deps);
  const decision = { revision: card.revision, accept: true };
  expect(reopened.decide(SECOND, card.id, decision)).toEqual({ refused: 'no_longer_exists' });
  expect(
    reopened.decide(FIRST, card.id, {
      ...decision,
      items: [{ itemId: item.itemId, include: true, text: 'sk-ant-TESTKEY' + 'a'.repeat(45) }],
    }),
  ).toEqual({ refused: 'looks_like_secret' });
  expect(
    memory.decide(FIRST, card.id, {
      ...decision,
      items: [
        {
          itemId: item.itemId,
          include: true,
          text: 'Prefers a short answer and a link.',
          topics: ['work'],
        },
      ],
    }),
  ).toMatchObject({
    ok: true,
    card: { status: 'accepted', items: [{ kind: 'add', itemId: item.itemId }] },
  });
  expect(events).toHaveLength(2);
  const accepted = events[1];
  if (!accepted) throw new Error('Expected a card event after acceptance');
  expect(accepted.items[0]?.text).toBeUndefined();
  expect(reopened.conversationState(FIRST).cards).toEqual([accepted]);
  expect(memory.view().items[0]).toMatchObject({
    text: 'Prefers a short answer and a link.',
    topics: ['work'],
    source: 'from Lisbon trip plan · edited by you',
  });
  expect(memory.decide(FIRST, card.id, decision)).toEqual({ conflict: true, card: accepted });
  expect(bytes(temp.path).includes(suggestion.text)).toBe(false);
  expect(bytes(temp.path + '-wal').includes(suggestion.text)).toBe(false);
});

test('stale tool versions force a card, and later edits and deletes require a fresh revision', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  settings.askFirst = false;
  const before = add(memory, 'Keeps a red bicycle in the garage.');
  show(memory, 'before');
  const middle = edit(memory, before, 'Keeps a blue bicycle in the garage.');
  const input = {
    changes: [{ kind: 'change', memoryId: before.id, text: 'Parks the bicycle in the shed.' }],
  } satisfies MemoryWriteInput;
  const card = suggest(memory, input);
  expect(card.items[0]).toMatchObject({ oldText: middle.text, memoryVersion: middle.version });
  const latest = edit(memory, middle, 'Keeps a green bicycle in the garage.', ['home']);
  const result = memory.decide(FIRST, card.id, { revision: card.revision, accept: true });
  expect(result).toMatchObject({
    conflict: true,
    card: {
      revision: card.revision + 1,
      items: [{ oldText: latest.text, memoryVersion: latest.version, topics: ['home'] }],
    },
  });
  expect(memory.decide(FIRST, card.id, { revision: card.revision, accept: true })).toEqual(result);
  expect(
    memory.decide(FIRST, card.id, { revision: card.revision + 1, accept: true }),
  ).toMatchObject({ ok: true });
  expect(memory.view().items[0]?.topics).toEqual(['home']);
  expect(
    propose(
      memory,
      {
        changes: [{ kind: 'change', memoryId: before.id, text: 'Now parks the bicycle outside.' }],
      },
      'own-change',
    ),
  ).toEqual({ saved: before.id });

  const open = suggest(memory, { ...input, askFirst: true }, 'to-delete');
  const current = memory.view().items[0];
  if (!current) throw new Error('Expected a saved memory');
  expect(forget(memory, current)).toEqual({ ok: true });
  expect(memory.decide(FIRST, open.id, { revision: open.revision, accept: true })).toMatchObject({
    conflict: true,
    card: { status: 'gone', revision: open.revision + 1 },
  });
  expect(memory.conversationState(FIRST).cards.at(-1)?.items[0]?.oldText).toBeUndefined();
});

test('memory off disables card decisions until it is turned back on', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  const card = suggest(memory, { changes: [suggestion] });
  const choice = { revision: card.revision, accept: true };
  settings.enabled = false;
  expect(memory.decide(FIRST, card.id, choice)).toEqual({ refused: 'memory_off' });
  expect(memory.conversationState(FIRST).cards[0]).toEqual(card);
  settings.enabled = true;
  expect(memory.decide(FIRST, card.id, choice)).toMatchObject({ ok: true });
});

test('competing cards touching one memory refresh the losing card', () => {
  using fixture = setup();
  const { memory, deps } = fixture;
  const secondService = createMemoryService(deps);
  const item = add(memory, 'Likes to travel on early trains.');
  show(memory, 'before');
  const cards = ['Likes to travel on early boats.', 'Likes to travel on early buses.'].map(
    (text, index) =>
      suggest(memory, { changes: [{ kind: 'change', memoryId: item.id, text }] }, `call-${index}`),
  );
  const [first, second] = cards;
  if (!first || !second) throw new Error('Expected two cards');
  expect(memory.decide(FIRST, first.id, { revision: first.revision, accept: true })).toMatchObject({
    ok: true,
  });
  expect(
    secondService.decide(FIRST, second.id, { revision: second.revision, accept: true }),
  ).toMatchObject({ conflict: true, card: { items: [{ oldText: first.items[0]?.text }] } });
});

test('tidy-up preview and Review each use projected tokens and apply atomically', () => {
  using fixture = setup();
  const { memory, settings, windows } = fixture;
  settings.askFirst = false;
  const long = add(memory, 'Keeps paper sketches in the cabinet. '.repeat(7));
  const keep = add(memory, 'Likes to keep reference books nearby.');
  show(memory, 'before');
  const before = memory.view();
  const cap = memory.usage().tokens;
  windows.set(DEFAULT, cap * 20);
  const input = { changes: [suggestion] };
  const full = propose(memory, input);
  expect(full).toMatchObject({ refused: 'memory_full', limit: cap });
  if (!('wouldUse' in full)) throw new Error('Expected projected token usage');
  expect(full.wouldUse).toBeGreaterThan(cap);
  expect(memory.conversationState(FIRST).cards).toEqual([]);
  const card = suggest(
    memory,
    {
      changes: [
        {
          kind: 'change',
          text: 'Stores paper sketches at home.',
          memoryId: keep.id,
          merges: [long.id],
        },
        suggestion,
      ],
      makesRoomFor: 1,
    },
    'tidy-up',
  );
  const mergedItem = card.items.find(({ memoryId }) => memoryId === long.id);
  if (!mergedItem) throw new Error('Expected a merged item');
  const decision = { revision: card.revision, accept: true };
  expect(
    memory.decide(FIRST, card.id, {
      ...decision,
      items: [{ itemId: mergedItem.itemId, include: false }],
    }),
  ).toEqual({ refused: 'still_too_full' });
  expect(memory.view()).toEqual(before);
  expect(memory.decide(FIRST, card.id, decision)).toMatchObject({ ok: true });
  expect(
    memory
      .view()
      .items.map(({ text }) => text)
      .sort(),
  ).toEqual(['Stores paper sketches at home.', suggestion.text].sort());
  expect(propose(memory, input)).toEqual(full);
});

test('a tidy-up that reduces an over-limit list can keep an unticked merged memory', () => {
  using fixture = setup();
  const { memory, windows } = fixture;
  const first = add(memory, 'Keeps paper sketches in the cabinet. '.repeat(7));
  const second = add(memory, 'Stores watercolour sketches in the hall. '.repeat(5));
  show(memory, 'before');
  windows.set(DEFAULT, 20 * 20);
  const card = suggest(memory, {
    changes: [
      {
        kind: 'change',
        text: 'Stores paper sketches at home.',
        memoryId: first.id,
        merges: [second.id],
      },
    ],
  });
  const merged = card.items.find(({ memoryId }) => memoryId === second.id);
  if (!merged) throw new Error('Expected a merged item');
  expect(
    memory.decide(FIRST, card.id, {
      revision: card.revision,
      accept: true,
      items: [{ itemId: merged.itemId, include: false }],
    }),
  ).toMatchObject({ ok: true });
  expect(memory.view().items).toContainEqual(second);
  const usage = memory.usage();
  expect(usage.tokens).toBeGreaterThan(usage.limitTokens);
});

test('legacy declined and edited card outcomes are text-free and stable on retries', () => {
  using temp = tempDatabase();
  using first = setup({ path: temp.path });
  const { db, memory } = first;
  show(memory, 'previous');
  const marker = 'Alex wondered whether to save the weekend habit.';
  const rejected = suggest(memory, { changes: [{ ...suggestion, text: marker }] }, 'decline');
  expect(
    memory.decide(FIRST, rejected.id, { revision: rejected.revision, accept: false }),
  ).toMatchObject({ ok: true, card: { status: 'declined' } });
  expect(bytes(temp.path).includes(marker)).toBe(false);
  expect(bytes(temp.path + '-wal').includes(marker)).toBe(false);
  const card = suggest(memory, { changes: [suggestion] }, 'edit');
  const item = card.items[0];
  if (!item) throw new Error('Expected a card item');
  expect(
    memory.decide(FIRST, card.id, {
      revision: card.revision,
      accept: true,
      items: [
        { itemId: item.itemId, include: true, text: 'Prefers to read answers with examples.' },
      ],
    }),
  ).toMatchObject({ ok: true });
  db.run('UPDATE memory_cards SET outcome_noted_request = NULL'); // Pre-MEM-4 outcomes.
  expect(show(memory, 'other', SECOND).changes).toBeUndefined();
  expect(show(memory, 'previous').changes).toBeUndefined();
  const next = show(memory, 'next').changes;
  expect(next).toContain('declined a memory you suggested here');
  expect(next).toContain('accepted a memory suggestion here with edits');
  expect(next).not.toContain(marker);
  expect(next).not.toContain('Prefers to read answers');
  expect(db.query('SELECT outcome_noted_request FROM memory_cards ORDER BY rowid').all()).toEqual([
    { outcome_noted_request: 'next' },
    { outcome_noted_request: 'next' },
  ]);
  const reopened = createMemoryService(first.deps);
  expect(show(reopened, 'next').changes).toBe(next);
  expect(show(reopened, 'later').changes).toBeUndefined();
});

test('Undo of an add erases it and tells its conversation on the next person message', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  settings.askFirst = false;
  show(memory, 'before');
  const saved = automaticAdd(memory);
  const id = undoId(memory);
  fixture.time('2026-11-30T12:00:29.999Z');
  expect(memory.undo(id)).toEqual({ ok: true });
  expect(memory.undo(id)).toEqual({ refused: 'no_longer_exists' });
  expect(memory.view().items).toEqual([]);
  expect(autoLine(memory)).toMatchObject({ action: 'add', state: 'undone' });
  expect(autoLine(memory).text).toBeUndefined();
  expect(show(memory, 'before').changes).toBeUndefined();
  const next = show(memory, 'next').changes;
  expect(next).toContain('Forgotten: [' + saved.id + ']');
  expect(next).not.toContain(saved.text);
  expect(show(memory, 'next').changes).toBe(next);
  expect(show(memory, 'later').changes).toBeUndefined();
});

test('Undo of a change restores its previous content and refuses after a later edit', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  settings.askFirst = false;
  const original = add(memory, 'Prefers to travel by train.', ['interests', 'personal']);
  show(memory, 'before');
  const change = {
    kind: 'change',
    memoryId: original.id,
    text: 'Prefers to travel by ferry.',
    topics: ['preferences'],
  } as const;
  const input = { changes: [{ ...change, topics: [...change.topics] }] };
  expect(propose(memory, input)).toEqual({ saved: original.id });
  expect(autoLine(memory)).toMatchObject({ action: 'change', text: change.text });
  expect(memory.undo(undoId(memory))).toEqual({ ok: true });
  const restored = memory.view().items[0];
  expect(restored).toMatchObject({ ...original, version: original.version + 2 });
  show(memory, 'after-undo');
  expect(propose(memory, input, 'second')).toEqual({ saved: original.id });
  const secondUndo = undoId(memory, 'second');
  const current = memory.view().items[0];
  if (!current) throw new Error('Expected a memory to remain');
  const updated = edit(memory, current, 'Prefers to travel by tram.');
  expect(memory.undo(secondUndo)).toEqual({ refused: 'no_longer_exists' });
  expect(memory.view().items).toEqual([updated]);
});

test('Undo of a forget restores source and approval dates with a new version', () => {
  using fixture = setup();
  const { db, memory, settings } = fixture;
  const card = suggest(memory, { changes: [suggestion] }, 'add-with-card');
  expect(memory.decide(FIRST, card.id, { revision: card.revision, accept: true })).toMatchObject({
    ok: true,
  });
  const original = db.query('SELECT * FROM memories').get();
  const saved = memory.view().items[0];
  if (!saved) throw new Error('Expected a memory to remain');
  const input = { changes: [{ kind: 'forget', memoryId: saved.id }] } satisfies MemoryWriteInput;
  const olderCard = suggest(memory, input, 'older-forget');
  settings.askFirst = false;
  fixture.time(LATER);
  expect(propose(memory, input)).toEqual({ saved: saved.id });
  expect(memory.view().items).toEqual([]);
  expect(autoLine(memory)).toMatchObject({ action: 'forget', text: saved.text });
  expect(memory.undo(undoId(memory))).toEqual({ ok: true });
  expect(db.query('SELECT * FROM memories').get()).toMatchObject({
    ...(original as Record<string, unknown>),
    last_revision: 3,
    version: saved.version + 1,
    updated_at: LATER,
  });
  expect(memory.view().items[0]?.topics).toEqual(saved.topics);
  expect(
    memory.decide(FIRST, olderCard.id, { revision: olderCard.revision, accept: true }),
  ).toMatchObject({ conflict: true });
  show(memory, 'before-second-forget');
  expect(propose(memory, input, 'second-forget')).toEqual({ saved: saved.id });
  const secondUndo = undoId(memory, 'second-forget');
  memory.forgetAll('forget');
  expect(memory.undo(secondUndo)).toEqual({ refused: 'no_longer_exists' });
});

test('Undo refuses at the exact deadline and the timer erases forgotten text', () => {
  using temp = tempDatabase();
  using fixture = setup({ path: temp.path });
  const { db, memory, settings } = fixture;
  const pending = spyOn(globalThis, 'setTimeout');
  try {
    settings.askFirst = false;
    const saved = add(memory, 'Stores the only paper copy in a drawer.');
    show(memory, 'before');
    const input = { changes: [{ kind: 'forget', memoryId: saved.id }] } satisfies MemoryWriteInput;
    expect(propose(memory, input)).toEqual({ saved: saved.id });
    const id = undoId(memory);
    expect(
      bytes(temp.path).includes(saved.text) || bytes(temp.path + '-wal').includes(saved.text),
    ).toBe(true);
    const callback = pending.mock.calls.find(([, delay]) => delay === 30_000)?.[0];
    if (typeof callback !== 'function')
      throw new Error('Expected the service to schedule the expiry');
    fixture.time('2026-11-30T12:00:30.000Z');
    expect(autoLine(memory).undoId).toBeUndefined();
    const events: MemoryLine[] = [];
    memory.subscribe(FIRST, (event) => {
      if ('line' in event) events.push(event.line);
    });
    callback();
    expect(events.at(-1)).toMatchObject({ action: 'forget', state: 'expired' });
    expect(db.query('SELECT * FROM memory_undo').all()).toEqual([]);
    expect(autoLine(memory).text).toBeUndefined();
    expect(memory.undo(id)).toEqual({ refused: 'no_longer_exists' });
    expect(bytes(temp.path).includes(saved.text)).toBe(false);
    expect(bytes(temp.path + '-wal').includes(saved.text)).toBe(false);
  } finally {
    pending.mockRestore();
  }
});

test('startup sweep expires overdue Undo and a quick restart can still undo', () => {
  using temp = tempDatabase();
  let id: string;
  {
    using first = setup({ path: temp.path });
    first.settings.askFirst = false;
    automaticAdd(first.memory);
    id = undoId(first.memory);
  }
  {
    using second = setup({ path: temp.path });
    second.time(LATER);
    second.memory.sweep(new Date(LATER));
    expect(second.memory.undo(id)).toEqual({ ok: true });
    second.settings.askFirst = false;
    automaticAdd(second.memory, 'another');
    id = undoId(second.memory, 'another');
  }
  using third = setup({ path: temp.path });
  const future = '2026-11-30T12:00:31.000Z';
  third.time(future);
  third.memory.sweep(new Date(future));
  expect(third.db.query('SELECT * FROM memory_undo').all()).toEqual([]);
  expect(autoLine(third.memory, 'another')).toMatchObject({ state: 'expired', action: 'add' });
  expect(third.memory.undo(id)).toEqual({ refused: 'no_longer_exists' });
  expect(third.memory.view().items[0]?.text).toBe(suggestion.text);
});

test('editing and forgetting on the page republish automatic lines after the Undo window', () => {
  using temp = tempDatabase();
  using fixture = setup({ path: temp.path });
  const { memory, settings } = fixture;
  settings.askFirst = false;
  const saved = automaticAdd(memory);
  const future = '2026-11-30T12:00:31.000Z';
  fixture.time(future);
  memory.sweep(new Date(future));
  const events: MemoryLine[] = [];
  memory.subscribe(FIRST, (event) => {
    if ('line' in event) events.push(event.line);
  });
  const changed = edit(memory, saved, 'Prefers answers with plain language.');
  expect(events.at(-1)).toMatchObject({ action: 'add', text: changed.text, state: 'expired' });
  expect(forget(memory, changed)).toEqual({ ok: true });
  expect(events).toHaveLength(2);
  expect(events.at(-1)).toEqual(autoLine(memory));
  expect(events.at(-1)).not.toHaveProperty('text');
  for (const text of [saved.text, changed.text]) {
    expect(bytes(temp.path).includes(text)).toBe(false);
    expect(bytes(temp.path + '-wal').includes(text)).toBe(false);
  }
});

test('Forget everything closes open cards and removes pending Undo text in every conversation', () => {
  using fixture = setup();
  const { db, memory, settings } = fixture;
  const card = suggest(memory, { changes: [suggestion] });
  const saved = add(memory, 'Keeps the postal receipts in a drawer.');
  show(memory, 'before', SECOND);
  settings.askFirst = false;
  expect(
    propose(memory, { changes: [{ kind: 'forget', memoryId: saved.id }] }, 'forget', SECOND),
  ).toEqual({ saved: saved.id });
  const events: unknown[] = [];
  memory.subscribe(FIRST, (event) => events.push(event));
  memory.subscribe(SECOND, (event) => events.push(event));
  memory.forgetAll('forget');
  expect(events).toMatchObject([
    { card: { id: card.id, status: 'closed' } },
    { line: { action: 'forget', state: 'expired' } },
  ]);
  expect(events).toEqual([
    { card: memory.conversationState(FIRST).cards[0] },
    { line: memory.conversationState(SECOND).lines[0] },
  ]);
  expect(JSON.stringify(events)).not.toContain(saved.text);
  expect(JSON.stringify(events)).not.toContain(suggestion.text);
  expect(db.query('SELECT * FROM memory_undo').all()).toEqual([]);
});

test('conversation deletion refuses proposals, decisions, and Undo before cleanup runs', () => {
  using fixture = setup();
  const { db, memory, settings, titles } = fixture;
  settings.askFirst = false;
  const saved = automaticAdd(memory);
  const undo = undoId(memory);
  settings.askFirst = true;
  const card = suggest(
    memory,
    { changes: [{ ...suggestion, text: 'Prefers paper notebooks.' }] },
    'card',
  );
  titles.delete(FIRST);
  expect(memory.decide(FIRST, card.id, { revision: card.revision, accept: true })).toEqual({
    refused: 'conversation_gone',
  });
  expect(memory.undo(undo)).toEqual({ refused: 'conversation_gone' });
  expect(propose(memory, { changes: [] })).toEqual({ refused: 'conversation_gone' });
  memory.forgetConversation(FIRST);
  memory.forgetConversation(FIRST);
  for (const table of [
    'memory_cards',
    'memory_card_items',
    'memory_undo',
    'memory_lines',
    'memory_tool_results',
  ])
    expect(db.query('SELECT * FROM ' + table).all()).toEqual([]);
  expect(memory.view().items).toMatchObject([
    { id: saved.id, source: 'saved by Alex · from a deleted conversation' },
  ]);
});

test('a failed tool-result write rolls back the save and Undo before a clean retry', () => {
  using fixture = setup();
  const { db, memory, settings, logs } = fixture;
  settings.askFirst = false;
  const events: unknown[] = [];
  memory.subscribe(FIRST, (event) => events.push(event));
  memory.onChange((view) => events.push(view));
  db.run(`
    CREATE TRIGGER reject_tool_result BEFORE INSERT ON memory_tool_results
    BEGIN SELECT RAISE(ABORT, 'Private text from a failed write'); END;
  `);
  expect(() => propose(memory, { changes: [suggestion] })).toThrow('memory_write_failed');
  expect(memory.view()).toEqual({ revision: 0, items: [] });
  expect(db.query('SELECT * FROM memory_undo').all()).toEqual([]);
  expect(db.query('SELECT * FROM memory_tool_results').all()).toEqual([]);
  expect(events).toEqual([]);
  expect(logs).toEqual([]);
  db.run('DROP TRIGGER reject_tool_result');
  expect(propose(memory, { changes: [suggestion] })).toHaveProperty('saved');
  expect(events).toHaveLength(2);
});

test('a single card refuses when the limit drops between proposal and acceptance', () => {
  using fixture = setup();
  const { memory, windows } = fixture;
  const card = suggest(memory, { changes: [suggestion] });
  const decision = { revision: card.revision, accept: true };
  windows.set(DEFAULT, 20 * 20);
  expect(memory.decide(FIRST, card.id, decision)).toEqual({ refused: 'memory_full' });
  expect(memory.view().items).toEqual([]);
  expect(memory.conversationState(FIRST).cards).toEqual([card]);
});

test('Undo restores an exact write even if the restored list now exceeds the limit', () => {
  using fixture = setup();
  const { memory, settings, windows } = fixture;
  settings.askFirst = false;
  const saved = add(memory, 'Keeps the only copy of the calendar in a drawer.');
  show(memory, 'before');
  expect(propose(memory, { changes: [{ kind: 'forget', memoryId: saved.id }] })).toEqual({
    saved: saved.id,
  });
  const id = undoId(memory);
  windows.set(DEFAULT, 20 * 20);
  expect(memory.undo(id)).toEqual({ ok: true });
  expect(memory.view().items[0]).toMatchObject({ id: saved.id, text: saved.text });
  const usage = memory.usage();
  expect(usage.tokens).toBeGreaterThan(usage.limitTokens);
});

test('two ordinary additions give exactly one tidy-up card with automatic saves enabled', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  settings.askFirst = false;
  const card = suggest(memory, {
    changes: [suggestion, { ...suggestion, text: 'Likes to start work after breakfast.' }],
  });
  expect(card).toMatchObject({ kind: 'tidy-up', items: [{ kind: 'add' }, { kind: 'add' }] });
  expect(memory.conversationState(FIRST)).toEqual({ cards: [card], lines: [] });
  expect(memory.view()).toEqual({ revision: 0, items: [] });
});

test('a single ordinary merge gives exactly one tidy-up card with automatic saves enabled', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  settings.askFirst = false;
  const first = add(memory, 'Keeps the paper sketches in the hall.');
  const second = add(memory, 'Keeps the paper diagrams in the hall.');
  show(memory, 'seen');
  const before = memory.view();
  const card = suggest(memory, {
    changes: [
      {
        kind: 'change',
        memoryId: first.id,
        merges: [second.id],
        text: 'Stores sketches and diagrams in the hall.',
      },
    ],
  });
  expect(card).toMatchObject({
    kind: 'tidy-up',
    items: [
      { kind: 'change', memoryId: first.id, mergedFrom: [second.id] },
      { kind: 'forget', memoryId: second.id },
    ],
  });
  expect(memory.conversationState(FIRST)).toEqual({ cards: [card], lines: [] });
  expect(memory.view()).toEqual(before);
});

test('a real memory ID is unknown to a conversation that has never seen it', () => {
  using fixture = setup();
  const { memory, settings } = fixture;
  settings.askFirst = false;
  const item = automaticAdd(memory);
  const before = memory.view();
  expect(
    propose(memory, { changes: [{ kind: 'forget', memoryId: item.id }] }, 'unknown', SECOND),
  ).toEqual({ refused: 'unknown_memory' });
  expect(
    propose(
      memory,
      { changes: [{ kind: 'change', memoryId: item.id, text: item.text }] },
      'unknown-unchanged',
      SECOND,
    ),
  ).toEqual({ refused: 'unknown_memory' });
  expect(memory.conversationState(SECOND)).toEqual({ cards: [], lines: [] });
  expect(memory.view()).toEqual(before);
});

test('a card-creating tool call replays after restart with memory off and emits no event', () => {
  using temp = tempDatabase();
  let card: MemoryCard;
  {
    using first = setup({ path: temp.path });
    card = suggest(first.memory, { changes: [suggestion] });
  }
  using second = setup({ path: temp.path });
  const { memory, settings } = second;
  settings.enabled = false;
  const events: unknown[] = [];
  memory.subscribe(FIRST, (event) => events.push(event));
  expect(propose(memory, { changes: [] })).toEqual({ cardId: card.id });
  expect(memory.conversationState(FIRST)).toEqual({ cards: [card], lines: [] });
  expect(events).toEqual([]);
});

test('a stale expanded merge target refreshes the whole card without applying any item', () => {
  using fixture = setup();
  const { memory } = fixture;
  const first = add(memory, 'Keeps the paper sketches in the hall.');
  const second = add(memory, 'Keeps the paper diagrams in the hall.');
  show(memory, 'seen');
  const card = suggest(memory, {
    changes: [
      {
        kind: 'change',
        memoryId: first.id,
        merges: [second.id],
        text: 'Stores drawings in the hall.',
      },
      suggestion,
    ],
  });
  const updated = edit(memory, second, 'Keeps paper diagrams in the garage.');
  const before = memory.view();
  const decision = { revision: card.revision, accept: true };
  expect(memory.decide(FIRST, card.id, decision)).toMatchObject({
    conflict: true,
    card: {
      revision: card.revision + 1,
      items: [
        { memoryId: first.id, memoryVersion: first.version },
        { memoryId: second.id, memoryVersion: updated.version, oldText: updated.text },
        { kind: 'add', text: suggestion.text },
      ],
    },
  });
  expect(memory.view()).toEqual(before);
  expect(memory.decide(FIRST, card.id, decision)).toMatchObject({ conflict: true });
  expect(memory.view()).toEqual(before);
  expect(memory.decide(FIRST, card.id, { ...decision, revision: card.revision + 1 })).toMatchObject(
    { ok: true },
  );
});

test('a failed second tidy-up write rolls back the first item, revision, and events', () => {
  using fixture = setup();
  const { db, memory } = fixture;
  const first = add(memory, 'Keeps the paper sketches in the hall.');
  show(memory, 'seen');
  const card = suggest(memory, {
    changes: [
      { kind: 'change', memoryId: first.id, text: 'Stores drawings in the hall.' },
      { ...suggestion, topics: ['home'] },
    ],
  });
  const before = memory.view();
  const events: unknown[] = [];
  memory.onChange((view) => events.push(view));
  memory.subscribe(FIRST, (event) => events.push(event));
  db.run(`
    CREATE TRIGGER reject_second_card_write BEFORE INSERT ON memory_topics
    WHEN NEW.topic_id = 'home'
    BEGIN SELECT RAISE(ABORT, 'test transaction failure'); END;
  `);
  expect(() => memory.decide(FIRST, card.id, { revision: card.revision, accept: true })).toThrow(
    'memory_write_failed',
  );
  expect(memory.view()).toEqual(before);
  expect(memory.conversationState(FIRST).cards).toEqual([card]);
  expect(events).toEqual([]);
});

test.each(['add', 'change', 'forget'] as const)(
  'Undo refuses an unswept %s at exactly 30 seconds',
  (action) => {
    using fixture = setup();
    const { db, memory, settings } = fixture;
    settings.askFirst = false;
    if (action === 'add') automaticAdd(memory);
    else {
      const before = add(memory, 'Keeps the paper sketches in the hall.');
      show(memory, 'seen');
      const change =
        action === 'forget'
          ? { kind: action, memoryId: before.id }
          : { kind: action, memoryId: before.id, text: 'Stores drawings in the hall.' };
      expect(propose(memory, { changes: [change] })).toEqual({ saved: before.id });
    }
    const id = undoId(memory);
    const before = memory.view();
    fixture.time('2026-11-30T12:00:30.000Z');
    expect(db.query('SELECT id FROM memory_undo').get()).toEqual({ id });
    expect(memory.undo(id)).toEqual({ refused: 'no_longer_exists' });
    expect(memory.view()).toEqual(before);
  },
);

test.each(['page', 'forget-all', 'card', 'automatic', 'undo-add'] as const)(
  'forget via %s closes a target card in another conversation',
  (method) => {
    using fixture = setup();
    const { memory, settings } = fixture;
    settings.askFirst = method !== 'undo-add';
    const saved =
      method === 'undo-add'
        ? automaticAdd(memory)
        : add(memory, 'Keeps the paper sketches in the hall.');
    settings.askFirst = true;
    show(memory, 'first-seen');
    show(memory, 'second-seen', SECOND);

    const created = propose(
      memory,
      {
        changes: [{ kind: 'change', memoryId: saved.id, text: saved.text, topics: ['work'] }],
      },
      'change',
      SECOND,
    );
    if (!('cardId' in created)) throw new Error('Expected an open card');
    const card = memory.conversationState(SECOND).cards[0];
    if (!card) throw new Error('Expected the proposed card');
    const events: MemoryCard[] = [];
    memory.subscribe(SECOND, (event) => {
      if ('card' in event) events.push(event.card);
    });
    const forgetInput = {
      changes: [{ kind: 'forget', memoryId: saved.id }],
    } satisfies MemoryWriteInput;
    switch (method) {
      case 'page':
        expect(forget(memory, saved)).toEqual({ ok: true });
        break;
      case 'forget-all':
        memory.forgetAll('forget');
        break;
      case 'card': {
        const forgetCard = suggest(memory, forgetInput);
        expect(
          memory.decide(FIRST, forgetCard.id, { revision: forgetCard.revision, accept: true }),
        ).toMatchObject({ ok: true, card: { status: 'accepted' } });
        break;
      }
      case 'automatic':
        settings.askFirst = false;
        expect(propose(memory, forgetInput)).toEqual({ saved: saved.id });
        break;
      case 'undo-add':
        expect(memory.undo(undoId(memory))).toEqual({ ok: true });
        break;
    }
    const gone = events[0];
    expect(events).toHaveLength(1);
    expect(gone).toMatchObject({ id: created.cardId, status: 'gone', revision: card.revision + 1 });
    expect(memory.conversationState(SECOND).cards).toEqual(events);
    expect(memory.decide(SECOND, card.id, { revision: card.revision, accept: true })).toMatchObject(
      { conflict: true, card: { status: 'gone' } },
    );
    expect(
      memory.decide(SECOND, card.id, { revision: card.revision + 1, accept: true }),
    ).toMatchObject({ conflict: true, card: { status: 'gone' } });
    expect(memory.view().items).toEqual([]);
  },
);

test('topic-only edits count in card outcomes and preserve the wording-based source label', () => {
  using fixture = setup();
  const { memory, db } = fixture;
  const card = suggest(memory, { changes: [suggestion] });
  const item = card.items[0];
  if (!item) throw new Error('Expected a card item');
  expect(
    memory.decide(FIRST, card.id, {
      revision: card.revision,
      accept: true,
      items: [{ itemId: item.itemId, include: true, topics: ['work'] }],
    }),
  ).toMatchObject({ ok: true });
  expect(memory.view().items[0]).toMatchObject({
    text: suggestion.text,
    topics: ['work'],
    source: 'from Lisbon trip plan',
  });
  expect(db.query('SELECT edited FROM memory_cards').get()).toEqual({ edited: 1 });
});

test('normalized duplicates in one tidy-up are refused at proposal and decision time', () => {
  using fixture = setup();
  const { memory } = fixture;
  const duplicate = '  Prefers to read\tSHORT replies.  ';
  expect(propose(memory, { changes: [suggestion, { ...suggestion, text: duplicate }] })).toEqual({
    refused: 'bad_input',
    detail: 'duplicate_adds',
  });
  const card = suggest(
    memory,
    {
      changes: [suggestion, { ...suggestion, text: 'Keeps the paper sketches in the hall.' }],
    },
    'review',
  );
  const second = card.items[1];
  if (!second) throw new Error('Expected the second card item');
  expect(
    memory.decide(FIRST, card.id, {
      revision: card.revision,
      accept: true,
      items: [{ itemId: second.itemId, include: true, text: duplicate }],
    }),
  ).toEqual({ refused: 'bad_input' });
  expect(memory.view()).toEqual({ revision: 0, items: [] });
  expect(memory.conversationState(FIRST).cards).toEqual([card]);
});

test('legacy card outcomes over the change-note budget are summarized once and on retry', () => {
  using fixture = setup({ limits: { maxTokens: 200 } });
  const { memory } = fixture;
  show(memory, 'before');
  for (let index = 0; index < 5; index++) {
    const card = suggest(memory, { changes: [suggestion] }, `card-${index}`);
    expect(memory.decide(FIRST, card.id, { revision: card.revision, accept: false })).toMatchObject(
      { ok: true },
    );
  }
  fixture.db.run('UPDATE memory_cards SET outcome_noted_request = NULL'); // Pre-MEM-4 outcomes.
  const changes = show(memory, 'next').changes;
  expect(changes).toContain('declined 5');
  expect(changes).not.toContain('declined a memory you suggested');
  expect(estimateTokens(changes ?? '')).toBeLessThanOrEqual(50);
  expect(show(memory, 'next').changes).toBe(changes);
  expect(show(memory, 'after').changes).toBeUndefined();
});
