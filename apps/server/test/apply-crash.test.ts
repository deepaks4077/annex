/**
 * step 3 (e): kill -9 the server while Apply is merging into the real folder.
 * After a restart the folder is fully merged, there is exactly one undo point, and pressing Apply again
 * just returns the finished result: nothing runs twice. Temp folders only.
 */
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ApplyResult,
  ChangeSet,
  Checkpoint,
  ConversationSummary,
  GrantFolderResponse,
} from '@alexagent/protocol';
import { stagingDirFor, tempDir } from './helpers.ts';
import { authedFetch, SUBPROCESS_ENV } from './helpers.ts';

const fetch = authedFetch();

const port = 5700 + Math.floor(Math.random() * 400);
const base = `http://127.0.0.1:${port}`;
const headers = { origin: base, 'content-type': 'application/json' };
const main = join(import.meta.dir, '..', 'src', 'main.ts');

function startServer(dataDir: string, mergeDelayMs: number) {
  return Bun.spawn(['bun', main], {
    env: {
      ...process.env,
      ...SUBPROCESS_ENV,
      ALEXAGENT_DATA_DIR: dataDir,
      ALEXAGENT_RUNTIME_DIR: join(dataDir, 'rt'),
      ALEXAGENT_STAGING_DIR: stagingDirFor(dataDir),
      ALEXAGENT_SANDBOX: 'fake', // the real-VM version is test/sandbox/real-app.test.ts
      ALEXAGENT_PORT: String(port),
      ALEXAGENT_TEST_MERGE_DELAY_MS: String(mergeDelayMs),
    },
    stdout: 'ignore',
    stderr: 'inherit',
  });
}

async function waitReady() {
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(`${base}/healthz`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await Bun.sleep(50);
  }
  throw new Error('server did not start');
}

const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${String(res.status)} ${await res.text()}`);
  return (await res.json()) as T;
};

const NAMES = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'];

test('(e) kill -9 during the merge: after restart the folder is fully merged, one undo point, Apply again is a no-op', async () => {
  const dataDir = tempDir();
  const real = join(tempDir('alexagent-real-'), 'Receipts');
  mkdirSync(real);
  writeFileSync(join(real, 'old.txt'), 'kept\n');

  // Each file waits 400 ms before it is merged, so the kill lands partway through.
  let server = startServer(dataDir, 400);
  try {
    await waitReady();
    const conv = await call<ConversationSummary>('POST', '/api/conversations', {});
    const granted = await call<GrantFolderResponse>(
      'POST',
      `/api/conversations/${conv.id}/folder`,
      {
        path: real,
      },
    );
    expect(granted.folder.guestPath).toBe('/work/Receipts');
    const staging = join(stagingDirFor(dataDir), conv.id, '1');
    for (const n of NAMES) writeFileSync(join(staging, n), `new ${n}\n`);
    await call('POST', `/api/conversations/${conv.id}/finish`);
    const changes = await call<ChangeSet>('GET', `/api/conversations/${conv.id}/changes`);
    expect(changes.added).toEqual(NAMES);

    void fetch(`${base}/api/conversations/${conv.id}/changes/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ version: changes.version }),
    }).catch(() => undefined);
    // Wait until some, not all, of the files are in: then pull the plug.
    for (let i = 0; i < 200 && !existsSync(join(real, 'a.txt')); i++) await Bun.sleep(10);
    server.kill('SIGKILL');
    await server.exited;
    const merged = NAMES.filter((n) => existsSync(join(real, n)));
    expect(merged.length).toBeGreaterThan(0);
    expect(merged.length).toBeLessThan(NAMES.length);
    for (const n of merged) expect(readFileSync(join(real, n), 'utf8')).toBe(`new ${n}\n`);

    // Restart (no delay): the cut-off merge is finished at startup, before anything else.
    server = startServer(dataDir, 0);
    await waitReady();
    for (const n of NAMES) expect(readFileSync(join(real, n), 'utf8')).toBe(`new ${n}\n`);
    expect(readFileSync(join(real, 'old.txt'), 'utf8')).toBe('kept\n');
    expect(existsSync(join(real, '.git'))).toBe(false); // undo points live in the data folder
    const points = await call<Checkpoint[]>('GET', `/api/conversations/${conv.id}/checkpoints`);
    expect(points).toHaveLength(1);

    // Pressing Apply again finishes nothing new and makes no second undo point.
    const again = await call<ApplyResult>('POST', `/api/conversations/${conv.id}/changes/apply`, {
      version: changes.version,
    });
    expect(again).toEqual({ applied: NAMES, checkpointId: points[0]?.id ?? null });
    expect(
      await call<Checkpoint[]>('GET', `/api/conversations/${conv.id}/checkpoints`),
    ).toHaveLength(1);
    expect((await call<ChangeSet>('GET', `/api/conversations/${conv.id}/changes`)).added).toEqual(
      [],
    );

    // Undo still works on the undo point taken before the crash: the five files go, old.txt stays.
    await call('POST', `/api/conversations/${conv.id}/checkpoints/${points[0]?.id ?? ''}/restore`);
    expect(NAMES.filter((n) => existsSync(join(real, n)))).toEqual([]);
    expect(readFileSync(join(real, 'old.txt'), 'utf8')).toBe('kept\n');
  } finally {
    server.kill('SIGKILL');
    await server.exited;
  }
}, 30_000);
