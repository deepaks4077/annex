import { afterEach, expect, test } from 'bun:test';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { SharedListing } from '@alexagent/protocol';
import { createAlexAgent } from '../src/app.ts';
import { DOWNLOAD_MISSING, DOWNLOAD_TOO_BIG, SHARED_DIR } from '../src/files/shared-guest.ts';
import { MAX_DOWNLOAD_BYTES, type AgentId } from '../src/tools/sandbox/contract.ts';
import { DEFAULT_NEEDS } from '../src/tools/types.ts';
import { binary, byteChunks, sharingSandbox } from './fakes/shared-sandbox.ts';
import {
  isAssistantItem,
  stagingDirFor,
  startAgent,
  tempDir,
  testConfig,
  type TestAgent,
} from './helpers.ts';
import { liveStep } from './tool-helpers.ts';

let agent: TestAgent | undefined;
afterEach(async () => {
  await agent?.dispose();
  agent = undefined;
});

const baseOf = (id: string) => `/api/conversations/${id}`;
const bytes = (text: string) => new TextEncoder().encode(text);

function file(name: string, content = 'plain content'): string {
  const path = join(tempDir('annex-share-'), name);
  writeFileSync(path, content);
  return path;
}

async function open(options?: Parameters<typeof sharingSandbox>[0]) {
  const fake = sharingSandbox(options);
  const server = await startAgent(undefined, {}, fake.parts);
  agent = server;
  const { id } = await server.create();
  const aid = server.service.agentOf(id) as AgentId;
  return { a: server, id, aid, fake };
}

const send = (
  a: TestAgent,
  id: string,
  paths: string[],
  content = '',
  requestId = crypto.randomUUID(),
) =>
  a.request('POST', `${baseOf(id)}/messages`, {
    content,
    requestId,
    shares: paths.map((path) => ({ path })),
  });
const listing = async (a: TestAgent, id: string): Promise<SharedListing> =>
  (await (await a.request('GET', `${baseOf(id)}/shared`)).json()) as SharedListing;
const download = (a: TestAgent, id: string, name: string) =>
  a.request('GET', `${baseOf(id)}/shared/download?name=${encodeURIComponent(name)}`);
const handover = (a: TestAgent, id: string) => join(stagingDirFor(a.dataDir), id, 'in');
const rows = (a: TestAgent) => a.db.query('SELECT name, status FROM shares ORDER BY rowid').all();

test('share-only send adds chips and a preview, preserves the original, and feeds Shared before', async () => {
  const { a, id, aid, fake } = await open();
  const folder = join(tempDir(), 'Receipts');
  mkdirSync(folder);
  writeFileSync(join(folder, 'march.txt'), 'coffee 3.50');
  symlinkSync(file('outside.txt'), join(folder, 'link'));
  const real = file('Tax.pdf');
  const events = a.events(id);
  await events.until((event) => event.type === 'snapshot');

  expect((await send(a, id, [folder, real])).status).toBe(202);
  const item = await events.until((event) => event.type === 'item' && event.item.role === 'user');
  expect(item).toMatchObject({
    item: {
      text: '',
      shares: [
        { name: 'Receipts', kind: 'folder' },
        { name: 'Tax.pdf', kind: 'file' },
      ],
    },
  });
  expect(a.service.get(id).title).toBe('Receipts and Tax.pdf');
  expect(a.service.get(id).preview).not.toContain('~/shared');
  const saved = await listing(a, id);
  expect(saved.entries).toMatchObject([
    { name: 'Receipts', from: 'you', realPath: realpathSync(folder) },
    { name: 'Tax.pdf', from: 'you', realPath: realpathSync(real) },
  ]);
  expect(saved.clearsAt).toBeGreaterThan(Date.now());
  expect(readdirSync(handover(a, id))).toEqual([]);
  expect(fake.history.copies.every((path) => /^\/work\/\.in\/[a-f\d-]+$/.test(path))).toBe(true);
  const response = await download(a, id, 'Tax.pdf');
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Disposition')).toBe("attachment; filename*=UTF-8''Tax.pdf");
  expect(response.headers.get('Content-Type')).toBe('application/octet-stream');
  expect(await response.text()).toBe('plain content');
  const recent = await a.macFiles.recent();
  expect(recent.entries.map((entry) => entry.name)).toEqual(['Tax.pdf', 'Receipts']);
  expect(fake.history.uses).toContain(aid);

  events.close();
  expect((await a.request('DELETE', baseOf(id))).status).toBe(204);
  expect(rows(a)).toEqual([]);
  expect(a.db.query('SELECT * FROM shared_snapshots').all()).toEqual([]);
  expect(existsSync(handover(a, id))).toBe(false);
  expect(existsSync(real)).toBe(true);
});

