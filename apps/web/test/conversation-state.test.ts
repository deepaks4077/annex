import { describe, expect, test } from 'bun:test';
import {
  IDLE_LIVE,
  PROTOCOL_VERSION,
  type ConversationSummary,
  type Message,
} from '@alexagent/protocol';
import {
  failureText,
  initialState,
  reduce,
  timeline,
  approvalFollowUp,
  type ConversationState,
} from '../src/state/conversation-state.ts';

const conversation: ConversationSummary = {
  id: 'c1',
  title: 'T',
  model: 'scripted/scripted-1',
  status: 'idle',
  createdAt: '2026-11-11T00:00:00Z',
  lastActiveAt: '2026-11-11T00:00:00Z',
  preview: null,
};
const user = (id: string, requestId?: string): Message => ({
  id,
  role: 'user',
  text: 'hi',
  createdAt: 1,
  status: 'done',
  ...(requestId ? { requestId } : {}),
});
const snapshot = (items: Message[] = []): ConversationState =>
  reduce(initialState, {
    type: 'event',
    event: {
      type: 'snapshot',
      protocolVersion: PROTOCOL_VERSION,
      conversation,
      items,
      hasEarlier: false,
      live: IDLE_LIVE,
      queued: [],
      pendingApprovals: [],
      sandbox: null,
    },
  });

