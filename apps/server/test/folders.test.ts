/**
 * Typed folder grants and staging copies. The model and SandboxManager are fakes,
 * and all shared files are temporary fixtures.
 */
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GrantFolderResponse } from '@alexagent/protocol';
import { allowEverything } from '../src/approvals/gate.ts';
import { toolExtension } from '../src/harness/tool-bridge.ts';
import type { AgentId } from '../src/tools/sandbox/contract.ts';
import { startAgent, stagingDirFor, tempDir, type TestAgent } from './helpers.ts';
import { assistantText, spiedSandbox, stepItem } from './tool-helpers.ts';

let agent: TestAgent | undefined;
afterEach(async () => {
  await agent?.dispose();
  agent = undefined;
});

/** A temp `Receipts` folder with two receipts. */
function receipts(): string {
  const dir = join(tempDir('alexagent-real-'), 'Receipts');
  mkdirSync(dir);
  writeFileSync(join(dir, 'march.txt'), 'coffee 3.50\n');
  writeFileSync(join(dir, 'april.txt'), 'books 12.00\n');
  return dir;
}

async function open() {
  const spy = spiedSandbox();
  agent = await startAgent(undefined, {}, spy.parts);
  const conv = await agent.create();
  const events = agent.events(conv.id);
  await events.until((e) => e.type === 'snapshot');
  return { agent, conv, events, spy };
}

const json = async <T>(res: Response | Promise<Response>): Promise<T> =>
  (await (await res).json()) as T;
const stagingOf = (a: TestAgent, id: string) =>
  realpathSync(join(stagingDirFor(a.dataDir), id, '1'));

test('the agent reads and writes the copy while the original stays intact', async () => {
  const { agent, conv, events, spy } = await open();
  const real = receipts();

  // 1. Grant: the folder is copied; the sandbox will see the copy as /work/Receipts.
  const granted = await json<GrantFolderResponse>(
    agent.request('POST', `/api/conversations/${conv.id}/folder`, { path: real }),
  );
  expect(granted.folder.guestPath).toBe('/work/Receipts');
  expect(granted.folder.path).toBe(realpathSync(real));
  expect(granted.folder.displayPath).toBe(realpathSync(real));
  expect(granted.pendingRestart).toBe(false);
  const staging = stagingOf(agent, conv.id);
  expect(readFileSync(join(staging, 'march.txt'), 'utf8')).toBe('coffee 3.50\n');

  // 2. Look: `ls` is look-only, so it runs without asking, in the copy.
  await agent.send(conv.id, 'Summarize my receipts');
  const ls = stepItem(await events.until((e) => stepItem(e)?.command === 'ls'));
  expect(ls).toMatchObject({ tool: 'bash', status: 'ok' });
  expect(ls?.output).toBe('april.txt\nmarch.txt\n');
  const agentId = agent.service.agentOf(conv.id);
  expect(agentId).toBeDefined();
  expect(spy.ensureCalls[0]?.needs.mounts).toEqual([
    { hostPath: staging, guestPath: '/work/Receipts', readOnly: false },
  ]);
  expect(spy.execs.find((x) => x.argv[2] === 'ls')).toMatchObject({
    argv: ['sh', '-c', 'ls'],
    cwd: '/work/Receipts',
  });

  // 3. Sandbox free: writing summary.csv runs in the offline copy without asking.
  await events.until((e) => stepItem(e)?.status === 'ok' && stepItem(e)?.command !== 'ls');
  await events.until((e) => assistantText(e)?.startsWith('Done') === true);
  expect(agent.approvals.list(conv.id)).toEqual([]);
  expect(readFileSync(join(staging, 'summary.csv'), 'utf8')).toBe(
    'receipt\napril.txt\nmarch.txt\n',
  );
  expect(existsSync(join(real, 'summary.csv'))).toBe(false); // only the copy changed

  expect(readFileSync(join(real, 'march.txt'), 'utf8')).toBe('coffee 3.50\n');

  // Deleting the conversation clears its staging copy and sandbox.
  events.close();
  expect((await agent.request('DELETE', `/api/conversations/${conv.id}`)).status).toBe(204);
  expect(existsSync(join(stagingDirFor(agent.dataDir), conv.id))).toBe(false);
  expect(agent.db.query('SELECT COUNT(*) AS n FROM workspace_roots').get()).toEqual({ n: 0 });
  expect(agent.service.agentOf(conv.id)).toBeUndefined();
  expect(spy.destroyed).toEqual([agentId as AgentId]);
  expect(readFileSync(join(real, 'march.txt'), 'utf8')).toBe('coffee 3.50\n');
  expect(existsSync(join(real, 'summary.csv'))).toBe(false);
});

