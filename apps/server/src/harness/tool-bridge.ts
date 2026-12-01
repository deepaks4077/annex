/**
 * The tool bridge: one Pi extension, `alexagent-tools`, with
 * - Pi's built-in `read`, `write`, `edit` and `bash` (D-HA6), running in the agent's sandbox through
 *   SandboxExecutionEnv, and
 * - our own ToolDefinitions (none yet), run by the ToolRunner;
 * - host tools (`web_search`, build step 4): no process, `runsIn: "none"`, replay-safe.
 *
 * Permission check (D-HA2, decided 2026-11-11): it runs in Pi's `beforeTool` hook, which Pi awaits
 * before it saves the call's intent (test/dha2-permission-hook.test.ts). So:
 * - a refused call never gets an "about to run" record and never reaches the sandbox;
 * - if the app crashes while the check waits, Pi asks the hook again after the restart, so the check
 * must be safe to repeat (D-HA2 for the approval case).
 * The hook checks every tool: one it doesn't know is blocked.
 *
 * The bridge passes the ticket by Pi's call id. Sandbox tools refuse to run without one. A ticket
 * never has to survive a restart: Pi reruns a replay-safe host tool in execute without beforeTool,
 * so the bridge repeats the permission check there to get a fresh ticket.
 */
import {
  defineExtension,
  defineTool,
  hook,
  LiveDoc,
  ToolTask,
  type Conversation,
  type Cursor,
  type EntryId,
  type JsonObject,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  DEFAULT_IMAGE_LIMITS,
  type ImageLimits,
  type ImageProcessor,
} from '@earendil-works/pi-durable/tools';
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node';
import { posix } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import { copyJson, type JsonValue } from '@earendil-works/chord/json';
import { z } from 'zod';
import type { AllowedCall, PermissionGate } from '../approvals/gate.ts';
import type { ToolHandOff } from '../approvals/service.ts';
import { resultText } from '../tools/result-text.ts';
import { sandboxErrorResult, StepStopped, type ToolRunner } from '../tools/runner.ts';
import { SandboxError, type ExecEvent } from '../tools/sandbox/contract.ts';
import { stepSummary } from '../tools/summary.ts';
import {
  hostToolRegistration,
  type RegisteredHostTool,
  type RunsIn,
  type ToolResult,
} from '../tools/types.ts';
import type { MemoryPort } from './memory-port.ts';
import {
  memoryArgumentError,
  MEMORY_STEP_SUMMARY,
  MEMORY_TOOL_NAME,
  type createMemoryWriteGuard,
} from './memory-tool.ts';
import {
  isPdf,
  PAGES_PARAMETER,
  PDF_DESCRIPTION,
  PDF_STRUCTURED_OUTPUT,
  readPdf,
  type PdfReadOptions,
} from './pdf-read.ts';
import { SandboxExecutionEnv } from './sandbox-env.ts';

export type ToolBridgeDeps = {
  gate: PermissionGate;
  runner: ToolRunner;
  /** Where the conversation's tools start inside the sandbox: its folder, or `/work`. */
  workdirOf?: (conversationId: string) => string;
  agentOf?: (conversationId: string) => string | undefined;
  /** Tools that run on the host and start no process, e.g. `web_search`. */
  hostTools?: readonly RegisteredHostTool[];
  /** Prepares page pictures for the model. Default: Pi's Photon, made once. */
  images?: () => Promise<ImageProcessor>;
  /** PDF reading limits and paths (pdf-read.ts PDF_READ_DEFAULTS). */
  pdf?: Partial<PdfReadOptions>;
  /** The server log (never shown to Alex). */
  log?: (msg: string, extra?: Record<string, unknown>) => void;
};

let photon: Promise<ImageProcessor> | undefined;
/** Pi's Photon image processor, shared by every conversation. */
const defaultImages = () => (photon ??= createNodePhotonImages());

/**
 * Pi's `read` with PDF reading: the `pages` field, the description,
 * and a program-facing schema that also allows a PDF's result (text plus several pictures).
 */
