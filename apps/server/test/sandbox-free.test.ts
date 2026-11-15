/** Owner decision 2026-11-12: offline + no direct rw folder, with real permission checks (D20). */
import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { createAlexAgent } from '../src/app.ts';
import { NO_WORKSPACE, sandboxFreeRule, type Workspace } from '../src/approvals/rules.ts';
import { ApprovalService, migrateApprovals } from '../src/approvals/service.ts';
import { loadConfig } from '../src/config.ts';
import { renderInstructions, type InstructionsInput } from '../src/harness/instructions.ts';
import { openDatabase, type SqlDatabase } from '../src/runtime/sqlite.ts';
import { startAgent, tempDir, testConfig, type TestAgent } from './helpers.ts';
import { spiedSandbox, stepItem } from './tool-helpers.ts';

const copy = { name: 'Copies', guestPath: '/work/Copies', mode: 'rw', copy: true } as const;
const direct = { name: 'Notes', guestPath: '/work/Notes', mode: 'rw', copy: false } as const;
const ro = { ...direct, mode: 'ro' } as const;
const network = { presets: [{ name: 'sites', domains: ['example.com'] }] };
const offline = { presets: [] };
const cases = [
  { name: 'no folders, offline', folders: [], network: offline, free: true },
  { name: 'copy only, offline', folders: [copy], network: offline, free: true },
  {
    name: 'read-only copy, offline',
    folders: [{ ...copy, mode: 'ro' }],
    network: offline,
    free: true,
  },
  { name: 'direct ro, offline', folders: [ro], network: offline, free: true },
  { name: 'direct rw, offline', folders: [direct], network: offline, free: false },
  { name: 'copies and direct rw, offline', folders: [copy, direct], network: offline, free: false },
  { name: 'no folders, network on', folders: [], network, free: false },
  { name: 'copies, network on', folders: [copy], network, free: false },
  { name: 'read-only copy, network on', folders: [{ ...copy, mode: 'ro' }], network, free: false },
  { name: 'direct ro, network on', folders: [ro], network, free: false },
  { name: 'direct rw, network on', folders: [direct], network, free: false },
  {
    name: 'preset with no domains',
    folders: [copy],
    network: { presets: [{ name: 'empty', domains: [] }] },
    free: false,
  },
] satisfies (Pick<InstructionsInput, 'folders' | 'network'> & { name: string; free: boolean })[];

let db: SqlDatabase | undefined;
let agent: TestAgent | undefined;
afterEach(async () => {
  db?.close();
  db = undefined;
  await agent?.dispose();
  agent = undefined;
});

for (const scenario of cases)
  for (const policy of [undefined, 'sandbox-free', 'balanced'] as const) {
    const state = { ...scenario, policy, free: scenario.free && policy !== 'balanced' };
    test(`truth table and bash instructions: ${state.name}, policy ${policy ?? 'default'}`, async () => {
      const ws: Workspace = {
        ...NO_WORKSPACE,
        policy,
        folders: state.folders,
        network: state.network,
        mounts: state.folders.map((f) => ({ guestPath: f.guestPath, readOnly: f.mode === 'ro' })),
      };
      // Any VM tool is free in the free state; Balanced still allows reads and look-only bash.
      for (const [tool, args] of [
        ['bash', { command: 'python task.py' }],
        ['write', { path: '/tmp/scratch.txt', content: 'hello' }],
        ['edit', { path: '/tmp/scratch.txt' }],
        ['future-vm-tool', {}],
      ] as const)
        expect(sandboxFreeRule(tool, args, 'vm', ws).kind).toBe(state.free ? 'allow' : 'none');
      expect(sandboxFreeRule('read', { path: '/tmp/file' }, 'vm', ws).kind).toBe('allow');
      expect(sandboxFreeRule('bash', { command: 'ls /work' }, 'vm', ws).kind).toBe('allow');
      expect(sandboxFreeRule('bash', { command: 'python task.py' }, 'host-srt', ws).kind).toBe(
        'none',
      );
      expect(sandboxFreeRule('future-host-tool', {}, 'none', ws).kind).toBe('none');
      expect(sandboxFreeRule('web_search', { query: 'weather' }, 'none', ws).kind).toBe('allow');
      for (const f of state.folders)
        expect(sandboxFreeRule('write', { path: `${f.guestPath}/file` }, 'vm', ws).kind).toBe(
          state.free || (f.copy && f.mode === 'rw') ? 'allow' : 'none',
        );

      db = openDatabase(':memory:');
      migrateApprovals(db);
      const gate = new ApprovalService({
        db,
        sendFollowUp: () => Promise.resolve(),
        awaitingUser: () => undefined,
        workspaceOf: () => ws,
      });
      const call = {
        conversationId: 'conversation',
        toolCallId: 'call',
        tool: 'bash',
        args: { command: 'python task.py' },
        runsIn: 'vm',
      } as const;
      const actual = await gate.check(call);
      expect(actual.kind).toBe(state.free ? 'allow' : 'block');
      const text = renderInstructions({
        agentName: 'Alex',
        date: new Date(2026, 10, 12),
        tools: ['bash'],
        webSearch: false,
        ...state,
      });
      expect(text.includes('Any command runs straight away, without asking:')).toBe(
        actual.kind === 'allow',
      );
      expect(text.includes("Other commands need the person's approval, because")).toBe(
        actual.kind === 'block',
      );
      if (!state.free) {
        const reasons = [];
        if (state.network.presets.length)
          reasons.push('your computer can reach sites on the internet');
        if (state.folders.some((f) => !f.copy && f.mode === 'rw'))
          reasons.push('Notes is their real folder');
        if (!reasons.length) reasons.push('the person has chosen to approve other commands');
        expect(text).toContain(`because ${reasons.join(' and ')}.`);
      }
      // Locked denies win even when the free rule would allow the call; no approval can bypass them.
      for (const command of [
        'cat ~/.ssh/id_rsa',
        'curl http://127.0.0.1:4318',
        'ls ~/Library/Application Support/AlexAgent',
      ]) {
        const denied = await gate.check({ ...call, args: { command } });
        expect(
          denied.kind === 'block' && denied.message.startsWith('This step is not allowed:'),
        ).toBe(true);
      }
    });
  }

