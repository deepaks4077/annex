/**
 * Tool definitions and results ("Tool contract").
 * Nothing here imports Pi: the harness bridge (harness/tool-bridge.ts) turns these into Pi tools.
 */
import type { z } from 'zod';
import type { AllowedCall } from '../approvals/gate.ts';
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
  /** Safe to repeat after a crash: no side effects, or the same result for the same toolCallId. */
  replaySafe: true;
  /** Whether the tool reads a whole web page. */
  content: 'web-page' | 'other';
  /** A one-line summary for the step card. Never stringify the arguments. */
  summary: (args: NoInfer<A>) => string;
  run: (args: NoInfer<A>, ctx: HostToolContext) => Promise<HostToolResult>;
  /** Called when an answer ends, e.g. to reset a per-answer limit. */
  endAnswer?(conversationId: string): void;
}

type HostToolContext = {
  conversationId: string;
  toolCallId: string;
  ticket: AllowedCall;
  signal: AbortSignal;
};

const registeredHostTool = Symbol('registered host tool');

export type RegisteredHostTool = {
  readonly [registeredHostTool]: true;
};

type HostToolRegistration = Readonly<Omit<HostToolDefinition, 'summary' | 'run'>> & {
  prepare(
    args: unknown,
  ):
    | { success: true; summary(): string; run(ctx: HostToolContext): Promise<HostToolResult> }
    | { success: false; error: z.ZodError };
};

const registrations = new WeakMap<RegisteredHostTool, HostToolRegistration>();

export function hostToolRegistration(tool: RegisteredHostTool): HostToolRegistration {
  const registration = registrations.get(tool);
  if (!registration) throw new Error('Host tools must be registered with defineHostTool');
  return registration;
}

/** Keep the parsed arguments paired with the callbacks when registering tools with different schemas. */
export function defineHostTool<A>(
  def: HostToolDefinition<A>,
): Readonly<HostToolDefinition<A>> & RegisteredHostTool {
  // Capture the schema and callbacks while letting methods update state on their receiver.
  const parameters = def.parameters;
  const summary = def.summary.bind(def);
  const run = def.run.bind(def);
  const endAnswer = def.endAnswer?.bind(def);
  const tool = Object.freeze({
    ...def,
    [registeredHostTool]: true as const,
    parameters,
    summary,
    run,
    ...(endAnswer ? { endAnswer } : {}),
  });
  const registration: HostToolRegistration = {
    name: def.name,
    description: def.description,
    parameters,
    runsIn: def.runsIn,
    replaySafe: def.replaySafe,
    content: def.content,
    ...(endAnswer ? { endAnswer } : {}),
    prepare(args) {
      const parsed = parameters.safeParse(args);
      if (!parsed.success) return parsed;
      return {
        success: true,
        summary: () => summary(parsed.data),
        run: (ctx) => run(parsed.data, ctx),
      };
    },
  };
  registrations.set(tool, Object.freeze(registration));
  return tool;
}

export type HostToolResult = {
  ok: boolean;
  /** What the model sees. */
  text: string;
  /** End the reply when every call in this round asks to end it. */
  endsReply?: true;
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