test('upgrading clears undo points and old jobs while keeping an existing folder copy', async () => {
  const before = await startAgent();
  agent = before;
  const conv = await before.create();
  const real = receipts();
  const { folder } = await json<GrantFolderResponse>(
    before.request('POST', `/api/conversations/${conv.id}/folder`, { path: real }),
  );
  const staging = stagingOf(before, conv.id);
  writeFileSync(join(staging, 'march.txt'), 'coffee 4.00\n');
  const undoDir = join(before.dataDir, 'checkpoints', conv.id);
  mkdirSync(undoDir, { recursive: true });
  writeFileSync(join(undoDir, 'HEAD'), 'ref: refs/heads/main\n');
  before.db.run(`
    ALTER TABLE conversations ADD COLUMN finished_at TEXT;
    ALTER TABLE workspace_roots ADD COLUMN manifest_json TEXT NOT NULL DEFAULT '{}';
    ALTER TABLE workspace_roots ADD COLUMN restores INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE checkpoints (id TEXT PRIMARY KEY);
    INSERT INTO checkpoints VALUES ('undo');
    CREATE TABLE apply_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    INSERT INTO apply_jobs VALUES ('old-job', 'started');
  `);
  before.db
    .query('UPDATE conversations SET finished_at = ? WHERE id = ?')
    .run('2026-11-29T12:00:00.000Z', conv.id);
  await before.dispose(false);
  agent = undefined;

  agent = await startAgent(before.dataDir);
  expect(agent.service.get(conv.id)).toMatchObject({ folder, status: 'idle' });
  expect(agent.service.get(conv.id)).not.toHaveProperty('finishedAt');
  expect(agent.workspace.mountsOf(conv.id)).toEqual([
    { hostPath: staging, guestPath: folder.guestPath, readOnly: false },
  ]);
  expect(readFileSync(join(staging, 'march.txt'), 'utf8')).toBe('coffee 4.00\n');
  expect(readFileSync(join(real, 'march.txt'), 'utf8')).toBe('coffee 3.50\n');
  expect(existsSync(undoDir)).toBe(false);
  expect(
    agent.db
      .query("SELECT name FROM sqlite_master WHERE name IN ('apply_jobs', 'checkpoints')")
      .all(),
  ).toEqual([]);
  expect(
    agent.db
      .query<{ name: string }, []>('PRAGMA table_info(conversations)')
      .all()
      .map((c) => c.name),
  ).not.toContain('finished_at');

  const base = `/api/conversations/${conv.id}`;
  const retired = [
    ['POST', 'finish'],
    ['GET', 'changes'],
    ['POST', 'changes/apply'],
    ['GET', 'checkpoints'],
    ['POST', 'checkpoints/undo/restore'],
  ] as const;
  for (const [method, path] of retired)
    expect((await agent.request(method, `${base}/${path}`)).status).toBe(404);
});