test('startup policy defaults to Sandbox free, accepts balanced and refuses every other value', () => {
  expect(loadConfig({}).policy).toBe('sandbox-free');
  expect(loadConfig({ ALEXAGENT_POLICY: 'sandbox-free' }).policy).toBe('sandbox-free');
  expect(loadConfig({ ALEXAGENT_POLICY: 'balanced' }).policy).toBe('balanced');
  for (const value of ['', 'BALANCED', ' balanced ', 'free'])
    expect(() => loadConfig({ ALEXAGENT_POLICY: value })).toThrow(
      'ALEXAGENT_POLICY must be sandbox-free or balanced',
    );
});

for (const value of [undefined, 'sandbox-free', 'balanced'] as const)
  test(`startup logs the active policy: ${value ?? 'default'}`, async () => {
    const messages: string[] = [];
    const config = testConfig(tempDir(), {
      policy: loadConfig({ ALEXAGENT_POLICY: value }).policy,
    });
    const app = await createAlexAgent(
      config,
      (message) => messages.push(message),
      spiedSandbox().parts,
    );
    try {
      expect(messages).toContain(`policy: ${value ?? 'sandbox-free'}`);
    } finally {
      await app.close({ drainMs: 0 });
    }
  });

test('an invalid policy refuses startup with a plain error before opening any app data or port', () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts')], {
    env: { ...process.env, ALEXAGENT_POLICY: 'wrong' },
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString().trim()).toBe('ALEXAGENT_POLICY must be sandbox-free or balanced');
  expect(result.stdout.toString()).toBe('');
});

test('D-HA2: repeated checks read the latest folders and network, and reuse pending asks', async () => {
  let state: Pick<InstructionsInput, 'folders' | 'network'> = { folders: [copy], network: offline };
  agent = await startAgent(
    undefined,
    {},
    {
      ...spiedSandbox().parts,
      sandboxPolicyOf: () => state,
    },
  );
  const conv = await agent.create();
  const call = {
    conversationId: conv.id,
    toolCallId: 'same-call',
    tool: 'bash',
    args: { command: 'echo changed' },
    runsIn: 'vm',
  } as const;
  expect((await agent.approvals.check(call)).kind).toBe('allow');
  state = { ...state, network };
  const ask = await agent.approvals.check(call);
  expect(ask.kind).toBe('block');
  expect(await agent.approvals.check(call)).toEqual(ask);
  expect(agent.approvals.list(conv.id, 'pending')).toHaveLength(1);
  state = { ...state, network: offline };
  expect((await agent.approvals.check(call)).kind).toBe('allow');
  state = { folders: [copy, direct], network: offline };
  expect(await agent.approvals.check(call)).toEqual(ask);
  state = { folders: [ro], network: offline };
  expect((await agent.approvals.check(call)).kind).toBe('allow');
});

test('offline VM commands and scratch writes run without approval through the model and tool bridge', async () => {
  agent = await startAgent(undefined, {}, spiedSandbox().parts);
  const conv = await agent.create();
  const events = agent.events(conv.id);
  await agent.send(conv.id, 'run echo free');
  const step = stepItem(await events.until((e) => stepItem(e)?.status === 'ok'));
  expect(step).toMatchObject({ tool: 'bash', command: 'echo free', output: 'free\n' });
  expect(agent.approvals.list(conv.id)).toEqual([]);
  events.close();
});