test('invalid paths and budget refusal happen before any hand-over or sandbox start', async () => {
  const { a, id, fake } = await open();
  const privateChild = join(a.dataDir, '..settings');
  mkdirSync(privateChild);
  const missing = join(tempDir(), 'missing');
  const fifo = join(tempDir(), 'pipe');
  expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
  for (const [path, reason] of [
    [privateChild, "Annex's own data"],
    [join(a.dataDir, '..'), "Annex's own data"],
    [missing, "couldn't be found"],
    [fifo, "isn't a regular file or folder"],
  ] as const) {
    const refused = await send(a, id, [file('valid.txt'), path]);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain(reason);
  }
  a.db.query('UPDATE conversations SET spent_usd = 100 WHERE id = ?').run(id);
  expect((await send(a, id, [file('budget.txt')])).status).toBe(429);
  expect(fake.manager.calls.create).toBe(0);
  expect(rows(a)).toEqual([]);
  expect(existsSync(handover(a, id))).toBe(false);
});

test('disk headroom uses the sum before staging any item', async () => {
  const { a, id, fake } = await open();
  fake.history.room = 5;
  const res = await send(a, id, [file('one', '123'), file('two', '456')]);
  expect(res.status).toBe(400);
  expect(await res.text()).toContain('disk limit');
  expect(rows(a)).toEqual([]);
  expect(fake.history.copies).toEqual([]);
  expect(readdirSync(handover(a, id))).toEqual([]);
});

test('a failed batch removes its own names, keeps a clash, and allows a retry', async () => {
  const { a, id, fake } = await open();
  expect((await send(a, id, [file('Notes.txt', 'existing')])).status).toBe(202);
  const request = crypto.randomUUID();
  fake.history.failCopy = 3;
  const start = file('Notes.txt', 'new');
  const next = file('second.txt');
  const res = await send(a, id, [start, next], '', request);
  expect(res.status).toBe(400);
  expect(await res.text()).toContain('second.txt');
  expect(rows(a)).toEqual([{ name: 'Notes.txt', status: 'done' }]);
  expect((await listing(a, id)).entries.map((i) => i.name)).toEqual(['Notes.txt']);
  expect(await (await download(a, id, 'Notes.txt')).text()).toBe('existing');
  expect(readdirSync(handover(a, id))).toEqual([]);
  expect((await send(a, id, [start, next], '', request)).status).toBe(202);
  expect(rows(a)).toContainEqual({ name: 'Notes 2.txt', status: 'done' });
  expect(await (await download(a, id, 'Notes 2.txt')).text()).toBe('new');
});

test('concurrent retries copy once, and later retries return the same receipt', async () => {
  const { a, id, fake } = await open();
  const enter = Promise.withResolvers<undefined>();
  const proceed = Promise.withResolvers<undefined>();
  fake.history.beforeCopy = () => {
    enter.resolve(undefined);
    return proceed.promise;
  };
  const rid = crypto.randomUUID();
  const first = send(a, id, [file('first')], 'Keep the original', rid);
  await enter.promise;
  const second = send(a, id, [file('different')], 'Ignore this retry', rid);
  proceed.resolve(undefined);
  const sent = await first;
  expect(sent.status).toBe(202);
  const receipt: unknown = await sent.json();
  expect(await (await second).json()).toEqual(receipt);
  a.db.query('UPDATE conversations SET spent_usd = 100 WHERE id = ?').run(id);
  expect(await (await send(a, id, [file('last')], '', rid)).json()).toEqual(receipt);
  expect(fake.history.copies).toHaveLength(1);
  expect(rows(a)).toEqual([{ name: 'first', status: 'done' }]);
});

test('listing a paused computer uses its snapshot and sharing resumes it', async () => {
  const { a, id, aid, fake } = await open();
  expect((await send(a, id, [file('one')])).status).toBe(202);
  await a.sandboxes.pause(aid, 'user');
  const starts = fake.history.mounts.length;
  expect((await listing(a, id)).entries.map((i) => i.name)).toEqual(['one']);
  expect(a.sandboxes.status(aid)?.state).toBe('paused');
  expect(fake.history.mounts).toHaveLength(starts);
  expect((await send(a, id, [file('two')])).status).toBe(202);
  expect(fake.manager.calls.resume).toBe(1);
  expect((await listing(a, id)).entries.map((i) => i.name)).toEqual(['one', 'two']);
});

