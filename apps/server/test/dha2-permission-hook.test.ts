/**
 * D-HA2 (item 27): can Pi Durable's permission hook (`beforeTool`) wait for
 * an async answer before the tool runs, and what happens if the app crashes while it waits?
 *
 * Findings this test pins down (Pi 1.5.2):
 * 1. `beforeTool` may return a promise, and Pi awaits it: the tool runs only after the answer, which
 *    here comes after a timer and a bun:sqlite read. A `block` answer read from the database stops
 *    the call, and the tool never runs.
 * 2. The hook runs BEFORE Pi saves the call's intent. So a crash while the hook waits leaves no
 *    "executing" record: on restart Pi asks the hook again (it is not reported `interrupted`), and the
 *    tool then runs exactly once. The check must therefore be safe to repeat, which a database lookup is.
 */
import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../src/runtime/sqlite.ts';
import { ctx, openProbe } from './fixtures/dha2-pi.ts';
import { tempDir } from './helpers.ts';

const dir = tempDir();
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Entry = { kind: string; model?: readonly { role?: string; content?: unknown }[] };

async function transcript(root: Awaited<ReturnType<typeof openProbe>>['root']) {
  const page = await root.entries({ order: 'ascending' }, 100, undefined, ctx);
  return (page.items as readonly Entry[]).map((e) => ({
    kind: e.kind,
    text: JSON.stringify(e.model?.[0]?.content ?? null),
  }));
}

function grants(decision: 'allow' | 'deny') {
  const db = openDatabase(join(dir, `grants-${decision}.sqlite`));
  db.run('CREATE TABLE grants (tool TEXT PRIMARY KEY, decision TEXT NOT NULL)');
  db.query('INSERT INTO grants (tool, decision) VALUES (?, ?)').run('probe', decision);
  return db;
}

for (const decision of ['allow', 'deny'] as const) {
  test(`beforeTool awaits an async answer (timer + SQLite read): ${decision}`, async () => {
    const db = grants(decision);
    const order: string[] = [];
    const { harness, root } = await openProbe({
      storagePath: join(dir, `async-${decision}.sqlite`),
      beforeTool: async (call) => {
        order.push(`hook start ${call.name}`);
        await Bun.sleep(200);
        const row = db
          .query<{ decision: string }, [string]>('SELECT decision FROM grants WHERE tool = ?')
          .get(call.name);
        order.push(`hook answered ${row?.decision ?? 'none'}`);
        return row?.decision === 'allow' ? undefined : { block: 'Needs approval' };
      },
      onExecute: () => order.push('tool ran'),
    });
    harness.resume();
    await root.submit({ type: 'input', content: 'run the probe', requestId: 'r1' }, ctx);
    await root.waitForIdle(ctx);
    const entries = await transcript(root);
    await harness.close(ctx);
    db.close();

    const result = entries.find((e) => e.kind === 'pi.tool-result');
    if (decision === 'allow') {
      expect(order).toEqual(['hook start probe', 'hook answered allow', 'tool ran']);
      expect(result?.text).toContain('probe ran');
    } else {
      expect(order).toEqual(['hook start probe', 'hook answered deny']);
      expect(result?.text).toContain('Tool call blocked: Needs approval');
    }
    expect(entries.at(-1)?.text).toContain('done');
  });
}

test('kill -9 while beforeTool waits: on restart the hook is asked again and the tool runs once', async () => {
  const storagePath = join(dir, 'crash.sqlite');
  const marker = join(dir, 'hook-waiting');
  const child = Bun.spawn(
    ['bun', join(import.meta.dir, 'fixtures', 'dha2-child.ts'), storagePath, marker],
    { stdout: 'ignore', stderr: 'inherit' },
  );
  for (let i = 0; i < 200 && !existsSync(marker); i++) await Bun.sleep(25);
  expect(existsSync(marker)).toBe(true);
  const firstCallId = readFileSync(marker, 'utf8');
  child.kill(9);
  await child.exited;
  expect(existsSync(`${marker}.executed`)).toBe(false);

  const hookCalls: string[] = [];
  const executed: string[] = [];
  const { harness, root } = await openProbe({
    storagePath,
    beforeTool: async (call) => {
      hookCalls.push(call.id);
      await Bun.sleep(50);
      return undefined; // allow
    },
    onExecute: (callId) => executed.push(callId),
  });
  harness.resume();
  await root.waitForIdle(ctx);
  const entries = await transcript(root);
  await harness.close(ctx);

  expect(hookCalls).toEqual([firstCallId]); // asked again for the same call
  expect(executed).toEqual([firstCallId]); // ran exactly once, after the answer
  const results = entries.filter((e) => e.kind === 'pi.tool-result');
  expect(results).toHaveLength(1);
  expect(results[0]?.text).toContain('probe ran');
  expect(results[0]?.text).not.toContain('interrupted');
  expect(entries.at(-1)?.text).toContain('done');
});
