import { afterEach, expect, spyOn } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DecideResult, MemoryCard } from '@alexagent/protocol';
import { formatWithOptions } from 'node:util';
import {
  closeMemoryApps,
  memoryCards,
  memoryHttp,
  memoryRun,
  say,
  sendAndIdle,
  startMemoryApp,
} from './memory-test-app.ts';
import {
  addMemory,
  cardPath,
  clock,
  decide,
  memoryCall,
  nextAuto,
  nextCard,
  proposeOnce,
  rows,
  undoPath,
} from './memory-write-fixture.ts';
import { modelReply, modelWire, REAL_MODEL, wireUsers } from './memory-wire-fixture.ts';

afterEach(closeMemoryApps);

const BISCUIT = 'My cat is called Biscuit';

type App = Awaited<ReturnType<typeof startMemoryApp>>;
type Route = readonly [method: string, path: string, body?: unknown];

async function expectAccessChecks(app: App, routes: Route[]) {
  for (const [method, path, body] of routes) {
    const unsigned = await app.request(method, path, body, { signedIn: false });
    expect(unsigned.status).toBe(401);
    expect(await unsigned.text()).not.toContain('Biscuit');

    const wrongOrigin = await app.request(method, path, body, { origin: 'http://example.invalid' });
    expect(wrongOrigin.status).toBe(403);
    if (method === 'GET') {
      expect((await app.request(method, path, body, { origin: null })).status).toBe(200);
    } else {
      const missingOrigin = await app.request(method, path, body, { origin: null });
      expect(missingOrigin.status).toBe(403);
    }
  }
}

// “Every memory route” (MEM-2).
memoryHttp(
  'the memory list, page mutations and settings enforce sign-in and same origin',
  async () => {
    const app = await startMemoryApp();
    const memory = await app.add(BISCUIT, ['family']);
    const path = '/api/memory/' + encodeURIComponent(memory.id);
    const before = await app.view();
    await expectAccessChecks(app, [
      ['GET', '/api/memory'],
      ['POST', '/api/memory', { text: 'Prefers books about birds.', topics: ['preferences'] }],
      ['PATCH', path, { text: 'My cat is called Comet', expectedVersion: memory.version }],
      ['DELETE', path + '?expectedVersion=' + String(memory.version)],
      ['POST', '/api/memory/forget-all', { confirm: 'forget' }],
      ['GET', '/api/settings'],
      ['PUT', '/api/settings', { memory: { enabled: false, askFirst: false } }],
    ]);
    expect(await app.view()).toEqual(before);
  },
);

// “Every memory route”: use real private cards and Undo, so a bypass can disclose or mutate data.
memoryCards('memory card and Undo routes enforce sign-in and same origin', async () => {
  const { app, id, events, run } = await proposeOnce(addMemory(BISCUIT));
  await run();
  const card = await nextCard(events);
  expect(MemoryCard.array().parse(await (await app.request('GET', cardPath(id))).json())).toEqual([
    card,
  ]);
  await expectAccessChecks(app, [
    ['GET', cardPath(id)],
    ['POST', cardPath(id, card.id), { revision: card.revision, accept: true }],
  ]);
  expect((await app.view()).items).toEqual([]);
  expect((await app.connect(id)).snapshot.memoryCards).toEqual([card]);

  const auto = await proposeOnce(addMemory(BISCUIT));
  await auto.app.settings({ memory: { askFirst: false } });
  await auto.run();
  const line = await nextAuto(auto.events);
  const before = await auto.app.view();
  await expectAccessChecks(auto.app, [['POST', undoPath(line)]]);
  expect(await auto.app.view()).toEqual(before);
  expect((await auto.app.request('POST', undoPath(line))).status).toBe(200);
});

// “Every memory route”: forget-all confirmation.
memoryHttp(
  'forget-all requires the exact confirmation and leaves the list alone on refusal',
  async () => {
    const app = await startMemoryApp();
    const item = await app.add(BISCUIT);
    const before = await app.view();
    for (const body of [{}, { confirm: 'delete' }, { confirm: 'Forget' }, { confirm: true }]) {
      const result = await app.request('POST', '/api/memory/forget-all', body);
      expect(result.status).toBe(400);
      expect(await app.view()).toEqual(before);
    }
    expect((await app.request('POST', '/api/memory/forget-all', { confirm: 'forget' })).ok).toBe(
      true,
    );
    const after = await app.view();
    expect(before.items).toEqual([item]);
    expect(after.items).toEqual([]);
    expect(after.revision).toBeGreaterThan(before.revision);
  },
);