test('a hard-linked source is an independent file in the hand-over folder', async () => {
  const { a, id, fake } = await open();
  const original = file('original');
  const alias = join(tempDir(), 'alias');
  linkSync(original, alias);
  const source = statSync(original);
  expect(source.nlink).toBe(2);
  expect((await send(a, id, [alias])).status).toBe(202);
  expect(fake.history.links).toHaveLength(1);
  expect(fake.history.links[0]?.nlink).toBe(1);
  expect(fake.history.links[0]?.ino).not.toBe(source.ino);
  expect(await (await download(a, id, 'alias')).text()).toBe('plain content');
});

test('step end records output names as bytes and reset empties the cached list', async () => {
  const { a, id, fake } = await open();
  fake.history.rawSnapshot = Buffer.concat([
    Buffer.from('f\t12\t1795968000\tnote\nwith\ttab\0l\t2\t1795968000\tlink\0'),
    Buffer.from('f\t3\t1795968000\t'),
    Buffer.from([0xff, 0, 0]),
    Buffer.from('f\t1\t1795968000\t.annex-in-older\0'),
  ]);
  const events = a.events(id);
  await a.send(id, 'write shared/result.txt: result');
  await events.until(isAssistantItem);
  const list = await listing(a, id);
  expect(list.entries.map((i) => i.name)).toEqual([
    'File name bytes ff',
    'note\nwith\ttab',
    'result.txt',
  ]);
  fake.history.download = (req) => {
    expect(req.argv.slice(0, 9)).toEqual([
      '/usr/bin/env',
      '-i',
      '-C',
      '/',
      'PATH=/usr/bin:/bin',
      '/usr/local/bin/python3',
      '-I',
      '-S',
      '-c',
    ]);
    expect(req.argv.at(-4)).toBe('/w==');
    return binary(byteChunks(bytes('raw')));
  };
  expect(await (await download(a, id, 'File name bytes ff')).text()).toBe('raw');

  expect((await a.request('POST', `${baseOf(id)}/sandbox/reset`)).status).toBe(204);
  expect((await listing(a, id)).entries).toEqual([]);
  events.close();
});

test('download rejects traversal, live links, oversized files and oversized folders up front', async () => {
  const { a, id, fake } = await open();
  fake.history.rawSnapshot = Buffer.from(`f\t${MAX_DOWNLOAD_BYTES + 1}\t1795968000\thuge\0`);
  const folder = join(tempDir(), 'Output');
  mkdirSync(folder);
  expect((await send(a, id, [file('valid'), folder])).status).toBe(202);
  for (const name of ['../valid', '/home/alex/shared/valid', '..', 'missing'])
    expect((await download(a, id, name)).status).toBe(404);
  fake.history.download = () => binary(byteChunks(), DOWNLOAD_MISSING);
  expect((await download(a, id, 'valid')).status).toBe(404);
  fake.history.download = () => binary(byteChunks(), DOWNLOAD_TOO_BIG);
  for (const name of ['huge', 'Output']) {
    const refused = await download(a, id, name);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('too big');
  }
});

test('a missing download interpreter is logged without exposing guest stderr to the browser', async () => {
  const config = testConfig(tempDir());
  const fake = sharingSandbox();
  const failures: unknown[] = [];
  const app = await createAlexAgent(
    config,
    (message, details) => {
      if (message === 'Shared download command failed') failures.push(details);
    },
    fake.parts,
  );
  try {
    await app.boot();
    const { id } = app.service.create();
    const folder = join(tempDir(), 'Output');
    mkdirSync(folder);
    await app.service.send(id, {
      requestId: crypto.randomUUID(),
      content: '',
      shares: [{ path: file('Report.txt') }, { path: folder }],
    });
    const stderr = '/usr/bin/env: /usr/local/bin/python3: No such file or directory';
    fake.history.download = () => ({
      ...binary(byteChunks(), 127),
      stderr: Promise.resolve(stderr + '\n'),
    });
    for (const name of ['Report.txt', 'Output']) {
      const response = await app.app.request(`${baseOf(id)}/shared/download?name=${name}`, {
        headers: { host: `127.0.0.1:${config.port}` },
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: { code: 'internal', message: "Alex's computer couldn't start the download." },
      });
    }
    expect(failures).toEqual([
      { conversationId: id, exitCode: 127, signal: undefined, stderr },
      { conversationId: id, exitCode: 127, signal: undefined, stderr },
    ]);
  } finally {
    await app.close({ drainMs: 0 });
  }
});