function readWithPdf(read: ToolRegistration): ToolRegistration {
  const params = read.parameters as { properties?: Record<string, unknown> };
  const original = read.structuredOutputSchema as { anyOf?: unknown[] } | undefined;
  return {
    ...read,
    description: `${read.description} ${PDF_DESCRIPTION}`,
    parameters: { ...params, properties: { ...params.properties, pages: PAGES_PARAMETER } },
    structuredOutputSchema: {
      anyOf: [...(original?.anyOf ?? (original ? [original] : [])), PDF_STRUCTURED_OUTPUT],
    },
  };
}

/** The conversation model's picture input, worked out as Pi's `read` does (dist/tools/read.js). */
async function modelImages(
  api: ToolExecutionApi,
  context: Context,
): Promise<{ vision: boolean; limits: ImageLimits }> {
  const ref = (await api.agent(context)).model;
  const model = ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
  const resize = model?.inputLimits?.images?.resize;
  return {
    vision: model?.input.includes('image') ?? true,
    limits: {
      maxWidth: resize?.maxWidth ?? DEFAULT_IMAGE_LIMITS.maxWidth,
      maxHeight: resize?.maxHeight ?? DEFAULT_IMAGE_LIMITS.maxHeight,
      maxBytes: resize?.maxBytes ?? DEFAULT_IMAGE_LIMITS.maxBytes,
    },
  };
}

/** Details shown on the step card while a step runs. */
export type RunningDetails = { tool: string; command: string };

/** What a finished built-in step stores in `details`, read by the projection. */
export type StepDetails = {
  status: ToolResult['status'];
  exitCode: number | null;
  truncated: boolean;
  details: {
    tool: string;
    command: string;
    location: RunsIn;
    durationMs: number;
    timeoutMs?: number;
    sandboxNotice?: string;
    /** Where the sandbox kept `bash`'s full output, for the step card. */
    fullOutputPath?: string;
  };
  /** `edit`'s own details (the diff). */
  pi?: JsonValue;
};

/** What a finished host step (e.g. `web_search`) stores: the text the model saw, and its details. */
export type StoredHostResult = {
  status: 'ok' | 'error';
  exitCode: null;
  truncated: false;
  output: string;
  endsReplyAtRound?: number;
  details: { tool: string; command: string; location: 'none'; durationMs: number } & Record<
    string,
    unknown
  >;
};

/**
 * what Alex reads when the full output couldn't be kept, by the sandbox's code.
 * `cancelled` only follows a Stop, whose result Alex never sees, but it's worded all the same.
 */
type FullOutputError = NonNullable<Extract<ExecEvent, { type: 'exit' }>['fullOutputError']>;
const FULL_OUTPUT_ERRORS: Record<FullOutputError, string> = {
  disk_low: 'your computer is nearly out of disk space',
  timeout: 'saving took too long',
  cancelled: 'the step was stopped',
  failed: 'saving failed',
};

type ToolDiagnostic = NonNullable<ToolExecutionResult['diagnostics']>[number];

/** The diagnostic for a full output the sandbox couldn't keep (added like `sandbox_notice`). */
export function fullOutputErrorDiagnostic(code: FullOutputError): ToolDiagnostic {
  return {
    severity: 'warn',
    code: 'full_output_error',
    message: `The full output couldn't be saved: ${FULL_OUTPUT_ERRORS[code]}.`,
  };
}

/** "Limits": 32 KB, the end of the output. */
export const BASH_OUTPUT_BYTES = 32 * 1024;
const BASH_MAX_TIMEOUT_S = 60 * 60;
const SANDBOX_HOME = '/home/alex';

// A new Pi built-in must declare what it reads before the bridge can register it.
const BUILTIN_CONTENT = { read: 'other', write: 'other', edit: 'other', bash: 'other' } as const;

export function validateToolHandOffs(
  handOffs: readonly ToolHandOff[],
  hostTools: readonly RegisteredHostTool[],
): void {
  const hosts = hostTools.map(hostToolRegistration);
  for (const { tool } of handOffs) {
    const matches = hosts.filter(({ name }) => name === tool);
    if (
      Object.hasOwn(BUILTIN_CONTENT, tool) ||
      matches.length !== 1 ||
      matches[0]?.runsIn !== 'none'
    )
      throw new Error(`Approval hand-off requires a unique host tool with runsIn "none": ${tool}`);
  }
}

