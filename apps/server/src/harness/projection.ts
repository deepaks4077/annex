import type { MessageShare } from '@alexagent/protocol';
/**
 * Pi's conversation view → protocol DTOs (D4). Nothing outside harness/ sees Pi's shapes.
 */
import type { LiveState, Message, QueuedMessage, Step, StepStatus } from '@alexagent/protocol';
import type { ConversationView, EntryRecord } from '@earendil-works/pi-durable';
import { stepSummary } from '../tools/summary.ts';
import {
  isCompactionFailure,
  isOverflowError,
  SUMMARIZED_NOTE,
  SUMMARY_FAILED,
  summaryOf,
  TOO_LONG,
} from './compaction.ts';
import { describeInstructionsChange } from './instructions.ts';
import { MEMORY_STEP_SUMMARY, MEMORY_TOOL_NAME } from './memory-tool.ts';
import {
  isKeyRefusedError,
  isNoCreditError,
  isNoEndpointsError,
  KEY_REFUSED,
  NO_CREDIT,
  NO_PRIVATE_HOST,
} from './models.ts';

/**
 * OpenRouter's "no endpoints", a refused key and no credit
 * become plain messages.: a summary that failed, and a conversation still too long for the
 * model, too (the raw error isn't shown). Other errors are shown as they are.
 */
export const modelErrorForYou = (text: string): string =>
  isNoEndpointsError(text)
    ? NO_PRIVATE_HOST
    : isKeyRefusedError(text)
      ? KEY_REFUSED
      : isNoCreditError(text)
        ? NO_CREDIT
        : isCompactionFailure(text)
          ? SUMMARY_FAILED
          : isOverflowError(text)
            ? TOO_LONG
            : text;

/** Entry kind for user messages, so the entry carries the browser's requestId. */
export const USER_ENTRY_KIND = 'app.user';

/** Pi's summary entry: it heads what the model sees from then on. */
export const COMPACTION_ENTRY_KIND = 'pi.compaction';

export type ProjectedView = {
  items: Message[];
  hasEarlier: boolean;
  live: LiveState;
  queued: QueuedMessage[];
};

type Part = { type: string; text?: string; id?: string; name?: string; arguments?: unknown };
type PiMessage = {
  role?: string;
  content?: string | Part[];
  timestamp?: number;
  stopReason?: string;
  errorMessage?: string;
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
};

/** Tool calls seen in the transcript, by call id: what each was asked to run. */
export type CallArgs = Map<string, { tool: string; args: unknown }>;

/** The ToolRunner's result, as the bridge stores it in `details` (tools/types.ts `ToolResult`). */
type StoredResult = {
  status?: StepStatus;
  exitCode?: number | null;
  output?: string;
  truncated?: boolean;
  details?: { command?: string; sandboxNotice?: string; fullOutputPath?: string };
};

const commandOf = (args: unknown, tool = '') => stepSummary(tool, args);