test('a slow response pulls only what it consumes and a mid-stream failure errors the body', async () => {
  const { a, id, fake } = await open();
  const folder = join(tempDir(), 'Output');
  mkdirSync(folder);
  expect((await send(a, id, [folder])).status).toBe(202);
  let pulls = 0;
  fake.history.download = () =>
    binary(
      new ReadableStream(
        {
          pull(controller) {
            pulls++;
            if (pulls < 3) controller.enqueue(bytes('chunk'));
            else controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
      1,
    );
  const response = await download(a, id, 'Output');
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Disposition')).toContain('Output.zip');
  await Bun.sleep(10);
  expect(pulls).toBe(1);
  if (!response.body) throw new Error('Missing download body');
  const reader = response.body.getReader();
  expect((await reader.read()).value).toEqual(bytes('chunk'));
  await Bun.sleep(10);
  expect(pulls).toBe(1);
  expect((await reader.read()).value).toEqual(bytes('chunk'));
  expect(await reader.read().catch((error: unknown) => String(error))).toContain(
    'stopped before finishing',
  );
});

test('legacy migration waits for an active turn, restarts once, and keeps the old edits', async () => {
  const { a, id, aid, fake } = await open();
  const original = file('original.txt', 'real');
  const legacy = join(stagingDirFor(a.dataDir), id, '1');
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, 'original.txt'), 'edited copy');
  a.db.run(
    'CREATE TABLE workspace_roots (conversation_id TEXT PRIMARY KEY, real_path TEXT, guest_path TEXT, created_at TEXT)',
  );
  a.db
    .query('INSERT INTO workspace_roots VALUES (?, ?, ?, ?)')
    .run(id, realpathSync(original), '/work/Receipts', new Date().toISOString());
  await a.sandboxes.ensureRunning(aid, {
    ...DEFAULT_NEEDS,
    mounts: [{ hostPath: realpathSync(legacy), guestPath: '/work/Receipts', readOnly: false }],
  });
  const hold = Promise.withResolvers<undefined>();
  fake.history.wait = () => hold.promise;
  const events = a.events(id);
  const harness = await a.pool.get(id);
  await harness.submit({ requestId: crypto.randomUUID(), content: 'run hold' });
  await events.until((event) => Boolean(liveStep(event)));
  const next = send(a, id, [file('another')]);
  await Bun.sleep(30);
  expect(fake.history.restarts).toEqual([]);
  expect(existsSync(legacy)).toBe(true);
  hold.resolve(undefined);
  expect((await next).status).toBe(202);
  expect(fake.history.restarts).toEqual([aid]);
  expect(existsSync(legacy)).toBe(false);
  expect(rows(a)).toEqual([
    { name: 'Receipts', status: 'done' },
    { name: 'another', status: 'done' },
  ]);
  expect((await listing(a, id)).entries).toMatchObject([
    { name: 'another' },
    { name: 'Receipts', from: 'you' },
  ]);
  const guest = await a.sandboxes.ensureRunning(aid, {
    ...DEFAULT_NEEDS,
    mounts: [{ hostPath: realpathSync(handover(a, id)), guestPath: '/work/.in', readOnly: true }],
  });
  expect(
    new TextDecoder().decode(await guest.readFile(`${SHARED_DIR}/Receipts/original.txt`)),
  ).toBe('edited copy');
  expect(await Bun.file(original).text()).toBe('real');
  expect((await send(a, id, [file('third')])).status).toBe(202);
  expect(fake.history.restarts).toEqual([aid]);
  await events.until(
    (event) =>
      event.type === 'item' &&
      event.item.role === 'note' &&
      event.item.text.includes('restarted once'),
  );
  events.close();
});

test('chips join both the queue and the saved message without changing its displayed text', async () => {
  const { a, id, fake } = await open();
  const hold = Promise.withResolvers<undefined>();
  fake.history.wait = () => hold.promise;
  const events = a.events(id);
  await a.send(id, 'run hold');
  await events.until((event) => Boolean(liveStep(event)));
  const requestId = crypto.randomUUID();
  expect((await send(a, id, [file('queued.txt')], 'work on this', requestId)).status).toBe(202);
  const queued = await events.until(
    (event) => event.type === 'live' && event.queued.some((item) => item.requestId === requestId),
  );
  expect(queued).toMatchObject({
    queued: [{ requestId, text: 'work on this', shares: [{ name: 'queued.txt', kind: 'file' }] }],
  });
  hold.resolve(undefined);
  const saved = await events.until(
    (event) => event.type === 'item' && event.item.requestId === requestId,
  );
  expect(saved).toMatchObject({
    item: { requestId, text: 'work on this', shares: [{ name: 'queued.txt', kind: 'file' }] },
  });
  events.close();
});

test('startup removes interrupted hand-over copies and serves the durable snapshot without resuming', async () => {
  const { a, id, aid, fake } = await open();
  expect((await send(a, id, [file('kept')])).status).toBe(202);
  const rowId = crypto.randomUUID();
  const staged = join(handover(a, id), rowId);
  writeFileSync(staged, 'interrupted');
  const handle = await a.sandboxes.ensureRunning(aid, {
    ...DEFAULT_NEEDS,
    mounts: [{ hostPath: realpathSync(handover(a, id)), guestPath: '/work/.in', readOnly: true }],
  });
  await handle.writeFile(`${SHARED_DIR}/.annex-in-${rowId}`, bytes('interrupted'));
  a.db
    .query(
      `INSERT INTO shares
    (id, conversation_id, request_id, name, kind, real_path, status, created_at, position)
    VALUES (?, ?, ?, ?, 'file', ?, 'pending', ?, 0)`,
    )
    .run(rowId, id, crypto.randomUUID(), 'interrupted', staged, new Date().toISOString());

  await a.dispose(false);
  agent = undefined;
  const restarted = sharingSandbox(fake.manager.saveState());
  const reopened = await startAgent(a.dataDir, {}, restarted.parts);
  agent = reopened;
  expect(existsSync(staged)).toBe(false);
  expect(rows(reopened)).toEqual([{ name: 'kept', status: 'done' }]);
  const live = await reopened.sandboxes.ensureRunning(aid, {
    ...DEFAULT_NEEDS,
    mounts: [
      { hostPath: realpathSync(handover(reopened, id)), guestPath: '/work/.in', readOnly: true },
    ],
  });
  expect(
    await live.readFile(`${SHARED_DIR}/.annex-in-${rowId}`).catch(() => undefined),
  ).toBeUndefined();
  await reopened.sandboxes.pause(aid, 'user');
  const snapshot = await listing(reopened, id);
  expect(snapshot.entries.map((entry) => entry.name)).toEqual(['kept']);
  expect(reopened.sandboxes.status(aid)?.state).toBe('paused');
});

test('automatic clear-away empties Shared but keeps the previous share in Shared before', async () => {
  const fake = sharingSandbox();
  const server = await startAgent(
    undefined,
    {},
    { ...fake.parts, sandboxConfig: { unusedClearAfterMs: 100 } },
  );
  agent = server;
  const { id } = await server.create();
  expect((await send(server, id, [file('before')])).status).toBe(202);
  expect((await listing(server, id)).entries).toHaveLength(1);
  const agentId = server.service.agentOf(id);
  if (!agentId) throw new Error('Missing sandbox agent');
  const until = Date.now() + 2_000;
  while (server.sandboxes.status(agentId)?.state !== 'deleted' && Date.now() < until)
    await Bun.sleep(20);
  expect(await listing(server, id)).toEqual({ entries: [], clearsAt: null });
  expect((await server.macFiles.recent()).entries.map((entry) => entry.name)).toEqual(['before']);
});

test('a failed stream cuts off the HTTP response instead of ending it normally', async () => {
  const { a, id, fake } = await open();
  expect((await send(a, id, [file('partial')])).status).toBe(202);
  const finish = Promise.withResolvers<undefined>();
  fake.history.download = () => {
    let first = true;
    return binary(
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (first) {
              first = false;
              controller.enqueue(new Uint8Array(64 * 1024).fill(65));
            } else {
              await finish.promise;
              controller.close();
            }
          },
        },
        { highWaterMark: 0 },
      ),
      1,
    );
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      return a.request('GET', url.pathname + url.search);
    },
  });
  try {
    const response = await fetch(new URL(`${baseOf(id)}/shared/download?name=partial`, server.url));
    expect(response.status).toBe(200);
    if (!response.body) throw new Error('Missing download body');
    const reader = response.body.getReader();
    const first: unknown = (await reader.read()).value;
    expect(first instanceof Uint8Array && first.byteLength > 0).toBe(true);
    finish.resolve(undefined);
    const ended = await (async () => {
      while (!(await reader.read()).done) {
        // Consume available bytes until Bun closes or aborts the response.
      }
      return 'clean EOF';
    })().catch((error: unknown) => String(error));
    expect(ended).not.toBe('clean EOF');
  } finally {
    finish.resolve(undefined);
    await server.stop(true);
  }
});