test("(b) Pi's read, write, edit and bash run through SandboxExecutionEnv; bash gets the 10-minute default", async () => {
  const { agent, conv, events, spy } = await open();
  const real = receipts();
  await agent.request('POST', `/api/conversations/${conv.id}/folder`, { path: real });
  const staging = stagingOf(agent, conv.id);
  const step = async (message: string) => {
    const before = events.events.length;
    await agent.send(conv.id, message);
    const e = await events.until(
      (x) => events.events.indexOf(x) >= before && stepItem(x) !== undefined,
    );
    await events.until(
      (x) => events.events.indexOf(x) > events.events.indexOf(e) && assistantText(x) !== undefined,
    );
    return stepItem(e);
  };

  // write and edit inside the folder copy run without asking (Balanced rules); read anywhere.
  expect(await step('write notes/todo.txt: buy stamps')).toMatchObject({
    tool: 'write',
    command: 'write notes/todo.txt',
    status: 'ok',
  });
  expect(readFileSync(join(staging, 'notes', 'todo.txt'), 'utf8')).toBe('buy stamps');
  expect(await step('edit notes/todo.txt: stamps -> envelopes')).toMatchObject({ status: 'ok' });
  expect(readFileSync(join(staging, 'notes', 'todo.txt'), 'utf8')).toBe('buy envelopes');
  const read = await step('read /work/Receipts/notes/todo.txt');
  expect(read).toMatchObject({ tool: 'read', status: 'ok' });
  expect(read?.output).toContain('buy envelopes');
  expect((await step('read missing.txt'))?.status).toBe('error');

  // bash: the ToolRunner's 10-minute default, since the model gave none.
  expect(await step('run ls notes')).toMatchObject({ status: 'ok', output: 'todo.txt\n' });
  expect(spy.execs.find((x) => x.argv[2] === 'ls notes')?.timeoutMs).toBe(10 * 60_000);
  // No step left a tracked process behind.
  expect(agent.db.query('SELECT COUNT(*) AS n FROM tool_processes').get()).toEqual({ n: 0 });

  // Sandbox free also permits scratch files outside the copy, inside the VM.
  expect(await step('write /tmp/elsewhere.txt: hi')).toMatchObject({ tool: 'write', status: 'ok' });
  expect(agent.approvals.list(conv.id)).toEqual([]);
  expect(existsSync(join(real, 'notes'))).toBe(false); // your folder is untouched
});

test('(b) a call without a ticket is refused; an unknown tool is blocked', async () => {
  const { agent } = await open();
  const ext = toolExtension('c1', { gate: allowEverything, runner: agent.runner });
  const tools = (
    ext as unknown as {
      tools: { name: string; execute: (...args: unknown[]) => Promise<unknown> }[];
    }
  ).tools;
  expect(tools.map((t) => t.name).sort()).toEqual(['bash', 'edit', 'read', 'write']);
  for (const tool of tools) {
    const result = (await tool.execute(
      { command: 'echo no', path: '/work/x' },
      { callId: 'never-checked' },
      { abortSignal: new AbortController().signal },
    )) as { isError: boolean; output: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(result.output[0]?.text).toBe('This step has no permission to run.');
  }
  const hooks = (
    ext as unknown as {
      hooks: { handlers: { beforeTool: (call: unknown) => Promise<unknown> } }[];
    }
  ).hooks;
  const blocked = await hooks[0]?.handlers.beforeTool({
    id: 'x',
    name: 'launch_rocket',
    arguments: {},
  });
  expect(blocked).toEqual({ block: 'There is no tool called launch_rocket.' });
});

test('(f) granting a forbidden folder is refused in plain words', async () => {
  const { agent, conv } = await open();
  const grant = (path: string) =>
    agent.request('POST', `/api/conversations/${conv.id}/folder`, { path });
  const refused = async (path: string, words: string) => {
    const res = await grant(path);
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(words);
  };
  await refused(homedir(), 'whole home folder');
  await refused('/', 'too wide');
  await refused(agent.dataDir, "Annex's own data");
  await refused(join(agent.dataDir, 'conversations'), "Annex's own data");
  await refused(dirname(agent.dataDir), "Annex's own data"); // it contains the data folder
  await refused(join(homedir(), 'Library', 'Keychains'), 'passwords, keys');
  await refused('/System', 'system folder');
  await refused(join(tempDir(), 'missing'), "There's no folder");
  const file = join(tempDir(), 'file.txt');
  writeFileSync(file, 'x');
  await refused(file, "isn't a folder");
  expect(agent.db.query('SELECT COUNT(*) AS n FROM workspace_roots').get()).toEqual({ n: 0 });

  // One folder per conversation.
  expect((await grant(receipts())).status).toBe(200);
  expect((await grant(receipts())).status).toBe(409);
});
