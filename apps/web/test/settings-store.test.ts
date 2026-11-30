import { expect, test } from 'bun:test';
import { DEFAULT_MEMORY_LIMITS, type AppSettings } from '@alexagent/protocol';
import { ListStore, SettingsStore } from '../src/state/stores.ts';

const settings = (limit: number): AppSettings => ({
  models: ['scripted/scripted-1'],
  defaultModel: 'scripted/scripted-1',
  webSearch: false,
  webSearchReady: false,
  agentName: 'Alex',
  yourName: null,
  aboutYou: null,
  howToWork: null,
  memory: { enabled: true, askFirst: true },
  memoryLimits: { ...DEFAULT_MEMORY_LIMITS },
  memoryLimitsSetByEnvironment: [],
  budget: { conversationCapUsd: limit, dailyCapUsd: 5, todayUsd: 0 },
  setByEnvironment: [],
  version: '0.1.0',
});

test('an SSE reconnect fetches the new launch limits without reloading the page', async () => {
  let limit = 2;
  const store = new SettingsStore(() => Promise.resolve(settings(limit)));
  const source = { onopen: null, onerror: null, onmessage: null } as unknown as EventSource;
  const list = new ListStore(
    () => void store.refresh(),
    () => source,
  );
  list.start();
  const updated = () =>
    new Promise<void>((resolve) => {
      const stop = store.subscribe(() => {
        stop();
        resolve();
      });
    });
  let ready = updated();
  source.onopen?.call(source, new Event('open'));
  await ready;
  expect(store.get()?.budget.conversationCapUsd).toBe(2);
  source.onerror?.call(source, new Event('error'));
  limit = 0.0005;
  ready = updated();
  source.onopen?.call(source, new Event('open'));
  await ready;
  expect(list.get().online).toBe(true);
  expect(store.get()?.budget.conversationCapUsd).toBe(0.0005);
});

test('a slow settings response from the old connection cannot replace the new launch settings', async () => {
  let finish: (s: AppSettings) => void = () => undefined;
  let calls = 0;
  const store = new SettingsStore(() =>
    ++calls === 1
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(settings(0.01)),
  );
  const old = store.refresh();
  await store.refresh();
  finish(settings(2));
  await old;
  expect(store.get()?.budget.conversationCapUsd).toBe(0.01);
});

test('an older settings GET cannot replace a confirmed save', async () => {
  const old = Promise.withResolvers<AppSettings>();
  const saved = { ...settings(2), howToWork: 'Use headings.' };
  const newer = { ...saved, budget: { ...saved.budget, todayUsd: 1 } };
  let calls = 0;
  const store = new SettingsStore(() => (++calls === 1 ? old.promise : Promise.resolve(newer)));

  const priorRefresh = store.refresh();
  store.beginWrite()(saved);
  expect(store.get()).toBe(saved);
  old.resolve(settings(2));
  await priorRefresh;
  expect(store.get()).toBe(saved);
  await store.refresh();
  expect(store.get()).toBe(newer);
});

test('an overlapping read is dropped even when the queued write fails first', async () => {
  const first = Promise.withResolvers<AppSettings>();
  const before = settings(2);
  const store = new SettingsStore(() => first.promise);

  const finish = store.beginWrite();
  const read = store.refresh();
  finish();
  first.resolve(before);
  await read;
  expect(store.get()).toBeUndefined();
});

test('only a Memory GET started after a settings write can supersede its switch values', () => {
  const store = new SettingsStore();
  const earlier = store.beginMemoryRead();
  const finish = store.beginWrite();
  const overlapping = store.beginMemoryRead();
  const saved = { ...settings(2), memory: { enabled: false, askFirst: false } };
  finish(saved);
  earlier({ enabled: true, askFirst: true });
  overlapping({ enabled: true, askFirst: true });
  expect(store.get()).toBe(saved);

  const current = store.beginMemoryRead();
  current({ enabled: false, askFirst: true });
  expect(store.get()).toEqual({ ...saved, memory: { enabled: false, askFirst: true } });
});

test('a late full settings GET fills in other settings without replacing newer Memory values', async () => {
  const earlier = Promise.withResolvers<AppSettings>();
  let calls = 0;
  const store = new SettingsStore(() =>
    ++calls === 1 ? earlier.promise : Promise.resolve(settings(3)),
  );
  const full = store.refresh();
  const firstMemory = store.beginMemoryRead();
  const latestMemory = store.beginMemoryRead();
  latestMemory({ enabled: false, askFirst: false });
  firstMemory({ enabled: true, askFirst: true });
  earlier.resolve(settings(2));
  await full;
  expect(store.get()).toEqual({ ...settings(2), memory: { enabled: false, askFirst: false } });

  const beforeLatestFull = store.beginMemoryRead();
  await store.refresh();
  beforeLatestFull({ enabled: false, askFirst: false });
  expect(store.get()).toEqual(settings(3));
});

test('Settings supplies missing memory fields on both reads and saves', async () => {
  const {
    aboutYou: _about,
    howToWork: _work,
    memory: _memory,
    memoryLimits: _limits,
    memoryLimitsSetByEnvironment: _locks,
    ...legacy
  } = settings(2);
  const store = new SettingsStore(() => Promise.resolve(legacy));
  await store.refresh();
  expect(store.get()).toEqual(settings(2));

  store.beginWrite()({ ...legacy, webSearch: true, memoryLimitsSetByEnvironment: ['maxTokens'] });
  expect(store.get()).toEqual({
    ...settings(2),
    webSearch: true,
    memoryLimitsSetByEnvironment: ['maxTokens'],
  });
});
