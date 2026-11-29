import { expect, test } from 'bun:test';
import { IDLE_LIVE, type Approval, type Message, type Step } from '@alexagent/protocol';
import { initialState, reduce, timeline } from '../src/state/conversation-state.ts';
import { convertEntry } from '../src/candidates/studio/assistant-runtime.ts';
import { groupActivity } from '../src/candidates/studio/activity.ts';

const message: Message = {
  id: 'saved',
  role: 'assistant',
  text: '$$x^2$$',
  createdAt: 1,
  status: 'done',
};
const step: Step = {
  toolCallId: 'tool-id',
  tool: 'bash',
  command: 'echo "<script>x</script>"',
  output: '<script>x</script>',
  exitCode: 0,
  status: 'ok',
  truncated: false,
};

test('SSE live text stays provisional, then the server commit replaces it exactly once', () => {
  let state = reduce(initialState, {
    type: 'event',
    event: { type: 'live', live: { ...IDLE_LIVE, running: true, text: '$$x^' }, queued: [] },
  });
  expect(timeline(state).map(convertEntry)[0]?.status?.type).toBe('running');
  state = reduce(state, { type: 'event', event: { type: 'item', item: message } });
  state = reduce(state, { type: 'event', event: { type: 'live', live: IDLE_LIVE, queued: [] } });
  const projected = timeline(state).map(convertEntry);
  expect(projected).toHaveLength(1);
  expect(projected[0]).toMatchObject({
    id: 'saved',
    status: { type: 'complete' },
    content: [{ type: 'text', text: '$$x^2$$' }],
  });
});

test('server acknowledgement removes the pending user message before projection', () => {
  let state = reduce(initialState, {
    type: 'send',
    pending: { requestId: 'request', content: 'once', createdAt: 1, state: 'sending' },
  });
  expect(timeline(state).map(convertEntry)).toHaveLength(1);
  state = reduce(state, {
    type: 'event',
    event: {
      type: 'item',
      item: { ...message, id: 'user', role: 'user', text: 'once', requestId: 'request' },
    },
  });
  expect(timeline(state).map(convertEntry)).toMatchObject([
    { id: 'user', role: 'user', content: [{ type: 'text', text: 'once' }] },
  ]);
});

test('tool calls are display-only parts retaining exact source and server result', () => {
  const projected = convertEntry({
    kind: 'message',
    key: 'tool-message',
    message: { ...message, step },
  });
  expect(projected).toMatchObject({
    role: 'assistant',
    content: [
      {
        type: 'tool-call',
        toolCallId: 'tool-id',
        args: { command: step.command },
        result: step.output,
      },
    ],
  });
  expect(
    convertEntry({ kind: 'step', key: 'live-step', step: { ...step, status: 'running' } }),
  ).toMatchObject({ status: { type: 'running' } });
});

test('approval part preserves the server identity and exact request without granting local execution', () => {
  const approval: Approval = {
    id: 'approval-id',
    conversationId: 'conversation',
    tool: 'bash',
    command: 'echo a\u202Eb',
    folder: '/tmp',
    status: 'pending',
    createdAt: '2026-11-12T00:00:00Z',
  };
  const entry = { kind: 'approval' as const, key: 'approval', approval };
  const projected = convertEntry(entry);
  expect(projected).toMatchObject({
    status: { type: 'running' },
    content: [
      {
        type: 'tool-call',
        toolName: 'alexagent_approval',
        artifact: entry,
        args: { command: approval.command },
      },
    ],
  });
});

test('activity projection keeps adjacent tools together and notes and approvals as boundaries', () => {
  const approval: Approval = {
    id: 'approval-boundary',
    conversationId: 'conversation',
    tool: 'bash',
    command: 'echo wait',
    folder: '/work',
    status: 'pending',
    createdAt: '2026-11-12T00:00:00Z',
  };
  const grouped = groupActivity([
    { kind: 'step', key: 'first', step },
    {
      kind: 'message',
      key: 'second',
      message: { ...message, step: { ...step, toolCallId: 'second' } },
    },
    { kind: 'approval', key: 'approval', approval },
    { kind: 'step', key: 'third', step: { ...step, toolCallId: 'third' } },
    {
      kind: 'message',
      key: 'note',
      message: { ...message, role: 'note', text: 'Spending limit reached' },
    },
  ]);
  expect(grouped.map((entry) => entry.kind)).toEqual([
    'activity',
    'approval',
    'activity',
    'message',
  ]);
  const first = grouped[0];
  if (first?.kind !== 'activity') throw new Error('Expected grouped activity');
  const projected = convertEntry({ ...first, answerRunning: true });
  expect(projected).toMatchObject({
    id: 'activity-tool-id',
    status: { type: 'running' },
    content: [
      {
        type: 'tool-call',
        toolName: 'alexagent_activity',
        artifact: { steps: [step, { ...step, toolCallId: 'second' }] },
      },
    ],
  });
  expect(convertEntry(first).status?.type).toBe('complete');
  const note = grouped.at(-1);
  if (!note) throw new Error('Expected trailing note');
  expect(convertEntry(note).content).toEqual([{ type: 'text', text: 'Spending limit reached' }]);
});
