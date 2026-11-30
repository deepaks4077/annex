import type { MemoryLine } from '@alexagent/protocol';

/** Synchronous calls. Keep all port data and raw errors out of logs. */
export type MemoryPort = {
  /** Pure read. `requestId` is the latest person message's, if it was mapped. `frozen` is this run's snapshot so far. */
  requestBlocks(
    conversationId: string,
    at: { requestId?: string; frozen?: RunSnapshot },
  ): RequestBlocks;
  /**
   * Called when the hook has built the request. Records ids and versions only, with `line`
   * holding the counts for the page. Also updates `memory_known`.
   * May throw. The hook catches the error and reports a fixed code.
   */
  recordSeen(
    conversationId: string,
    requestId: string,
    seen: SeenSet,
    line?: LineCounts,
  ): undefined;
  /**
   * A whole web page is about to be read (point 2). `at` is the tool call's start time
   * before it fetches, as an ISO 8601 UTC string (`Date.toISOString()`). MemoryService stores it as
   * `outside_since` if no mark is set yet.
   * May throw. The tool bridge catches the error, reports a fixed code and skips the call.
   */
  markWebPage(conversationId: string, at: string): undefined;
};

/** Memory id to version, or `'off'` when memory is turned off. */
export type SeenSet = Record<string, number> | 'off';

export type RunSnapshot = { requestId?: string; items: { id: string; version: number }[] };

export type LineCounts = Pick<
  Extract<MemoryLine, { kind: 'changed' }>,
  'added' | 'changed' | 'forgotten'
>;

export type RequestBlocks = {
  /** The already escaped <annex-memory> text. Absent when memory is off or empty. */
  snapshot?: string;
  /** The already escaped <annex-memory-changes> text. Absent without a mapped requestId. */
  changes?: string;
  /** What to pass back as `frozen` on this run's next request. */
  frozen: RunSnapshot;
  /** What to record with `recordSeen`. */
  seen: SeenSet;
  /** Present when a change note was added. */
  line?: LineCounts;
};
