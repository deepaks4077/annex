import { afterEach, expect, mock, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import type { Topic } from '@alexagent/protocol';
import { createAlexAgent } from '../src/app.ts';
import { isHandedToMemory, type PermissionRequest } from '../src/approvals/gate.ts';
import { ApprovalService, migrateApprovals, type ToolHandOff } from '../src/approvals/service.ts';
import type { ApprovalPolicy } from '../src/config.ts';
import { createMemoryTool } from '../src/harness/memory-tool.ts';
import { validateToolHandOffs } from '../src/harness/tool-bridge.ts';
import type { MemoryToolPort, ProposeResult } from '../src/memory/types.ts';
import { openDatabase } from '../src/runtime/sqlite.ts';
import { defineHostTool, hostToolRegistration } from '../src/tools/types.ts';
import { madeTempDirs, tempDir, testConfig } from './helpers.ts';

const handOff = { tool: 'memory_write', to: 'memory', lockedText: 'skip' } satisfies ToolHandOff;
const topics: Topic[] = [
  { id: 'personal', name: 'Personal', description: 'Lasting facts', sensitive: false, sort: 0 },
  { id: 'health', name: 'Health', description: 'Health details', sensitive: true, sort: 1 },
];
const limits = { itemMinChars: 12, itemMaxChars: 234 };
const input = {
  changes: [
    { kind: 'add' as const, text: 'Keeps passwords in the keychain', topics: ['personal'] },
  ],
};
const request = {
  tool: 'memory_write',
  conversationId: 'conversation',
  toolCallId: 'call',
  runsIn: 'none',
  args: input,
} satisfies PermissionRequest;

const dbs: ReturnType<typeof openDatabase>[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function fixture(policy: ApprovalPolicy) {
  const db = openDatabase(':memory:');
  dbs.push(db);
  migrateApprovals(db);
  const awaitingUser = mock();
  const lockedRefused = mock();
  const log = mock();
  const sendFollowUp = mock(() => Promise.resolve());
  const service = new ApprovalService({
    db,
    handOffs: [handOff],
    awaitingUser,
    lockedRefused,
    sendFollowUp,
    log,
    workspaceOf: () => ({ policy, network: { presets: [] }, cwd: '/home/alex' }),
  });
  return { service, db, awaitingUser, lockedRefused, sendFollowUp, log };
}

test.each(['balanced', 'sandbox-free'] as const)(
  'memory hand-off in %s bypasses Locked text and stores no approvals',
  async (policy) => {
    const { service, db, awaitingUser, lockedRefused, sendFollowUp, log } = fixture(policy);
    for (const text of [input.changes[0]?.text, 'Home router is at 192.168.1.1']) {
      const args = { changes: [{ kind: 'add', text, topics: ['personal'] }] };
      const decision = await service.check({ ...request, args });
      expect(decision).toMatchObject({
        kind: 'allow',
        ticket: { handedTo: 'memory', tool: request.tool, toolCallId: request.toolCallId, args },
      });
      if (decision.kind !== 'allow') throw new Error('Expected a hand-off');
      expect(isHandedToMemory(decision.ticket)).toBe(true);
    }
    expect(db.query('SELECT * FROM approvals').all()).toEqual([]);
    expect(service.hasPending(request.conversationId)).toBe(false);
    expect(awaitingUser).not.toHaveBeenCalled();
    expect(lockedRefused).not.toHaveBeenCalled();
    expect(sendFollowUp).not.toHaveBeenCalled();
    const logged = [
      'tool permission handed off',
      {
        tool: request.tool,
        conversationId: request.conversationId,
        toolCallId: request.toolCallId,
      },
    ];
    expect(log.mock.calls).toEqual([logged, logged]);
  },
);

test('Locked still refuses read and web search, and the hand-off blocks a sandbox name match', async () => {
  const { service, db, lockedRefused, awaitingUser } = fixture('sandbox-free');
  for (const [tool, runsIn, args] of [
    ['read', 'vm', { path: '~/.ssh/id_rsa' }],
    ['web_search', 'none', { query: 'keychain' }],
  ] as const) {
    const decision = await service.check({ ...request, tool, runsIn, args });
    if (decision.kind !== 'block') throw new Error('Expected a Locked refusal');
    expect(decision.message).toContain('Do not retry it');
  }
  expect(lockedRefused).toHaveBeenCalledTimes(2);
  expect(await service.check({ ...request, runsIn: 'vm', args: {} })).toEqual({
    kind: 'block',
    message: 'This tool must run without a sandbox.',
  });
  expect(awaitingUser).not.toHaveBeenCalled();
  expect(db.query('SELECT * FROM approvals').all()).toEqual([]);
});

test('startup validates hand-offs against unique, app-local host registrations', () => {
  const propose: MemoryToolPort['propose'] = () => ({ refused: 'memory_off' });
  const tool = createMemoryTool({ propose }, topics, limits);
  const sandboxDefinition = defineHostTool({
    ...tool,
    runsIn: 'vm' as 'none',
  });

  expect(() => validateToolHandOffs([handOff], [tool])).not.toThrow();
  expect(() => validateToolHandOffs([handOff], [])).toThrow('unique host tool');
  expect(() => validateToolHandOffs([handOff], [tool, tool])).toThrow('unique host tool');
  expect(() => validateToolHandOffs([handOff], [sandboxDefinition])).toThrow('runsIn');
  expect(() =>
    validateToolHandOffs(
      [{ ...handOff, tool: 'read' }],
      [defineHostTool({ ...tool, name: 'read' })],
    ),
  ).toThrow('unique host tool');
});

test('app startup rejects a second host registration named memory_write', async () => {
  const runtimeDir = mkdtempSync('/tmp/ma');
  madeTempDirs.add(runtimeDir);
  const duplicate = createMemoryTool(
    { propose: () => ({ refused: 'memory_off' }) },
    topics,
    limits,
  );
  const config = testConfig(tempDir(), { port: 54220, secrets: 'env', runtimeDir });
  const result: unknown = await createAlexAgent(config, () => undefined, {
    hostTools: [duplicate],
  }).then(
    async (app) => {
      await app.close({ drainMs: 0 });
    },
    (error: unknown) => error,
  );
  expect(result).toMatchObject({
    message: 'Approval hand-off requires a unique host tool with runsIn "none": memory_write',
  });
});

test('memory_write forwards the ticket and parsed input, then renders stored results without input text', async () => {
  const { service } = fixture('balanced');
  const decision = await service.check(request);
  if (decision.kind !== 'allow') throw new Error('Expected a hand-off');
  const propose = mock<MemoryToolPort['propose']>();
  const registration = hostToolRegistration(createMemoryTool({ propose }, topics, limits));
  const prepared = registration.prepare(input);
  if (!prepared.success) throw new Error('Expected valid input');
  expect(prepared.summary()).toBe('memory');
  expect(registration).toMatchObject({
    name: 'memory_write',
    runsIn: 'none',
    replaySafe: true,
    content: 'other',
  });
  const expected = [
    [
      { cardId: 'c_12' },
      true,
      "Shown to the person as a card (c_12). It is NOT saved yet: don't say it's saved. Your reply ends here; their decision will be sent to you as a message.",
    ],
    [{ saved: 'm_31' }, true, 'Saved as m_31. The person sees a note and can undo it.'],
    [{ refused: 'already_saved', memoryId: 'm_31' }, true, 'Already saved as m_31.'],
    [{ refused: 'memory_off' }, false, 'Memory is off'],
    [{ refused: 'looks_like_secret' }, false, 'Looks like a secret'],
    [{ refused: 'too_short' }, false, 'Too short (under 12 characters)'],
    [{ refused: 'too_long' }, false, 'Too long (over 234 characters)'],
    [{ refused: 'unknown_topic' }, false, 'Unknown topic: use one of: personal, health.'],
    [{ refused: 'unknown_memory' }, false, 'Unknown memory'],
    [{ refused: 'no_longer_exists' }, false, 'No longer exists'],
    [{ refused: 'bad_input' }, false, 'Invalid memory arguments'],
    [
      { refused: 'bad_input', detail: 'invalid_text', index: 0 },
      false,
      'changes[0]: text must use valid Unicode.',
    ],
    [{ refused: 'bad_input', detail: 'invalid_reason' }, false, 'reason must use valid Unicode.'],
    ...(['memory_full', 'still_too_full'] as const).map(
      (refused) =>
        [
          { refused, wouldUse: 5240, limit: 5000 },
          false,
          'Memory is full: this would use 5,240 of 5,000 tokens. Make room first: call memory_write once with this change plus changes that merge, shorten or forget other memories (stale ones first), and set makesRoomFor.',
        ] as const,
    ),
  ] as const satisfies readonly (readonly [ProposeResult, boolean, string])[];
  const ctx = {
    conversationId: request.conversationId,
    toolCallId: request.toolCallId,
    ticket: decision.ticket,
    signal: new AbortController().signal,
  };
  for (const [result, ok, text] of expected) {
    propose.mockReturnValueOnce(result);
    expect(await prepared.run(ctx)).toEqual({
      ok,
      text,
      details: {},
      ...('cardId' in result ? { endsReply: true } : {}),
    });
    expect(propose.mock.lastCall?.[0]).toBe(decision.ticket);
    expect(propose.mock.lastCall?.[1]).toEqual(input);
  }
  propose.mockImplementationOnce(() => {
    throw new Error('Private proposal text');
  });
  expect(await prepared.run(ctx)).toEqual({
    ok: false,
    text: "Memory isn't available right now.",
    details: {},
  });
  expect(propose).toHaveBeenCalledTimes(expected.length + 1);
});
