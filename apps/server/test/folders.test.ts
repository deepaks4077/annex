import { afterEach, expect, mock, test } from 'bun:test';
import { allowEverything, type PermissionGate } from '../src/approvals/gate.ts';
import { toolExtension } from '../src/harness/tool-bridge.ts';
import { startAgent, type TestAgent } from './helpers.ts';
import { assistantText, spiedSandbox, stepItem } from './tool-helpers.ts';

let activeAgent: TestAgent | undefined;
afterEach(async () => {
  await activeAgent?.dispose();
  activeAgent = undefined;
});

async function open() {
  const spy = spiedSandbox();
  const agent = await startAgent(undefined, { policy: 'balanced' }, spy.parts);
  activeAgent = agent;
  const conv = await agent.create();
  const events = agent.events(conv.id);
  await events.until((e) => e.type === 'snapshot');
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
  return { agent, conv, spy, step };
}

test("(b) Pi's read, write, edit and bash run through SandboxExecutionEnv; bash gets the 10-minute default", async () => {
  const { agent, conv, spy, step } = await open();

  // write and edit inside Shared run without asking (Balanced rules); read anywhere.
  expect(await step('write shared/notes/todo.txt: buy stamps')).toMatchObject({
    tool: 'write',
    command: 'write shared/notes/todo.txt',
    status: 'ok',
  });
  expect(await step('edit shared/notes/todo.txt: stamps -> envelopes')).toMatchObject({
    status: 'ok',
  });
  const read = await step('read /home/alex/shared/notes/todo.txt');
  expect(read).toMatchObject({ tool: 'read', status: 'ok' });
  expect(read?.output).toContain('buy envelopes');
  expect((await step('read missing.txt'))?.status).toBe('error');

  // bash: the ToolRunner's 10-minute default, since the model gave none.
  expect(await step('run ls shared/notes')).toMatchObject({ status: 'ok', output: 'todo.txt\n' });
  expect(spy.execs.find((x) => x.argv[2] === 'ls shared/notes')?.timeoutMs).toBe(10 * 60_000);
  // No step left a tracked process behind.
  expect(agent.db.query('SELECT COUNT(*) AS n FROM tool_processes').get()).toEqual({ n: 0 });

  expect(agent.approvals.list(conv.id)).toEqual([]);
});

test('file tools expand a home-relative path before checking permissions and opening the file', async () => {
  const { agent, conv, step } = await open();
  expect(await step('write ~/shared/todo.txt: buy stamps')).toMatchObject({ status: 'ok' });
  expect(await step('edit ~/shared/todo.txt: stamps -> envelopes')).toMatchObject({ status: 'ok' });
  expect(await step('read ~/shared/todo.txt')).toMatchObject({ status: 'ok' });
  expect((await step('read /home/alex/shared/todo.txt'))?.output).toContain('buy envelopes');
  expect(agent.approvals.list(conv.id)).toEqual([]);
});

test('(b) a call without a ticket is refused; an unknown tool is blocked', async () => {
  const { agent } = await open();
  const check = mock<PermissionGate['check']>((request) => allowEverything.check(request));
  const ext = toolExtension('c1', { gate: { check }, runner: agent.runner });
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
  expect(check).not.toHaveBeenCalled();
});
