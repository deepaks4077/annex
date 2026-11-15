/**
 * Tool definitions and results ("Tool contract").
 * Nothing here imports Pi: the harness bridge (harness/tool-bridge.ts) turns these into Pi tools.
 */
import type { z } from 'zod';
import type { ExecEvent, SandboxNeeds } from './sandbox/contract.ts';

/** Where a tool's work runs (TR1). Only `vm` exists in the MVP. */
export type RunsIn = 'vm' | 'host-srt' | 'none';

/** What a tool's own code may use; nothing else. */
export interface ToolContext {
  exec(argv: string[], opts?: { cwd?: string; stdin?: string }): AsyncIterable<ExecEvent>;
  signal: AbortSignal;
}

/**
 * What a tool's own code returns. The output isn't here: the ToolRunner's `exec` streams it and keeps
 * a bounded copy (head + tail), so a flood of output can't fill memory.
 */
export type ToolOutcome = {
  /** How the command ended. `timeout` and `aborted` come from the exec's `exit` event. */
  ended: { code: number | null; signal?: 'timeout' | 'aborted' | 'killed' };
};

export interface ToolDefinition<A = unknown> {
  name: string;
  /** Shown to the model. */
  description: string;
  /** Validated by Pi (as JSON Schema) before the call, and again here. */
  parameters: z.ZodType<A>;
  runsIn: RunsIn;
  /** Every built-in tool is false (invariant 4): after a crash the call reports `interrupted`. */
  replaySafe: false;
  /** Default: the runner's `defaultTimeoutMs`. */
  timeoutMs?: number;
  /** A one-line summary for the step card, e.g. the command. */
  summary(args: A): string;
  run(ctx: ToolContext, args: A): Promise<ToolOutcome>;
}

/**
 * A tool that runs on the host and starts no process (`runsIn: "none"`), such as `web_search`
 * It needs the same permission ticket as every other tool.
 */
export interface HostToolDefinition<A = unknown> {
  name: string;
  /** Shown to the model. */
  description: string;
  parameters: z.ZodType<A>;
  runsIn: 'none';
  /** It has no side effects, so Pi may repeat it after a crash (invariant 4). */
  replaySafe: true;
  /** A one-line summary for the step card, e.g. the search words. */
  summary(args: A): string;
  run(args: A, ctx: { conversationId: string; signal: AbortSignal }): Promise<HostToolResult>;
  /** Called when an answer ends, e.g. to reset a per-answer limit. */
  endAnswer?(conversationId: string): void;
}

export type HostToolResult = {
  ok: boolean;
  /** What the model sees. */
  text: string;
  /** Kept for the step card (e.g. the full result list). */
  details: Record<string, unknown>;
};

/** what a finished call reports. `output` is at most 32 KB (head 16 KB + tail 16 KB). */
export type ToolResult = {
  status: 'ok' | 'failed' | 'timed-out' | 'stopped' | 'capacity' | 'error';
  exitCode: number | null;
  output: string;
  truncated: boolean;
  details: {
    tool: string;
    command: string;
    location: RunsIn;
    durationMs: number;
    /** The time limit it ran under. */
    timeoutMs?: number;
    /** SR7: the sandbox started fresh and lost live state, or similar. */
    sandboxNotice?: string;
  };
};

/** Lets the bridge stream output and cancel a call. */
export type ToolIo = { output(chunk: string): void; signal: AbortSignal };

/** The default `vm` needs in this step: default size, no network, no folders. */
export const DEFAULT_NEEDS: SandboxNeeds = { network: { allow: [] }, mounts: [] };