/** Internal approval references are useful to the model, but the person acts on a card. */
export function approvalTextForYou(text: string): string {
  return text.replace(
    /\b(?:request|approval)(?:\s+(?:id|number))?\s*[:#]?\s*([`"'*_]*?)[0-9a-f]{8}(?:-[0-9a-f]{0,12}){0,4}\b(?:\1)?/gi,
    'the approval card',
  );
}

/** Pi writes some results itself (no `details`); its diagnostic code says why. */
function statusFromDiagnostics(data: unknown): StepStatus {
  const diagnostics =
    data && typeof data === 'object' && 'diagnostics' in data && Array.isArray(data.diagnostics)
      ? (data.diagnostics as { code?: string }[])
      : [];
  const codes = new Set(diagnostics.map((d) => d.code));
  if (codes.has('interrupted') || codes.has('restart_limit')) return 'interrupted';
  if (codes.has('blocked')) return 'blocked';
  if (codes.has('aborted') || codes.has('abandoned')) return 'stopped';
  return 'error';
}

function stepFromResult(entry: EntryRecord, message: PiMessage, calls: CallArgs): Step {
  const callId = message.toolCallId ?? '';
  const call = calls.get(callId);
  const stored = (message.details ?? undefined) as StoredResult | undefined;
  if ((message.toolName ?? call?.tool) === MEMORY_TOOL_NAME)
    return memoryStep(callId, stored?.status ?? statusFromDiagnostics(entry.data));
  const notice = stored?.details?.sandboxNotice;
  // from the bash wrapper's details, which a time-out has too.
  const fullOutputPath = stored?.details?.fullOutputPath;
  if (stored?.status) {
    return {
      toolCallId: callId,
      tool: message.toolName ?? call?.tool ?? '',
      command: stored.details?.command ?? commandOf(call?.args, call?.tool),
      status: stored.status,
      // Pi's built-in tools keep their output in the message (tool-bridge.ts StepDetails).
      output: stored.output ?? stepOutputForYou(textOf(message.content)),
      exitCode: stored.exitCode ?? null,
      truncated: stored.truncated ?? false,
      ...(notice ? { notice } : {}),
      ...(fullOutputPath ? { fullOutputPath } : {}),
    };
  }
  return {
    toolCallId: callId,
    tool: message.toolName ?? call?.tool ?? '',
    command: commandOf(call?.args, call?.tool),
    status: statusFromDiagnostics(entry.data),
    output: stepOutputForYou(textOf(message.content)),
    exitCode: null,
    truncated: false,
  };
}

function collectCalls(entry: EntryRecord, calls: CallArgs): void {
  if (entry.kind !== 'pi.assistant') return;
  const content = (entry.model?.[0] as PiMessage | undefined)?.content;
  if (!Array.isArray(content)) return;
  for (const p of content)
    if (p.type === 'toolCall' && p.id) calls.set(p.id, { tool: p.name ?? '', args: p.arguments });
}

/**
 * What the step card shows: the command's own output, without the notes Pi adds for the model
 * (`<harness>…</harness>`). A step that was only blocked gets one plain sentence instead.
 */
export function stepOutputForYou(text: string): string {
  const notes = [...text.matchAll(/<harness>([\s\S]*?)<\/harness>/g)].map((m) => m[1] ?? '');
  const own = text.replace(/<harness>[\s\S]*?<\/harness>\n?/g, '');
  if (own.trim()) return own;
  const all = notes.join('\n');
  if (all.includes("needs the user's approval"))
    return 'Waiting for your OK: see the request below.';
  const denied = /This step is not allowed: (.+?)\. Do not retry/.exec(all);
  if (denied) return `Not allowed: ${denied[1] ?? ''}.`;
  return '';
}

function textOf(content: PiMessage['content']): string {
  if (typeof content === 'string') return content;
  return (content ?? [])
    .filter((p) => p.type === 'text')
    .map((p) => p.text ?? '')
    .join('');
}

function requestIdOf(data: unknown): string | undefined {
  if (data && typeof data === 'object' && 'requestId' in data) {
    const id = data.requestId;
    return typeof id === 'string' ? id : undefined;
  }
  return undefined;
}

function userText(data: unknown, content: PiMessage['content']): string {
  if (data && typeof data === 'object' && 'text' in data && typeof data.text === 'string')
    return data.text;
  return textOf(content);
}

export function projectEntry(entry: EntryRecord, calls: CallArgs = new Map()): Message | undefined {
  if (entry.kind === 'app.note') {
    const data = entry.data as { text: string; at: number };
    return {
      id: String(entry.id),
      role: 'note',
      text: data.text,
      createdAt: data.at,
      status: 'done',
    };
  }
  const message = entry.model?.[0] as PiMessage | undefined;
  if (!message) return undefined;
  if (entry.kind === COMPACTION_ENTRY_KIND) {
    return {
      id: String(entry.id),
      role: 'note',
      text: SUMMARIZED_NOTE,
      createdAt: message.timestamp ?? 0,
      status: 'done',
      summary: summaryOf(textOf(message.content)),
    };
  }
  collectCalls(entry, calls);
  if (entry.kind === 'pi.tool-result') {
    return {
      id: String(entry.id),
      role: 'step',
      text: '',
      createdAt: message.timestamp ?? 0,
      status: 'done',
      step: stepFromResult(entry, message, calls),
    };
  }
  if (entry.kind === 'pi.user' || entry.kind === USER_ENTRY_KIND) {
    const requestId = requestIdOf(entry.data);
    return {
      id: String(entry.id),
      role: 'user',
      text: userText(entry.data, message.content),
      createdAt: message.timestamp ?? 0,
      status: 'done',
      ...(requestId ? { requestId } : {}),
    };
  }
  if (entry.kind === 'pi.assistant') {
    const text = approvalTextForYou(textOf(message.content));
    const stop = message.stopReason;
    if (!text && stop !== 'error' && stop !== 'aborted') return undefined; // e.g. a tool-call-only turn
    return {
      id: String(entry.id),
      role: 'assistant',
      text,
      createdAt: message.timestamp ?? 0,
      status: stop === 'aborted' ? 'stopped' : stop === 'error' ? 'error' : 'done',
      ...(stop === 'error' && message.errorMessage
        ? { error: modelErrorForYou(message.errorMessage) }
        : {}),
    };
  }
  return undefined; // system prompts, bookkeeping
}

type PiToolSlot = {
  callId: string;
  name: string;
  status: 'pending' | 'running' | 'done';
  output?: string;
  details?: unknown;
};
type PiLive = {
  run?: unknown;
  compactions?: { trigger?: string; blocking?: boolean }[];
  tools?: PiToolSlot[];
  generation?: { message?: PiMessage; retry?: { at: number; error: string } };
  runFailure?: { reason: string; detail?: string };
};
type PiInbox = {
  items?: {
    id: string;
    mode: string;
    content?: PiMessage['content'];
    entry?: { data?: unknown };
  }[];
};

export function projectLive(
  docs: Readonly<Record<string, unknown>>,
  calls: CallArgs = new Map(),
  sharesFor?: (requestId: string) => MessageShare[],
): {
  live: LiveState;
  queued: QueuedMessage[];
} {
  const live = (docs['pi.live'] ?? {}) as PiLive;
  const inbox = (docs['pi.inbox'] ?? {}) as PiInbox;
  const partial = live.generation?.message ? textOf(live.generation.message.content) : '';
  return {
    live: {
      running: live.run !== undefined,
      text: live.run !== undefined && partial ? approvalTextForYou(partial) : null,
      failure: live.runFailure
        ? {
            reason: live.runFailure.reason,
            ...(live.runFailure.detail ? { detail: modelErrorForYou(live.runFailure.detail) } : {}),
          }
        : null,
      retry: live.generation?.retry ?? null,
      // also while no answer runs, since a background summary can outlast its turn.
      ...(live.compactions?.length
        ? { summarizing: { waiting: live.compactions.some((c) => c.blocking === true) } }
        : {}),
      steps:
        live.run === undefined
          ? []
          : // Only running steps: not those still waiting for the permission check.
            (live.tools ?? []).filter((t) => t.status === 'running').map((t) => liveStep(t, calls)),
    },
    queued: (inbox.items ?? [])
      .filter((i) => i.mode !== 'write')
      .map((i) => {
        const requestId = requestIdOf(i.entry?.data);
        const shares = requestId && sharesFor?.(requestId);
        return {
          id: i.id,
          text: userText(i.entry?.data, i.content),
          ...(requestId ? { requestId } : {}),
          ...(shares && shares.length ? { shares } : {}),
        };
      }),
  };
}

/** A step still running: its output so far is provisional (`pi.live`). */
function liveStep(slot: PiToolSlot, calls: CallArgs): Step {
  if (slot.name === MEMORY_TOOL_NAME) return memoryStep(slot.callId, 'running');
  const details = slot.details as { command?: string } | undefined;
  return {
    toolCallId: slot.callId,
    tool: slot.name,
    command: details?.command ?? commandOf(calls.get(slot.callId)?.args, slot.name),
    status: 'running',
    output: slot.output ?? '',
    exitCode: null,
    truncated: false,
  };
}

/** The web client uses this step to place the Memory card or save line at the call. */
function memoryStep(toolCallId: string, status: StepStatus): Step {
  return {
    toolCallId,
    tool: MEMORY_TOOL_NAME,
    command: MEMORY_STEP_SUMMARY,
    status,
    output: '',
    exitCode: null,
    truncated: false,
  };
}

/**
 * a `pi.system` entry that changes the instructions becomes a small note. The first
 * one of the conversation (the starting instructions) gets none. When the window starts after the
 * previous version, the note can't say what changed, so it says only "Instructions updated".
 */
function instructionsNote(
  entry: EntryRecord,
  previous: { text: string | undefined; seen: boolean },
  windowStartsLate: boolean,
): Message | undefined {
  if (entry.kind !== 'pi.system') return undefined;
  const message = entry.model?.[0] as
    { sections?: Record<string, unknown>; timestamp?: number } | undefined;
  const text = message?.sections?.instructions;
  if (typeof text !== 'string') return undefined;
  const before = previous.text;
  const first = !previous.seen && !windowStartsLate;
  previous.text = text;
  previous.seen = true;
  if (first || before === text) return undefined;
  return {
    id: String(entry.id),
    role: 'note',
    text: before === undefined ? 'Instructions updated' : describeInstructionsChange(before, text),
    createdAt: message?.timestamp ?? 0,
    status: 'done',
  };
}

/**
 * when the model refuses a request as too long, Pi saves that failed attempt,
 * summarizes and tries again. The attempt isn't shown while that summary runs or once it's placed
 * (the next entry); if the retry fails too, the run's failure says so in plain words.
 */
function overflowBeforeSummary(
  entry: EntryRecord,
  next: EntryRecord | undefined,
  live: PiLive,
): boolean {
  if (entry.kind !== 'pi.assistant') return false;
  const message = entry.model?.[0] as PiMessage | undefined;
  if (message?.stopReason !== 'error' || !isOverflowError(message.errorMessage ?? '')) return false;
  if (next)
    return (
      next.kind === COMPACTION_ENTRY_KIND &&
      (next.data as { reason?: unknown } | undefined)?.reason === 'overflow'
    );
  return live.compactions?.some((c) => c.trigger === 'overflow') ?? false;
}

export function projectView(
  view: ConversationView,
  sharesFor?: (requestId: string) => MessageShare[],
): ProjectedView {
  const items: Message[] = [];
  const calls: CallArgs = new Map();
  const previous = { text: undefined as string | undefined, seen: false };
  const live = (view.docs['pi.live'] ?? {}) as PiLive;
  for (const [index, entry] of view.entries.entries()) {
    if (overflowBeforeSummary(entry, view.entries[index + 1], live)) {
      collectCalls(entry, calls);
      continue;
    }
    const item =
      instructionsNote(entry, previous, view.before !== undefined) ?? projectEntry(entry, calls);
    if (item) {
      const shares = item.requestId && sharesFor?.(item.requestId);
      items.push(shares && shares.length ? { ...item, shares } : item);
    }
  }
  return {
    items,
    hasEarlier: view.before !== undefined,
    ...projectLive(view.docs, calls, sharesFor),
  };
}
