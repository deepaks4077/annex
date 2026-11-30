/**
 * Summarizing long conversations (HA6, Q2). Pi Durable compacts on its own; Annex
 * only tunes when it starts and shows it. Nothing here makes a model request.
 */
import type { Models } from '@earendil-works/pi-ai/models';
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { CompactionSettings } from '@earendil-works/pi-durable';

/** `compaction.roomCap` (owner, 2026-11-29): about 150,000 words. */
export const COMPACTION_ROOM_CAP = 200_000;
/** The smallest cap `ALEXAGENT_COMPACTION_ROOM_CAP` accepts, so a typo can't summarize every message. */
export const MIN_COMPACTION_ROOM_CAP = 1_000;

/** Percent of the room: background start, wait point, and what stays word for word. */
const START_AT_PCT = 75;
const WAIT_AT_PCT = 90;
const KEEP_RECENT_PCT = 10;

export type CompactionOverride = {
  reserveTokens: number;
  backgroundTokens: number;
  keepRecentTokens: number;
};

/**
 * Pi's thresholds for one model: blocking above `contextWindow − reserveTokens` (90% of room),
 * background from `backgroundTokens` below that (75% of room), and 10% of room kept verbatim.
 * Rounded down to integers (Pi's `configure` refuses fractions).
 */
export function compactionOverride(
  contextWindow: number,
  roomCap: number,
  extraReserve = 0,
): CompactionOverride {
  const room = Math.min(contextWindow, roomCap);
  const waitAt = Math.floor((room * WAIT_AT_PCT) / 100);
  return {
    reserveTokens: Math.max(0, Math.floor(contextWindow) - waitAt + Math.floor(extraReserve)),
    backgroundTokens: Math.floor((room * (WAIT_AT_PCT - START_AT_PCT)) / 100),
    keepRecentTokens: Math.floor((room * KEEP_RECENT_PCT) / 100),
  };
}

type ModelInfo = { provider: string; id: string; contextWindow: number };

/**
 * Tokens to add to a model's `reserveTokens` (default none): room another part of the app keeps
 * for itself in each request (for example), so summarizing starts that much sooner.
 */
export type ExtraReserve = (model: { provider: string; id: string }) => number;
const NO_EXTRA: ExtraReserve = () => 0;

/**
 * `settings.compaction`: on for every conversation (Q2), with one `modelOverrides` entry per model
 * the model set knows, keyed `"<provider>/<modelId>"`. Built from the live model set, so a model
 * added later (OpenRouterModels.ensure) gets its own entry.
 */
export function compactionSettings(
  models: readonly ModelInfo[],
  roomCap = COMPACTION_ROOM_CAP,
  extraReserve: ExtraReserve = NO_EXTRA,
): CompactionSettings {
  const modelOverrides: Record<string, CompactionOverride> = {};
  for (const m of models)
    if (m.contextWindow > 0)
      modelOverrides[`${m.provider}/${m.id}`] = compactionOverride(
        m.contextWindow,
        roomCap,
        extraReserve(m),
      );
  return { enabled: true, modelOverrides };
}

/**
 * The settings for whatever the model set holds now. Pi reads settings at each use, so this is
 * called often: it rebuilds only when the models (or their windows) change.
 */
export function liveCompactionSettings(
  models: Models,
  roomCap = COMPACTION_ROOM_CAP,
  extraReserve: ExtraReserve = NO_EXTRA,
): () => CompactionSettings {
  let key = '';
  let cached: CompactionSettings = compactionSettings([], roomCap, extraReserve);
  return () => {
    const list = models.getModels();
    const next = list
      .map((m) => `${m.provider}/${m.id}:${String(m.contextWindow)}:${String(extraReserve(m))}`)
      .join('\n');
    if (next !== key) {
      key = next;
      cached = compactionSettings(list, roomCap, extraReserve);
    }
    return cached;
  };
}

/**
 * `ALEXAGENT_COMPACTION_ROOM_CAP` (for hand testing only): it can only lower the
 * cap. Unset gives the default; anything else must be a whole number from 1,000 to 200,000.
 */
export function compactionRoomCapOf(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return COMPACTION_ROOM_CAP;
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_COMPACTION_ROOM_CAP || n > COMPACTION_ROOM_CAP)
    throw new Error(
      `ALEXAGENT_COMPACTION_ROOM_CAP must be a whole number from ${String(MIN_COMPACTION_ROOM_CAP)} to ${String(COMPACTION_ROOM_CAP)} (it can only lower the cap)`,
    );
  return n;
}

// ---------- what the person sees ----------

/** The note a placed summary becomes ("When it's placed"). */
export const SUMMARIZED_NOTE = 'Older messages summarized for Alex. You still see everything here.';

/** A blocking summary failed, so the answer stopped. */
export const SUMMARY_FAILED =
  "Alex couldn't summarize the older part of this conversation, so it stopped. Send your message again to retry, or start a new conversation.";

/** Still too long after the one compact-and-retry (or nothing could be summarized). */
export const TOO_LONG =
  'This conversation is too long for the model, even after summarizing. Start a new conversation, or ask Alex for a smaller part.';

/** Pi's run failure when the summary a request waited for didn't complete (generation.js). */
export const isCompactionFailure = (text: string): boolean =>
  /^Compaction (?:failed|was aborted)\b/.test(text);

/** A provider's "context too long" error, by pi-ai's own patterns (the ones Pi compacts on). */
export const isOverflowError = (text: string): boolean =>
  isContextOverflow({ stopReason: 'error', errorMessage: text } as AssistantMessage);

const SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
const SUMMARY_SUFFIX = '\n</summary>';

/** Pi's summary text without the wrapper it adds for the model (compaction.js `placeSummary`). */
export function summaryOf(text: string): string {
  const start = text.startsWith(SUMMARY_PREFIX) ? SUMMARY_PREFIX.length : 0;
  const end = text.endsWith(SUMMARY_SUFFIX) ? text.length - SUMMARY_SUFFIX.length : text.length;
  return text.slice(start, Math.max(start, end));
}

// ---------- what the log gets ----------

/**
 * What a failed summary is logged as: Pi's failure kind and the provider's
 * status code, never the error text, since a provider error can repeat the request.
 */
export type SummaryFailure = { kind: string; status?: number };

export function summaryFailureOf(error: string): SummaryFailure {
  const text = error.replace(/^Compaction failed: /, '');
  const kind = /^Compaction was interrupted\b/.test(text)
    ? 'restart_limit'
    : /^Compaction was aborted\b/.test(text)
      ? 'aborted'
      : /^(?:No model is configured|Model \S+ is not available)/.test(text)
        ? 'no_model'
        : /^Summarization hit the token limit/.test(text)
          ? 'length'
          : /^Summarization attempted to call a tool/.test(text)
            ? 'tool_call'
            : /^Summarization produced no text/.test(text)
              ? 'no_text'
              : 'model_error';
  // pi-ai puts the HTTP status first ("429 …", "OpenAI API error (429): …"); nothing else is read.
  const detail = text.replace(/^Summarization failed: /, '');
  const status = /^(?:[\w -]+ API error \()?([1-5]\d\d)\b/.exec(detail)?.[1];
  return { kind, ...(kind === 'model_error' && status ? { status: Number(status) } : {}) };
}
