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
  type MemoryCard,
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
  memoryCards: MemoryCard[];
  memoryLines: MemoryLine[];
  memoryUnavailable: boolean;
  /** Open cards from the snapshot can show before their tool anchors are loaded. */
  snapshotCardIds: ReadonlySet<string>;
};

export type ChangedMemoryLine = Extract<MemoryLine, { kind: 'changed' }>;

function hasCounts(line: MemoryLine): line is ChangedMemoryLine {
  return line.kind === 'changed' && line.added + line.changed + line.forgotten > 0;
}

export function isMemoryStep(step: Step): boolean {
  return step.tool === 'memory_write';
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
  memoryCards: [],
  memoryLines: [],
  memoryUnavailable: false,
  snapshotCardIds: new Set(),
};

export type Action =
  | { type: 'event'; event: ConversationEvent }
  | { type: 'memory-card-read'; card: MemoryCard; previous: MemoryCard }
  | { type: 'memory-catch-up'; memory?: { cards: MemoryCard[]; lines: MemoryLine[] } }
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
    case 'memory-catch-up':
      return action.memory
        ? { ...state, ...memoryState(action.memory.cards, action.memory.lines) }
        : { ...state, memoryUnavailable: true };
    case 'memory-card-read': {
      const { card, previous } = action;
      if (
        card.id !== previous.id ||
        card.revision < previous.revision ||
        !state.memoryCards.includes(previous)
      )
        return state;
      return {
        ...state,
        memoryCards: state.memoryCards.map((current) => (current === previous ? card : current)),
      };
    }
  }
}

function memoryState(cards: MemoryCard[], lines: MemoryLine[]) {
  return {
    memoryUnavailable: false,
    memoryCards: cards,
    memoryLines: lines,
    snapshotCardIds: new Set(cards.map(({ id }) => id)),
  };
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
        ...(event.memoryUnavailable
          ? { memoryUnavailable: true }
          : memoryState(event.memoryCards, event.memoryLines)),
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
    case 'memory.card': {
      const card = event.card;
      const current = state.memoryCards.find(({ id }) => id === card.id);
      if (current && current.revision >= card.revision) return state;
      return {
        ...state,
        memoryCards: current
          ? state.memoryCards.map((previous) => (previous.id === card.id ? card : previous))
          : [...state.memoryCards, card],
      };
    }
    case 'memory.line': {
      const line = event.line;
      const others = state.memoryLines.filter((previous) => previous.id !== line.id);
      return { ...state, memoryLines: [...others, line] };
    }
    case 'deleted':
      return { ...state, connection: 'deleted' };
  }
}

/** One list of things to draw, oldest first: saved messages, then waiting ones, then sending ones. */
export type TimelineEntry =
  | { kind: 'message'; key: string; message: Message }
  | { kind: 'memory'; key: string; line: ChangedMemoryLine }
  | { kind: 'memoryCard'; key: string; card: MemoryCard }
  | { kind: 'memoryAuto'; key: string; line: Extract<MemoryLine, { kind: 'auto' }> }
  | { kind: 'queued'; key: string; text: string; shares?: MessageShare[] }
  | { kind: 'pending'; key: string; pending: PendingSend }
  | { kind: 'live'; key: string; text: string | null }
  /** A step that is still running; its output so far is provisional. */
  | { kind: 'step'; key: string; step: Step }
  /** A request waiting for your Approve or Decline. */
  | { kind: 'approval'; key: string; approval: Approval };

export function timeline(state: ConversationState): TimelineEntry[] {
  const memoryByRequest = new Map(
    state.memoryLines.filter(hasCounts).map((line) => [line.requestId, line]),
  );
  const cardsByCall = new Map(state.memoryCards.map((card) => [card.toolCallId, card]));
  const autoByCall = new Map(
    state.memoryLines.flatMap((line) => (line.kind === 'auto' ? [[line.toolCallId, line]] : [])),
  );
  const out: TimelineEntry[] = [];
  const anchored = new Set<string>();
  const addCard = (card: MemoryCard) =>
    out.push({ kind: 'memoryCard', key: `card-${card.id}`, card });
  const addMemoryAt = (toolCallId: string) => {
    if (anchored.has(toolCallId)) return;
    anchored.add(toolCallId);
    const card = cardsByCall.get(toolCallId);
    const line = autoByCall.get(toolCallId);
    if (card) addCard(card);
    if (line) out.push({ kind: 'memoryAuto', key: `memory-${line.id}`, line });
  };
  for (const message of state.items) {
    if (message.role === 'user' && message.requestId) {
      const line = memoryByRequest.get(message.requestId);
      if (line) out.push({ kind: 'memory', key: `memory-${line.id}`, line });
      if (isMemoryDecision(message.requestId, message.text)) continue;
    }
    if (message.step && isMemoryStep(message.step)) addMemoryAt(message.step.toolCallId);
    else out.push({ kind: 'message', key: message.id, message });
  }
  if (state.live.running) {
    // Saved steps can arrive before the live event clears their provisional copies.
    const savedSteps = new Set(state.items.flatMap((m) => (m.step ? [m.step.toolCallId] : [])));
    for (const step of state.live.steps) {
      if (savedSteps.has(step.toolCallId)) continue;
      if (isMemoryStep(step)) addMemoryAt(step.toolCallId);
      else out.push({ kind: 'step', key: `s-${step.toolCallId}`, step });
    }
    // While a step runs there's nothing to say yet, so the "Thinking…" line is left out.
    if (state.live.text !== null || state.live.steps.every(isMemoryStep))
      out.push({ kind: 'live', key: 'live', text: state.live.text });
  }
  for (const a of state.approvals) out.push({ kind: 'approval', key: `a-${a.id}`, approval: a });
  for (const q of state.queued) {
    if (q.requestId && isMemoryDecision(q.requestId, q.text)) continue;
    out.push({
      kind: 'queued',
      key: `q-${q.id}`,
      text: q.text,
      ...(q.shares ? { shares: q.shares } : {}),
    });
  }
  for (const p of state.pending) {
    if (p.state !== 'failed' && p.waitingForAnswer && state.live.running)
      out.push({ kind: 'queued', key: `p-${p.requestId}`, text: p.content });
    else out.push({ kind: 'pending', key: `p-${p.requestId}`, pending: p });
  }
  for (const card of state.memoryCards) {
    if (
      card.status === 'open' &&
      state.snapshotCardIds.has(card.id) &&
      !anchored.has(card.toolCallId)
    )
      addCard(card);
  }
  return out;
}

function isMemoryDecision(requestId: string, text: string): boolean {
  // Memory derives UUIDv8 IDs. The composer uses UUIDv4, even for identical words.
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId) &&
    /^Memory card c_[\w-]+: (?:accepted|accepted with the person's edits|declined)\.$/.test(text)
  );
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
