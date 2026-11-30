/**
 * Pure state for one open conversation: server events plus your not-yet-confirmed messages.
 * No React, no network: tested directly.
 */
import {
  IDLE_LIVE,
  type Approval,
  PROTOCOL_VERSION,
  type ConversationEvent,
  type ConversationSummary,
  type LiveState,
  type MemoryLine,
  type Message,
  type MessageShare,
  type QueuedMessage,
  type SandboxView,
  type SendMessageRequest,
  type Step,
} from '@alexagent/protocol';

export type Connection = 'connecting' | 'live' | 'reconnecting' | 'deleted' | 'outdated';

export type PendingSend = {
  requestId: string;
  content: string;
  state: 'sending' | 'accepted' | 'failed';
  error?: string;
  createdAt: number;
  /** Needed to retry admission with the same request ID. Dropped after acceptance. */
  shares?: SendMessageRequest['shares'];
  /** Sent during an answer; the server may still be busy admitting it. */
  waitingForAnswer?: boolean;
};

export type ConversationState = {
  connection: Connection;
  conversation: ConversationSummary | null;
  items: Message[];
  hasEarlier: boolean;
  live: LiveState;
  queued: QueuedMessage[];
  pending: PendingSend[];
  /** Approval requests waiting for you. */
  approvals: Approval[];
  /** The conversation's sandbox, or null before its first step. */
  sandbox: SandboxView | null;
  memoryLines: ChangedMemoryLine[];
};

export type ChangedMemoryLine = Extract<MemoryLine, { kind: 'changed' }>;

function hasCounts(line: MemoryLine): line is ChangedMemoryLine {
  return line.kind === 'changed' && line.added + line.changed + line.forgotten > 0;
}

export const initialState: ConversationState = {
  connection: 'connecting',
  conversation: null,
  items: [],
  hasEarlier: false,
  live: IDLE_LIVE,
  queued: [],
  pending: [],
  approvals: [],
  sandbox: null,
  memoryLines: [],
};

export type Action =
  | { type: 'event'; event: ConversationEvent }
  | { type: 'connection'; connection: Connection }
  | { type: 'send'; pending: PendingSend }
  | { type: 'send-accepted'; requestId: string }
  | { type: 'send-failed'; requestId: string; error: string }
  | { type: 'send-retry'; requestId: string }
  | { type: 'discard'; requestId: string };

/** Drop "sending…" copies once the server shows the message (saved or waiting in line). */
function prune(pending: PendingSend[], items: Message[], queued: QueuedMessage[]): PendingSend[] {
  if (pending.length === 0) return pending;
  const seen = new Set<string>();
  for (const i of items) if (i.requestId) seen.add(i.requestId);
  for (const q of queued) if (q.requestId) seen.add(q.requestId);
  const next = pending.filter((p) => !seen.has(p.requestId));
  return next.length === pending.length ? pending : next;
}

export function reduce(state: ConversationState, action: Action): ConversationState {
  switch (action.type) {
    case 'connection':
      if (state.connection === 'deleted' || state.connection === 'outdated') return state;
      return { ...state, connection: action.connection };
    case 'send':
      return { ...state, pending: [...state.pending, action.pending] };
    case 'send-accepted':
      return {
        ...state,
        pending: state.pending.map((p) => {
          if (p.requestId !== action.requestId) return p;
          const { shares: _shares, ...rest } = p;
          return { ...rest, state: 'accepted' };
        }),
      };
    case 'send-failed':
      return {
        ...state,
        pending: state.pending.map((p) =>
          p.requestId === action.requestId ? { ...p, state: 'failed', error: action.error } : p,
        ),
      };
    case 'send-retry':
      return {
        ...state,
        pending: state.pending.map((p) => {
          if (p.requestId !== action.requestId) return p;
          const { error: _error, ...rest } = p;
          return { ...rest, state: 'sending' };
        }),
      };
    case 'discard':
      return { ...state, pending: state.pending.filter((p) => p.requestId !== action.requestId) };
    case 'event':
      return applyEvent(state, action.event);
  }
}