// “Page tests”, exercised through the page's HTTP contract.
memoryHttp('page Add, Edit and Delete keep the topic, source and version contract', async () => {
  const app = await startMemoryApp();
  const item = await app.add(BISCUIT, ['family', 'home']);
  expect(item).toMatchObject({ source: 'added by you', topics: ['family', 'home'] });
  const duplicate = await app.request('POST', '/api/memory', {
    text: '  my cat is called  biscuit  ',
    topics: ['family'],
  });
  expect(duplicate.ok).toBe(false);
  expect(await duplicate.json()).toEqual({ refused: 'already_saved', memoryId: item.id });

  const edit = await app.edit(item, 'My cat is called Comet', ['family']);
  expect(edit).toMatchObject({ id: item.id, source: 'added by you', topics: ['family'] });
  expect(edit.version).toBeGreaterThan(item.version);
  for (const [method, path, body] of [
    ['PATCH', '/api/memory/' + item.id, { text: BISCUIT, expectedVersion: item.version }],
    ['DELETE', '/api/memory/' + item.id + '?expectedVersion=' + String(item.version)],
  ] satisfies Route[]) {
    const stale = await app.request(method, path, body);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ conflict: true, current: edit });
    expect((await app.view()).items).toEqual([edit]);
  }
  await app.forget(edit);
  expect((await app.view()).items).toEqual([]);
});

// “Logs”, using a page-created memory.
memoryRun(
  'page-created Biscuit stays out of logs and record notes even when the provider echoes it',
  async () => {
    const consoleLines: string[] = [];
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleLines.push(formatWithOptions({ colors: false, depth: null }, ...args));
      }),
    );
    try {
      const wire = modelWire((body, call) =>
        call === 1
          ? modelReply('Hello there.')
          : Response.json(
              {
                error: {
                  message:
                    'Provider fixture echoed the user messages: ' + JSON.stringify(wireUsers(body)),
                },
              },
              { status: 400 },
            ),
      );
      const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
      try {
        await app.add(BISCUIT, ['family']);
        const id = await app.create(REAL_MODEL);
        const stream = await app.connect(id);
        await say(app, id, stream, 'Tell me a story.');
        expect(JSON.stringify(wireUsers(wire.calls[0]))).toContain(BISCUIT);

        await app.settings({ howToWork: 'Keep the story short.' });
        await app.send(id, 'Now tell me another story.');
        const failed = await stream.until(
          (e) => e.type === 'live' && e.live.failure !== null,
          4_000,
        );
        if (failed.type !== 'live') throw new Error('Missing live model failure');
        expect(failed.live.failure?.reason).toBe('model_error');
        expect(JSON.stringify(wireUsers(wire.calls[1]))).toContain(BISCUIT);

        // known limit: Pi stores a provider's echoed error. The signed-in conversation's
        // failure detail and SSE can display it. The record notes and logs must omit memory text.
        expect(failed.live.failure?.detail).toContain(BISCUIT);
        const reopened = await app.connect(id);
        const notes = reopened.snapshot.items
          .filter((item) => item.role === 'note')
          .map(({ text }) => text);
        expect(notes).toContain('Instructions updated: your instructions in Settings changed');
        expect(notes.join('\n')).not.toContain('Biscuit');
      } finally {
        await app.close();
      }
      expect(app.logs.length).toBeGreaterThan(0);
      expect(app.logs.join('\n')).not.toContain('Biscuit');
      expect(consoleLines.join('\n')).not.toContain('Biscuit');
    } finally {
      for (const spy of consoleSpies) spy.mockRestore();
    }
  },
);

// “Forgetting erases in app.sqlite”: a page-created sentinel, via HTTP routes.
for (const action of ['Delete', 'Forget everything']) {
  memoryHttp('page ' + action + ' erases the saved text from SQLite and its WAL', async () => {
    const app = await startMemoryApp();
    const memory = await app.add(BISCUIT);
    const db = join(app.dir, 'app.sqlite');
    const wal = db + '-wal';
    const containsMarker = () => ({
      database: readFileSync(db).includes(BISCUIT),
      wal: existsSync(wal) && readFileSync(wal).includes(BISCUIT),
    });
    const before = containsMarker();
    expect(before.database || before.wal).toBe(true);
    if (action === 'Delete') await app.forget(memory);
    else
      expect((await app.request('POST', '/api/memory/forget-all', { confirm: 'forget' })).ok).toBe(
        true,
      );

    // requires a checkpoint on erasure while Annex is still running.
    expect(containsMarker()).toEqual({ database: false, wal: false });
    await app.close();
    expect(containsMarker()).toEqual({ database: false, wal: false });
  });
}

