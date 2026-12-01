import { afterEach, expect, spyOn, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatWithOptions } from 'node:util';
import { closeMemoryApps, memoryHttp, memoryRun, say, startMemoryApp } from './memory-test-app.ts';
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

// “Every memory route”: card and Undo paths belong to wave 2.
test.todo('memory card and Undo routes enforce sign-in and same origin', async () => {
  const app = await startMemoryApp();
  await app.add(BISCUIT);
  const id = await app.create();
  const cards = '/api/conversations/' + id + '/memory-cards';
  await expectAccessChecks(app, [
    ['GET', cards],
    ['POST', cards + '/missing-card/decide', { revision: 0, accept: true }],
    ['POST', '/api/memory/undo/missing-undo'],
  ]);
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

// “Every memory route”, wave-2 card revision and Undo rules.
test.todo('deciding a card through another conversation or with an old revision is refused');
// “Every memory route”, the wave-2 expiry check.
test.todo('Undo after 30 seconds is refused using a controlled clock');