function jsonSchema(def: { parameters: z.ZodType }): object {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(def.parameters) as Record<
    string,
    unknown
  >;
  return schema;
}

const refused = {
  isError: true,
  output: [{ type: 'text' as const, text: 'This step has no permission to run.' }],
};

const CARD_WAITING_TEXT = 'Your reply has ended; the card is waiting for the person.';
const cardWaiting = {
  isError: true,
  output: [{ type: 'text' as const, text: CARD_WAITING_TEXT }],
  control: { terminate: true },
};

/** Recover a card already settled by Pi before a crash, within the unfinished run only. */
export async function lastCardRound(root: Conversation, first: EntryId, context: Context) {
  let cursor: Cursor | undefined;
  do {
    const page = await root.entries({ minEntryId: first }, 32, cursor, context);
    for (const entry of page.items) {
      const message = entry.model?.[0];
      if (message?.role === 'toolResult') {
        const stored = message.details as StoredHostResult | undefined;
        if (typeof stored?.endsReplyAtRound === 'number') return stored.endsReplyAtRound;
      }
    }
    cursor = page.next;
  } while (cursor);
  return undefined;
}

/**
 * Pi's tools read their environment from `api.env`. We hand them ours, bound to this step, by passing
 * a view of `api` whose `env` is the sandbox's ([verify], checked in tests).
 */
