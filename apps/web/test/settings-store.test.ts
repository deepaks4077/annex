import { expect, test } from 'bun:test';
import type { AppSettings } from '@alexagent/protocol';
import { ListStore, SettingsStore } from '../src/state/stores.ts';

const settings = (limit: number): AppSettings => ({
  models: ['scripted/scripted-1'],
  defaultModel: 'scripted/scripted-1',
  webSearch: false,
  webSearchReady: false,
  agentName: 'Alex',
  yourName: null,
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
