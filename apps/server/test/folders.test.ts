/**
 * MVP stage 2, build step 3: folder grant, staging copy, Pi's built-in tools in the
 * sandbox, finish, review, apply with an undo point, restore, and delete. Scripted model and fake
 * SandboxManager only (D20). Every folder here is a temp folder; nothing touches a real home folder.
 */
import { afterEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ApplyResult, ChangeSet, Checkpoint, GrantFolderResponse } from '@alexagent/protocol';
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

test('(a) scenario steps 1-3, 5, 6, 8: grant → ls → free write → Finish → review → Apply → Restore → Delete', async () => {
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

  // 5. Finish: the sandbox is stopped; the review shows summary.csv as added.
  const finished = await json<{ hasChanges: boolean }>(
    agent.request('POST', `/api/conversations/${conv.id}/finish`),
  );
  expect(finished.hasChanges).toBe(true);
  expect(spy.fake.status(agentId ?? ('' as never))?.state).toBe('stopped');
  expect(spy.activity.at(-1)?.activity).toBe('finished');
  expect(agent.service.get(conv.id).finishedAt).toBeTruthy();
  const changes = await json<ChangeSet>(
    agent.request('GET', `/api/conversations/${conv.id}/changes`),
  );
  expect(changes).toMatchObject({ added: ['summary.csv'], changed: [], deleted: [], rejected: [] });

  // Apply takes an undo point of the real folder first, then merges.
  const applied = await json<ApplyResult>(
    agent.request('POST', `/api/conversations/${conv.id}/changes/apply`, {
      version: changes.version,
    }),
  );
  expect(applied.applied).toEqual(['summary.csv']);
  const cpEvent = await events.until((e) => e.type === 'checkpoint');
  expect(cpEvent.type === 'checkpoint' ? cpEvent.checkpoint.id : undefined).toBe(
    applied.checkpointId ?? undefined,
  );
  expect(readFileSync(join(real, 'summary.csv'), 'utf8')).toBe('receipt\napril.txt\nmarch.txt\n');
  const list = await json<Checkpoint[]>(
    agent.request('GET', `/api/conversations/${conv.id}/checkpoints`),
  );
  expect(list.map((c) => c.label)).toEqual(['Before applying changes']);
  expect(
    (await json<ChangeSet>(agent.request('GET', `/api/conversations/${conv.id}/changes`))).added,
  ).toEqual([]);

  // 6. Undo: restoring the undo point removes the file again; the review offers it again.
  const restore = await agent.request(
    'POST',
    `/api/conversations/${conv.id}/checkpoints/${applied.checkpointId ?? ''}/restore`,
  );
  expect(restore.status).toBe(200);
  expect(existsSync(join(real, 'summary.csv'))).toBe(false);
  expect(readFileSync(join(real, 'march.txt'), 'utf8')).toBe('coffee 3.50\n');
  expect(
    (await json<ChangeSet>(agent.request('GET', `/api/conversations/${conv.id}/changes`))).added,
  ).toEqual(['summary.csv']);
  expect(
    (await json<Checkpoint[]>(agent.request('GET', `/api/conversations/${conv.id}/checkpoints`)))
      .length,
  ).toBe(2); // the state before the restore was saved too

  // Apply after Restore really applies again (the review is new, not the one already applied).
  const again = await json<ChangeSet>(
    agent.request('GET', `/api/conversations/${conv.id}/changes`),
  );
  expect(again.version).not.toBe(changes.version);
  const stale = await agent.request('POST', `/api/conversations/${conv.id}/changes/apply`, {
    version: changes.version,
  });
  // Repeating the request already done just returns its saved result and changes nothing.
  expect(((await stale.json()) as ApplyResult).checkpointId).toBe(applied.checkpointId);
  expect(existsSync(join(real, 'summary.csv'))).toBe(false);
  const reapplied = await json<ApplyResult>(
    agent.request('POST', `/api/conversations/${conv.id}/changes/apply`, {
      version: again.version,
    }),
  );
  expect(reapplied.applied).toEqual(['summary.csv']);
  expect(reapplied.checkpointId).not.toBe(applied.checkpointId);
  expect(readFileSync(join(real, 'summary.csv'), 'utf8')).toBe('receipt\napril.txt\nmarch.txt\n');

  // 8. Delete: the record, the agent, the copy, the undo points and the sandbox go; your folder stays.
  events.close();
  expect((await agent.request('DELETE', `/api/conversations/${conv.id}`)).status).toBe(204);
  expect(existsSync(join(stagingDirFor(agent.dataDir), conv.id))).toBe(false);
  expect(existsSync(join(agent.dataDir, 'checkpoints', conv.id))).toBe(false);
  expect(agent.db.query('SELECT COUNT(*) AS n FROM checkpoints').get()).toEqual({ n: 0 });
  expect(agent.db.query('SELECT COUNT(*) AS n FROM workspace_roots').get()).toEqual({ n: 0 });
  expect(agent.service.agentOf(conv.id)).toBeUndefined();
  expect(spy.destroyed).toEqual([agentId as AgentId]);
  expect(existsSync(join(real, 'march.txt'))).toBe(true);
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

test('(c) a link in the copy that points outside it is listed as rejected and never followed on Apply', async () => {
  const { agent, conv } = await open();
  const real = receipts();
  await agent.request('POST', `/api/conversations/${conv.id}/folder`, { path: real });
  const staging = stagingOf(agent, conv.id);
  const outside = tempDir('alexagent-outside-');
  writeFileSync(join(outside, 'secret.txt'), 'private\n');
  // What a tricked agent could leave in its copy:
  symlinkSync(join(outside, 'secret.txt'), join(staging, 'steal.txt'));
  symlinkSync(outside, join(staging, 'linked'));
  writeFileSync(join(staging, 'march.txt'), 'coffee 4.00\n');

  await agent.request('POST', `/api/conversations/${conv.id}/finish`);
  const changes = await json<ChangeSet>(
    agent.request('GET', `/api/conversations/${conv.id}/changes`),
  );
  expect(changes.changed).toEqual(['march.txt']);
  expect(changes.added).toEqual([]);
  expect(changes.rejected.map((r) => r.path)).toEqual(['linked', 'steal.txt']);
  expect(changes.rejected[0]?.reason).toContain('link');

  const applied = await json<ApplyResult>(
    agent.request('POST', `/api/conversations/${conv.id}/changes/apply`, {
      version: changes.version,
    }),
  );
  expect(applied.applied).toEqual(['march.txt']);
  expect(readFileSync(join(real, 'march.txt'), 'utf8')).toBe('coffee 4.00\n');
  expect(existsSync(join(real, 'steal.txt'))).toBe(false);
  expect(existsSync(join(real, 'linked'))).toBe(false);
  expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('private\n');
});

test('(d) Apply is refused (409) if the real folder changed since the review; the same Apply twice is a no-op', async () => {
  const { agent, conv } = await open();
  const real = receipts();
  await agent.request('POST', `/api/conversations/${conv.id}/folder`, { path: real });
  const staging = stagingOf(agent, conv.id);
  writeFileSync(join(staging, 'may.txt'), 'lunch 9.00\n');
  writeFileSync(join(staging, 'april.txt'), 'books 15.00\n');
  await agent.request('POST', `/api/conversations/${conv.id}/finish`);
  const seen = await json<ChangeSet>(agent.request('GET', `/api/conversations/${conv.id}/changes`));
  expect(seen).toMatchObject({ added: ['may.txt'], changed: ['april.txt'] });

  // You edit the real april.txt yourself before pressing Apply.
  writeFileSync(join(real, 'april.txt'), 'books 13.00\n');
  const stale = await agent.request('POST', `/api/conversations/${conv.id}/changes/apply`, {
    version: seen.version,
  });
  expect(stale.status).toBe(409);
  expect(readFileSync(join(real, 'april.txt'), 'utf8')).toBe('books 13.00\n');
  expect(existsSync(join(real, 'may.txt'))).toBe(false);

  // The new review never overwrites your edit: april.txt is rejected, may.txt can still go in.
  const fresh = await json<ChangeSet>(
    agent.request('GET', `/api/conversations/${conv.id}/changes`),
  );
  expect(fresh.added).toEqual(['may.txt']);
  expect(fresh.rejected).toEqual([
    { path: 'april.txt', reason: 'it was also changed in your folder since it was copied' },
  ]);
  const apply = () =>
    json<ApplyResult>(
      agent.request('POST', `/api/conversations/${conv.id}/changes/apply`, {
        version: fresh.version,
      }),
    );
  const first = await apply();
  const second = await apply();
  expect(second).toEqual(first);
  expect(first.applied).toEqual(['may.txt']);
  expect(agent.workspace.checkpoints(conv.id)).toHaveLength(1); // one undo point, not two
  expect(readFileSync(join(real, 'april.txt'), 'utf8')).toBe('books 13.00\n');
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