function withEnv<T extends JsonValue>(api: ToolExecutionApi<T>, env: SandboxExecutionEnv) {
  return new Proxy(api, {
    get(target, prop, receiver) {
      if (prop === 'env') return env;
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

export function toolExtension(
  conversationId: string,
  deps: ToolBridgeDeps,
  memory?: Pick<MemoryPort, 'markWebPage'>,
  memoryWrites?: ReturnType<typeof createMemoryWriteGuard>,
) {
  async function liveRun(
    api: Pick<ToolExecutionApi, 'snapshot' | 'conversationId'>,
    context: Context,
  ) {
    return (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
  }
  async function afterCard(
    api: Pick<ToolExecutionApi, 'snapshot' | 'conversationId'>,
    context: Context,
  ) {
    if (!memoryWrites?.hasCard()) return false;
    const run = await liveRun(api, context);
    return run !== undefined && memoryWrites.afterCard(run.first, run.turns);
  }
  const memoryFailure = (text: string) => ({
    isError: true as const,
    output: [{ type: 'text' as const, text }],
  });
  const tickets = new Map<string, AllowedCall>();
  const take = (callId: string) => {
    const t = tickets.get(callId);
    tickets.delete(callId);
    return t;
  };
  const defs = new Map(deps.runner.tools.map((d) => [d.name, d]));
  const runsIn = new Map<string, RunsIn>();
  function register(name: string, location: RunsIn, content: unknown): boolean {
    if (content !== 'web-page' && content !== 'other')
      throw new Error(`Tool has no content classification: ${name}`);
    runsIn.set(name, location);
    return content === 'web-page';
  }

  // ----- our own tools (ToolDefinition) -----
  for (const def of defs.values()) register(def.name, def.runsIn, 'other');
  const own = [...defs.values()].map((def) =>
    defineTool({
      name: def.name,
      description: def.description,
      parameters: jsonSchema(def),
      replay: 'unsafe', // invariant 4: never re-run after a crash
      outputLimits: { maxBytes: 64 * 1024, retain: 'tail' },
      execute: async (args, api, context) => {
        const ticket = take(api.callId);
        if (!ticket) return refused;
        const parsed = def.parameters.safeParse(args);
        const running: RunningDetails = {
          tool: def.name,
          command: parsed.success ? def.summary(parsed.data) : JSON.stringify(args),
        };
        await api.details(running, context);
        const signal = context.abortSignal ?? new AbortController().signal;
        const result = await deps.runner.run(ticket, { output: (c) => api.output(c), signal });
        if (signal.aborted) throw new Error('The step was cancelled');
        return {
          output: [{ type: 'text', text: resultText(result) }],
          isError: result.status !== 'ok',
          details: result as unknown as JsonValue,
        };
      },
    }),
  );

  // ----- replay-safe host tools, e.g. web_search (runsIn "none") -----
  const host = (deps.hostTools ?? []).map((tool) => {
    const def = hostToolRegistration(tool);
    const webPage = register(def.name, def.runsIn, def.content);
    const memoryWrite = def.name === MEMORY_TOOL_NAME;
    return defineTool({
      name: def.name,
      description: def.description,
      parameters: jsonSchema(def),
      replay: 'safe',
      ...(webPage ? { executionMode: 'sequential' as const } : {}),
      ...(memoryWrite
        ? {
            // Pi validates before beforeTool, and its default error can quote raw arguments.
            prepareArguments(args: unknown) {
              const parsed = def.parameters.safeParse(args);
              if (!parsed.success) throw new Error(memoryArgumentError(parsed.error));
              return args;
            },
          }
        : {}),
      execute: async (args, api, context) => {
        const toolCallId = api.callId;
        let ticket = take(toolCallId);
        if (await afterCard(api, context)) return cardWaiting;
        if (memoryWrite && memoryWrites) {
          const refusal = memoryWrites.beforeCall((await liveRun(api, context))?.first, args);
          if (refusal) return memoryFailure(refusal);
        }
        if (!ticket) {
          const decision = await deps.gate.check({
            conversationId,
            toolCallId,
            tool: def.name,
            args,
            runsIn: def.runsIn,
          });
          if (decision.kind === 'block') {
            // Match Pi's beforeTool refusal in both the model result and the saved step.
            return {
              isError: true,
              output: [],
              diagnostics: [
                {
                  severity: 'error',
                  code: 'blocked',
                  message: `Tool call blocked: ${decision.message}`,
                },
              ],
            };
          }
          ticket = decision.ticket;
        }
        const started = performance.now();
        const parsed = def.prepare(args);
        const command = memoryWrite
          ? MEMORY_STEP_SUMMARY
          : parsed.success
            ? parsed.summary()
            : stepSummary(def.name, args);
        const running: RunningDetails = { tool: def.name, command };
        await api.details(running, context);
        const signal = context.abortSignal ?? new AbortController().signal;
        if (webPage && parsed.success) {
          try {
            if (!memory) throw new Error('Missing memory port');
            memory.markWebPage(conversationId, new Date().toISOString());
          } catch {
            deps.log?.('memory_web_page_mark_failed');
            throw new Error(
              "This web page couldn't be read because Annex couldn't record the read.",
            );
          }
        }
        const result = parsed.success
          ? await parsed.run({ conversationId, toolCallId, ticket, signal })
          : {
              ok: false,
              text: memoryWrite
                ? memoryArgumentError(parsed.error)
                : `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
              details: {},
            };
        if (signal.aborted) throw new Error('The step was cancelled');
        const ending = result.endsReply ? await liveRun(api, context) : undefined;
        if (ending) memoryWrites?.cardShown(ending.first, ending.turns);
        const stored: StoredHostResult = {
          status: result.ok ? 'ok' : 'error',
          exitCode: null,
          truncated: false,
          output: result.text,
          ...(ending ? { endsReplyAtRound: ending.turns } : {}),
          details: {
            tool: def.name,
            command,
            location: 'none',
            durationMs: Math.round(performance.now() - started),
            ...result.details,
          },
        };
        return {
          output: [{ type: 'text', text: result.text }],
          isError: !result.ok,
          details: stored as unknown as JsonValue,
          ...(result.endsReply ? { control: { terminate: true } } : {}),
        };
      },
    });
  });

  // ----- Pi's built-in tools, in the sandbox -----
  const builtins = [
    readWithPdf(createReadTool() as unknown as ToolRegistration),
    createWriteTool() as unknown as ToolRegistration,
    createEditTool() as unknown as ToolRegistration,
    createBashTool() as unknown as ToolRegistration,
  ].map(sandboxed);
  for (const b of builtins)
    register(b.name, 'vm', BUILTIN_CONTENT[b.name as keyof typeof BUILTIN_CONTENT]);

  function sandboxed(tool: ToolRegistration): ToolRegistration {
    const isBash = tool.name === 'bash';
    const isRead = tool.name === 'read';
    return {
      ...tool,
      replay: 'unsafe', // invariant 4
      ...(isBash ? { outputLimits: { maxBytes: BASH_OUTPUT_BYTES, retain: 'tail' as const } } : {}),
      execute: async (
        rawArgs: unknown,
        api: ToolExecutionApi,
        context: Context,
      ): Promise<ToolExecutionResult> => {
        const ticket = take(api.callId);
        if (!ticket) return refused;
        const started = performance.now();
        const signal = context.abortSignal ?? new AbortController().signal;
        const command = stepSummary(tool.name, rawArgs);
        let timeoutMs: number | undefined;
        let env: SandboxExecutionEnv | undefined;
        await api.details({ tool: tool.name, command } satisfies RunningDetails, context);
        /**
         * step 6: after `bash`, read what the sandbox said about the full output.
         * Pi has already added its "Full output" line for a path; a failure gets the harness's line, and
         * a cut output with neither is logged (Pi's counting has drifted from the sandbox's).
         */
        const fullOutput = (): { path?: string; diagnostics: ToolDiagnostic[] } => {
          if (!isBash) return { diagnostics: [] };
          const kept = env?.fullOutput;
          if (!kept?.path && !kept?.error && api.retainedOutput().truncated)
            deps.log?.('bash: warning', {
              problem:
                'the output was cut, but the sandbox kept no full output and reported no error',
              conversationId,
              toolCallId: api.callId,
            });
          return {
            ...(kept?.path ? { path: kept.path } : {}),
            diagnostics: kept?.error ? [fullOutputErrorDiagnostic(kept.error)] : [],
          };
        };
        const details = (
          status: ToolResult['status'],
          exitCode: number | null,
          notice: string | undefined,
          pi?: JsonValue,
          fullOutputPath?: string,
        ): StepDetails => ({
          status,
          exitCode,
          truncated: isBash ? api.retainedOutput().truncated : false,
          details: {
            tool: tool.name,
            command,
            location: 'vm',
            durationMs: Math.round(performance.now() - started),
            ...(timeoutMs ? { timeoutMs } : {}),
            ...(notice ? { sandboxNotice: notice } : {}),
            ...(fullOutputPath ? { fullOutputPath } : {}),
          },
          ...(pi === undefined ? {} : { pi }),
        });
        let notice: string | undefined;
        try {
          return await deps.runner.step(ticket, signal, async (box) => {
            // Pi's bash has no default time limit: fill in the ToolRunner's (10 min; at most 60).
            const asked = (rawArgs as { timeout?: number } | null)?.timeout;
            const seconds = Math.min(
              asked ?? Infinity,
              box.defaultTimeoutMs / 1000,
              BASH_MAX_TIMEOUT_S,
            );
            if (isBash) timeoutMs = seconds * 1000;
            const args = isBash ? { ...(rawArgs as object), timeout: seconds } : rawArgs;
            const stepEnv = (env = new SandboxExecutionEnv(box, {
              agentId: deps.agentOf?.(conversationId) ?? conversationId,
              cwd: deps.workdirOf?.(conversationId) ?? SANDBOX_HOME,
            }));
            try {
              // a PDF (by its content) is read here; anything else by Pi.
              const path = (rawArgs as { path?: unknown } | null)?.path;
              const pdfPath =
                isRead && typeof path === 'string' ? posix.resolve(stepEnv.cwd, path) : undefined;
              const result =
                pdfPath !== undefined && (await isPdf(box, pdfPath))
                  ? await (async () => {
                      const pictures = await modelImages(api, context);
                      return readPdf(box, pdfPath, rawArgs as { path: string }, {
                        toolCallId: api.callId,
                        vision: pictures.vision,
                        imageLimits: pictures.limits,
                        images: deps.images ?? defaultImages,
                        ...(deps.pdf ? { options: deps.pdf } : {}),
                      });
                    })()
                  : await tool.execute(args, withEnv(api, stepEnv), context);
              notice = box.notice;
              if (signal.aborted) throw new Error('The step was cancelled');
              const exitCode = isBash
                ? ((result.structuredOutput as { exitCode?: number } | undefined)?.exitCode ?? null)
                : null;
              const status: ToolResult['status'] = isBash
                ? exitCode === 0
                  ? 'ok'
                  : 'failed'
                : result.isError
                  ? 'error'
                  : 'ok';
              const kept = fullOutput();
              const extra = [
                ...kept.diagnostics,
                ...(notice
                  ? [{ severity: 'info' as const, code: 'sandbox_notice', message: notice }]
                  : []),
              ];
              return {
                ...result,
                ...(extra.length ? { diagnostics: [...(result.diagnostics ?? []), ...extra] } : {}),
                details: details(
                  status,
                  exitCode,
                  notice,
                  result.details,
                  kept.path,
                ) as unknown as JsonValue,
              };
            } finally {
              notice ??= box.notice;
            }
          });
        } catch (error) {
          // Cancelled by Pi (Stop, or the app closing): let Pi write the ending, so a step cut off by
          // a restart reports `interrupted` and never runs again (invariant 4).
          if (signal.aborted) throw error;
          if (error instanceof StepStopped)
            return {
              isError: true,
              output: [{ type: 'text', text: error.message }],
              details: details('stopped', null, notice) as unknown as JsonValue,
            };
          if (error instanceof SandboxError) {
            const mapped = sandboxErrorResult(error);
            return {
              isError: true,
              output: [{ type: 'text', text: mapped.output }],
              details: details(mapped.status, null, notice) as unknown as JsonValue,
            };
          }
          const message = error instanceof Error ? error.message : String(error);
          if (isBash && /timed out/i.test(message)) {
            // A time-out still keeps the output so far; Pi has its "Full output" line already.
            const kept = fullOutput();
            return {
              isError: true,
              diagnostics: [
                {
                  severity: 'error',
                  code: 'timeout',
                  message: `The command took too long, so it was stopped at its time limit (${String((timeoutMs ?? 0) / 1000)} s).`,
                },
                ...kept.diagnostics,
              ],
              details: details(
                'timed-out',
                null,
                notice,
                undefined,
                kept.path,
              ) as unknown as JsonValue,
            };
          }
          return {
            isError: true,
            output: [{ type: 'text', text: message }],
            details: details('error', null, notice) as unknown as JsonValue,
          };
        }
      },
    };
  }

  return defineExtension({
    name: 'alexagent-tools',
    tools: [...builtins, ...own, ...host],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          if (await afterCard(api, context)) return { block: CARD_WAITING_TEXT };
          const where = runsIn.get(call.name);
          // HA5: every tool passes the check; one we don't know is never let through.
          if (!where) return { block: `There is no tool called ${call.name}.` };
          const path = call.arguments.path;
          let expanded: JsonObject | undefined;
          // Check the same guest path that Pi will pass to the tool.
          if (
            (call.name === 'read' || call.name === 'write' || call.name === 'edit') &&
            typeof path === 'string' &&
            (path === '~' || path.startsWith('~/'))
          ) {
            expanded = copyJson(
              { ...call.arguments, path: `${SANDBOX_HOME}${path.slice(1)}` },
              { omitUndefinedProperties: true },
            ) as JsonObject;
          }
          const decision = await deps.gate.check({
            conversationId,
            toolCallId: call.id,
            tool: call.name,
            args: expanded ?? call.arguments,
            runsIn: where,
          });
          if (decision.kind === 'block') return { block: decision.message };
          tickets.set(call.id, decision.ticket);
          return expanded === undefined ? undefined : { arguments: expanded };
        },
        async afterTool(call, result, api, context) {
          if (
            result.diagnostics?.some(
              ({ code }) =>
                code === 'aborted' ||
                code === 'abandoned' ||
                code === 'interrupted' ||
                code === 'restart_limit',
            )
          )
            return;
          // This also supplies control for invalid or unoffered calls that never reach beforeTool.
          if (await afterCard(api, context)) return cardWaiting;
          if (!memoryWrites || call.name !== MEMORY_TOOL_NAME || !result.isError) return;
          const args = call.argumentsError === undefined ? call.arguments : undefined;
          const refusal = memoryWrites.afterFailure((await liveRun(api, context))?.first, args);
          if (refusal) return memoryFailure(refusal);
        },
      }),
    ],
  });
}