describe('conversation state', () => {
  test('a send during an answer shows waiting while the HTTP request is still pending', () => {
    const pending = {
      requestId: 'r-wait',
      content: 'Also, 12 times 12?',
      state: 'sending' as const,
      createdAt: 0,
      waitingForAnswer: true,
    };
    let s = reduce(
      { ...snapshot(), live: { ...IDLE_LIVE, running: true } },
      { type: 'send', pending },
    );
    expect(timeline(s).at(-1)?.kind).toBe('queued');
    expect(s.pending).toHaveLength(1);
    s = reduce(s, {
      type: 'send-failed',
      requestId: pending.requestId,
      error: 'Network unavailable',
    });
    expect(timeline(s).at(-1)?.kind).toBe('pending');
  });
  test('snapshot makes the connection live', () => {
    expect(snapshot().connection).toBe('live');
  });

  test('an unknown protocol version asks for a reload', () => {
    const s = reduce(initialState, {
      type: 'event',
      event: {
        type: 'snapshot',
        protocolVersion: 999,
        conversation,
        items: [],
        hasEarlier: false,
        live: IDLE_LIVE,
        queued: [],
        pendingApprovals: [],
        sandbox: null,
      },
    });
    expect(s.connection).toBe('outdated');
  });

  test('a sending message disappears once the saved one arrives (same requestId)', () => {
    let s = reduce(snapshot(), {
      type: 'send',
      pending: { requestId: 'r1', content: 'hi', state: 'sending', createdAt: 0 },
    });
    expect(timeline(s).map((e) => e.kind)).toEqual(['pending']);
    s = reduce(s, { type: 'event', event: { type: 'item', item: user('1', 'r1') } });
    expect(s.pending).toEqual([]);
    expect(timeline(s).map((e) => e.kind)).toEqual(['message']);
  });

  test('a queued message also replaces the sending copy', () => {
    let s = reduce(snapshot(), {
      type: 'send',
      pending: { requestId: 'r2', content: 'x', state: 'sending', createdAt: 0 },
    });
    s = reduce(s, {
      type: 'event',
      event: {
        type: 'live',
        live: { ...IDLE_LIVE, running: true },
        queued: [{ id: 'q', text: 'x', requestId: 'r2' }],
      },
    });
    expect(timeline(s).map((e) => e.kind)).toEqual(['live', 'queued']);
  });

  test('approval cards come from the snapshot and follow approval events', () => {
    const approval = {
      id: '0b9d3a4e-5f8e-4a6b-9b1c-2d3e4f5a6b7c',
      conversationId: 'c',
      tool: 'bash',
      command: 'touch notes.txt',
      folder: '/work',
      status: 'pending' as const,
      createdAt: '2026-11-11T00:00:00Z',
    };
    let s = reduce(snapshot(), {
      type: 'event',
      event: { type: 'approval', approval },
    });
    expect(timeline(s).map((e) => e.kind)).toEqual(['approval']);
    s = reduce(s, {
      type: 'event',
      event: { type: 'approval', approval: { ...approval, status: 'approved' } },
    });
    expect(timeline(s)).toEqual([]);
    expect(approvalFollowUp(`Approved ${approval.id}`)).toEqual({ decision: 'approved' });
    expect(approvalFollowUp(`Declined ${approval.id}: not now`)).toEqual({
      decision: 'declined',
      note: 'not now',
    });
    expect(approvalFollowUp('Approved, thanks')).toBeNull();
  });

  test('a running step is drawn as a step, without the "Thinking…" line', () => {
    const step = {
      toolCallId: 'c1',
      tool: 'bash',
      command: 'ls /',
      status: 'running' as const,
      output: 'bin\n',
      exitCode: null,
      truncated: false,
    };
    const s = reduce(snapshot(), {
      type: 'event',
      event: { type: 'live', live: { ...IDLE_LIVE, running: true, steps: [step] }, queued: [] },
    });
    const entries = timeline(s);
    expect(entries.map((e) => e.kind)).toEqual(['step']);
    expect(entries[0]?.kind === 'step' && entries[0].step.command).toBe('ls /');
  });

  test('reconnect snapshot prunes messages the server already has', () => {
    let s = reduce(snapshot(), {
      type: 'send',
      pending: { requestId: 'r3', content: 'x', state: 'sending', createdAt: 0 },
    });
    s = reduce(s, { type: 'connection', connection: 'reconnecting' });
    s = reduce(s, {
      type: 'event',
      event: {
        type: 'snapshot',
        protocolVersion: PROTOCOL_VERSION,
        conversation,
        items: [user('9', 'r3')],
        hasEarlier: false,
        live: IDLE_LIVE,
        queued: [],
        pendingApprovals: [],
        sandbox: null,
      },
    });
    expect(s.pending).toEqual([]);
    expect(s.connection).toBe('live');
  });

  test('duplicate items are ignored', () => {
    const s = snapshot([user('1')]);
    expect(reduce(s, { type: 'event', event: { type: 'item', item: user('1') } })).toBe(s);
  });

  test('failed sends can be retried or discarded', () => {
    let s = reduce(snapshot(), {
      type: 'send',
      pending: { requestId: 'r4', content: 'x', state: 'sending', createdAt: 0 },
    });
    s = reduce(s, { type: 'send-failed', requestId: 'r4', error: 'offline' });
    expect(s.pending[0]?.state).toBe('failed');
    s = reduce(s, { type: 'send-retry', requestId: 'r4' });
    expect(s.pending[0]).toEqual({ requestId: 'r4', content: 'x', state: 'sending', createdAt: 0 });
    s = reduce(s, { type: 'discard', requestId: 'r4' });
    expect(s.pending).toEqual([]);
  });

  test('deleted is final', () => {
    let s = reduce(snapshot(), { type: 'event', event: { type: 'deleted' } });
    s = reduce(s, { type: 'connection', connection: 'reconnecting' });
    expect(s.connection).toBe('deleted');
  });

  test('failure text', () => {
    expect(failureText({ ...IDLE_LIVE, failure: { reason: 'model_error', detail: 'boom' } })).toBe(
      'The model failed: boom',
    );
    expect(failureText({ ...IDLE_LIVE, failure: { reason: 'aborted' } })).toBeNull();
    expect(
      failureText({ ...IDLE_LIVE, running: true, failure: { reason: 'model_error' } }),
    ).toBeNull();
  });
});

test('a checkpoint event records the newest undo point, so the undo list reloads', () => {
  const checkpoint = {
    id: 'cp1',
    conversationId: 'c1',
    label: 'Before applying changes',
    createdAt: '2026-11-11T10:00:00Z',
    filesChanged: 2,
  };
  const s = reduce(initialState, { type: 'event', event: { type: 'checkpoint', checkpoint } });
  expect(s.lastCheckpoint).toEqual(checkpoint);
  expect(s.items).toEqual([]);
});

test('a sandbox event updates the status chip; the snapshot sets it on reconnect', () => {
  const s = snapshot();
  expect(s.sandbox).toBeNull();
  const running = reduce(s, {
    type: 'event',
    event: { type: 'sandbox', sandbox: { state: 'running', pendingRestart: false } },
  });
  expect(running.sandbox).toEqual({ state: 'running', pendingRestart: false });
  const stopped = reduce(running, {
    type: 'event',
    event: {
      type: 'sandbox',
      sandbox: { state: 'stopped', pendingRestart: true, notice: 'Stopped instead of paused.' },
    },
  });
  expect(stopped.sandbox?.notice).toBe('Stopped instead of paused.');
});