// “Every memory route”: conversation scope, then stale card revision after a refresh.
memoryCards(
  'deciding a card through another conversation or with an old revision is refused',
  async () => {
    const wire = modelWire((_body, n) =>
      n === 1
        ? modelReply('', {
            tool: memoryCall({
              changes: [{ kind: 'change', memoryId: original.id, text: wanted }],
            }),
          })
        : modelReply('Finished the turn.'),
    );
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const wanted = 'My cat sleeps on a fleecy blanket.';
    const original = await app.add(BISCUIT);
    const id = await app.create(REAL_MODEL);
    const other = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    await sendAndIdle(app, id, events, 'Suggest a change to the cat memory.');
    const open = await nextCard(events);
    const body = { revision: open.revision, accept: true };
    expect((await app.request('POST', cardPath(other, open.id), body)).ok).toBe(false);
    expect((await app.view()).items).toEqual([original]);
    expect((await app.connect(id)).snapshot.memoryCards).toEqual([open]);

    const current = await app.edit(original, 'My cat prefers the blue chair.');
    const stale = await app.request('POST', cardPath(id, open.id), body);
    expect(stale.status).toBe(409);
    const reply = DecideResult.parse(await stale.json());
    if (!('conflict' in reply)) throw new Error('Expected a refreshed card on version conflict');
    const refreshed = reply.card;
    expect(refreshed).toMatchObject({
      id: open.id,
      status: 'open',
      items: [{ oldText: current.text, memoryVersion: current.version }],
    });
    expect(refreshed.revision).toBeGreaterThan(open.revision);
    expect(await nextCard(events, (card) => card.revision === refreshed.revision)).toEqual(
      refreshed,
    );
    const malformed = await app.request('POST', cardPath(id, open.id), { ...body, revision: -1 });
    expect(malformed.ok).toBe(false);
    const oldRevision = await app.request('POST', cardPath(id, open.id), body);
    expect(oldRevision.status).toBe(409);
    expect(DecideResult.parse(await oldRevision.json())).toEqual({
      conflict: true,
      card: refreshed,
    });
    expect((await app.view()).items).toEqual([current]);
    await decide(app, id, refreshed);
    expect((await app.view()).items).toMatchObject([{ text: wanted }]);
  },
);

// “Every memory route”: the endpoint checks expiry against a controlled clock before the timer.
for (const action of ['add', 'forget'] as const) {
  memoryCards(
    'Undo after 30 seconds refuses an automatic ' + action + ' before the sweep',
    async () => {
      const time = clock();
      let input = addMemory(BISCUIT);
      const wire = modelWire((_body, count) =>
        count === 1
          ? modelReply('', { tool: memoryCall(input) })
          : modelReply('Finished the turn.'),
      );
      const app = await startMemoryApp({
        useOpenRouter: true,
        overrides: { now: time.now, fetch: wire.fetch },
      });
      if (action === 'forget') {
        const remembered = await app.add(BISCUIT, ['family']);
        input = { changes: [{ kind: 'forget', memoryId: remembered.id }] };
      }
      await app.settings({ memory: { askFirst: false } });
      const id = await app.create(REAL_MODEL);
      const events = await app.connect(id);
      await say(app, id, events, 'Make the automatic memory change.');
      const line = await nextAuto(events);
      expect(line).toMatchObject({
        action,
        undoUntil: new Date(time.now().getTime() + 30_000).toISOString(),
      });
      const before = await app.view();
      expect(before.items.map(({ text }) => text)).toEqual(action === 'forget' ? [] : [BISCUIT]);
      time.advance(30_001);
      const unswept = rows<{ id: string; before: string | null }>(
        app,
        'SELECT id, before FROM memory_undo',
      );
      expect(unswept).toHaveLength(1);
      expect(unswept[0]?.id).toBe(line.undoId);
      if (action === 'forget') expect(unswept[0]?.before).toContain(BISCUIT);
      expect((await app.request('POST', undoPath(line))).ok).toBe(false);
      expect(await app.view()).toEqual(before);
      expect(wire.calls).toHaveLength(2);
    },
  );
}

// “Every memory route” and: Undo is bound to the exact version of the automatic change.
memoryCards('Undo cannot roll back a newer edit to the automatically saved memory', async () => {
  const { app, events, run } = await proposeOnce(addMemory(BISCUIT));
  await app.settings({ memory: { askFirst: false } });
  await run();
  const line = await nextAuto(events);
  const [saved] = (await app.view()).items;
  if (!saved) throw new Error('Missing automatically saved memory');
  const edited = await app.edit(saved, 'My cat now sleeps on the Osprey chair.');
  expect((await app.request('POST', undoPath(line))).ok).toBe(false);
  expect((await app.view()).items).toEqual([edited]);
});