function applyEvent(state: ConversationState, event: ConversationEvent): ConversationState {
  switch (event.type) {
    case 'snapshot':
      if (event.protocolVersion !== PROTOCOL_VERSION) return { ...state, connection: 'outdated' };
      return {
        ...state,
        connection: 'live',
        conversation: event.conversation,
        items: event.items,
        hasEarlier: event.hasEarlier,
        live: event.live,
        queued: event.queued,
        pending: prune(state.pending, event.items, event.queued),
        approvals: event.pendingApprovals,
        sandbox: event.sandbox,
        memoryLines: event.memoryLines.filter(hasCounts),
      };
    case 'item': {
      if (state.items.some((i) => i.id === event.item.id)) return state;
      const items = [...state.items, event.item];
      return { ...state, items, pending: prune(state.pending, items, state.queued) };
    }
    case 'live':
      return {
        ...state,
        live: event.live,
        queued: event.queued,
        pending: prune(state.pending, state.items, event.queued),
      };
    case 'conversation':
      return { ...state, conversation: event.conversation };
    case 'approval': {
      // Only waiting requests get a card; a decided one leaves (its follow-up message shows instead).
      const others = state.approvals.filter((a) => a.id !== event.approval.id);
      return {
        ...state,
        approvals: event.approval.status === 'pending' ? [...others, event.approval] : others,
      };
    }
    case 'sandbox':
      return { ...state, sandbox: event.sandbox };
    case 'memory.card':
      return state;
    case 'memory.line': {
      const line = event.line;
      if (line.kind !== 'changed') return state;
      const others = state.memoryLines.filter((previous) => previous.id !== line.id);
      return { ...state, memoryLines: hasCounts(line) ? [...others, line] : others };
    }
    case 'deleted':
      return { ...state, connection: 'deleted' };
  }
}

/** One list of things to draw, oldest first: saved messages, then waiting ones, then sending ones. */
export type TimelineEntry =
  | { kind: 'message'; key: string; message: Message }
  | { kind: 'memory'; key: string; line: ChangedMemoryLine }
  | { kind: 'queued'; key: string; text: string; shares?: MessageShare[] }
  | { kind: 'pending'; key: string; pending: PendingSend }
  | { kind: 'live'; key: string; text: string | null }
  /** A step that is still running; its output so far is provisional. */
  | { kind: 'step'; key: string; step: Step }
  /** A request waiting for your Approve or Decline. */
  | { kind: 'approval'; key: string; approval: Approval };

export function timeline(state: ConversationState): TimelineEntry[] {
  const memoryByRequest = new Map(state.memoryLines.map((line) => [line.requestId, line]));
  const out: TimelineEntry[] = [];
  for (const message of state.items) {
    if (message.role === 'user' && message.requestId) {
      const line = memoryByRequest.get(message.requestId);
      if (line) out.push({ kind: 'memory', key: `memory-${line.id}`, line });
    }
    out.push({ kind: 'message', key: message.id, message });
  }
  if (state.live.running) {
    // Saved steps can arrive before the live event clears their provisional copies.
    const savedSteps = new Set(state.items.flatMap((m) => (m.step ? [m.step.toolCallId] : [])));
    for (const step of state.live.steps)
      if (!savedSteps.has(step.toolCallId))
        out.push({ kind: 'step', key: `s-${step.toolCallId}`, step });
    // While a step runs there's nothing to say yet, so the "Thinking…" line is left out.
    if (state.live.text !== null || state.live.steps.length === 0)
      out.push({ kind: 'live', key: 'live', text: state.live.text });
  }
  for (const a of state.approvals) out.push({ kind: 'approval', key: `a-${a.id}`, approval: a });
  for (const q of state.queued)
    out.push({
      kind: 'queued',
      key: `q-${q.id}`,
      text: q.text,
      ...(q.shares ? { shares: q.shares } : {}),
    });
  for (const p of state.pending) {
    if (p.state !== 'failed' && p.waitingForAnswer && state.live.running)
      out.push({ kind: 'queued', key: `p-${p.requestId}`, text: p.content });
    else out.push({ kind: 'pending', key: `p-${p.requestId}`, pending: p });
  }
  return out;
}

/** A plain-language line for why the latest answer ended early, or null. */
export function failureText(live: LiveState): string | null {
  if (live.running || !live.failure) return null;
  switch (live.failure.reason) {
    case 'aborted':
      return null; // shown on the stopped message itself
    case 'model_error':
      return `The model failed: ${live.failure.detail ?? 'unknown error'}`;
    case 'interrupted':
    case 'restart_limit':
      return 'The answer was cut off by repeated restarts.';
    default:
      return `The answer ended early (${live.failure.reason}).`;
  }
}

/** "Approved <id>" / "Declined <id>: <note>": the follow-up the app sends for your decision. */
export function approvalFollowUp(
  text: string,
): { decision: 'approved' | 'declined'; note?: string } | null {
  const m = /^(Approved|Declined) [0-9a-f-]{36}(?::\s*([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  const note = m[2]?.trim();
  return { decision: m[1] === 'Approved' ? 'approved' : 'declined', ...(note ? { note } : {}) };
}
