/**
 * ToolRunner, build step 1: routes an allowed call to the agent's sandbox,
 * enforces the time limit and the 32 KB output cap, streams output, records running commands in
 * `tool_processes`, stops them on request, and sweeps leftovers at startup.
 *
 * It never starts a process itself (invariant 9): every command goes through a SandboxManager handle.
 */
import type { AllowedCall } from '../approvals/gate.ts';
import type { SqlDatabase } from '../runtime/sqlite.ts';
import {
  SandboxError,
  type AgentId,
  type ExecEvent,
  type ExecRequest,
  type SandboxHandle,
  type SandboxManager,
  type SandboxNeeds,
} from './sandbox/contract.ts';
import {
  DEFAULT_NEEDS,
  type ToolContext,
  type ToolDefinition,
  type ToolIo,
  type ToolOutcome,
  type ToolResult,
} from './types.ts';

const MINUTE = 60_000;

/** */
export const TOOL_RUNNER_DEFAULTS = {
  defaultTimeoutMs: 10 * MINUTE,
  maxTimeoutMs: 60 * MINUTE,
  outputToModelBytes: 32 * 1024,
  stopWaitMs: 5_000,
};

/** Locked: the only variables a command gets. Nothing comes from the host. */
export const GUEST_ENV: Readonly<Record<string, string>> = {
  // the ordinary user `alex`; `pip install --user` lands in ~/.local/bin.
  PATH: '/home/alex/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: '/home/alex',
  USER: 'alex',
  LANG: 'C.UTF-8',
  TERM: 'dumb',
  TMPDIR: '/tmp',
};

export function migrateToolProcesses(db: SqlDatabase): void {
  // VM commands are matched by tool_call_id; pgid/pid/process_start_time are for host commands.
  db.run(`
    CREATE TABLE IF NOT EXISTS tool_processes (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      location TEXT NOT NULL CHECK (location IN ('host', 'vm')),
      pgid INTEGER,
      pid INTEGER,
      process_start_time TEXT,
      started_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tool_processes_conversation ON tool_processes (conversation_id);
  `);
}

/** Keeps the first and last `limit / 2` bytes of a stream, and counts the rest. */
export class HeadTailBuffer {
  private readonly half: number;
  private head = Buffer.alloc(0);
  private tail: Buffer[] = [];
  private tailBytes = 0;
  total = 0;

  constructor(limit: number) {
    this.half = Math.floor(limit / 2);
  }

  push(text: string): void {
    let bytes = Buffer.from(text, 'utf8');
    this.total += bytes.length;
    if (this.head.length < this.half) {
      const room = this.half - this.head.length;
      this.head = Buffer.concat([this.head, bytes.subarray(0, room)]);
      bytes = bytes.subarray(room);
    }
    if (bytes.length === 0) return;
    this.tail.push(bytes);
    this.tailBytes += bytes.length;
    while (this.tail.length > 1 && this.tailBytes - (this.tail[0]?.length ?? 0) >= this.half) {
      this.tailBytes -= this.tail.shift()?.length ?? 0;
    }
  }

  get truncated(): boolean {
    return this.total > this.half * 2;
  }

  text(): string {
    let tail = Buffer.concat(this.tail);
    if (!this.truncated) return Buffer.concat([this.head, tail]).toString('utf8');
    tail = tail.subarray(tail.length - this.half);
    const cut = this.total - this.head.length - tail.length;
    return (
      `${this.head.toString('utf8')}\n\n` +
      `[… ${String(cut)} bytes cut from the middle. The output was ${String(this.total)} bytes; ` +
      `this shows the first and last ${String(this.half / 1024)} KB …]\n\n` +
      tail.toString('utf8')
    );
  }
}

/** Plain-language results for sandbox failures. */
export function sandboxErrorResult(error: SandboxError): Pick<ToolResult, 'status' | 'output'> {
  switch (error.code) {
    case 'capacity':
      return {
        status: 'capacity',
        output:
          "Too many busy workers: every sandbox is busy right now, so this step couldn't start. Try again in a minute.",
      };
    case 'no_such_file':
      return { status: 'error', output: `No such file: ${error.message}` };
    case 'mount_forbidden':
      return {
        status: 'error',
        output: `A folder can't be attached to the sandbox: ${error.message}`,
      };
    case 'disk_full':
      return {
        status: 'error',
        output: 'The disk is full, so the sandbox could not run this step.',
      };
    case 'broken':
      return {
        status: 'error',
        output: `The sandbox is broken and can't run steps: ${error.message}`,
      };
    case 'busy':
    case 'not_found':
    case 'runtime':
      return { status: 'error', output: `The sandbox failed: ${error.message}` };
  }
}

export type SweepReport = { interrupted: { conversationId: string; toolCallId: string }[] };

export type ToolRunnerDeps = {
  db: SqlDatabase;
  sandboxes: SandboxManager;
  agentOf(conversationId: string): AgentId | undefined;
  /** What the conversation's sandbox needs: its folders (contract decision 3). Default: none. */
  needsOf?(conversationId: string): SandboxNeeds;
  startSandbox?(agentId: AgentId, conversationId: string): Promise<SandboxHandle>;
  stepEnded?(conversationId: string, handle: SandboxHandle): Promise<void>;
  now?: () => number;
  tools: readonly ToolDefinition<never>[];
  defaultTimeoutMs?: number;
  outputToModelBytes?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
};

type Running = { controller: AbortController; done: Promise<void> };

export class ToolRunner {
  private readonly deps: ToolRunnerDeps;
  private readonly byName = new Map<string, ToolDefinition<never>>();
  private readonly running = new Map<string, Map<string, Running>>();
  private readonly stopping = new Set<string>();

  constructor(deps: ToolRunnerDeps) {
    this.deps = deps;
    for (const tool of deps.tools) {
      if (!(['vm', 'host-srt', 'none'] as const).includes(tool.runsIn))
        throw new Error(`Tool ${tool.name} must declare runsIn (TR1)`);
      this.byName.set(tool.name, tool);
    }
  }

  get tools(): readonly ToolDefinition<never>[] {
    return this.deps.tools;
  }

  /** Resolves once no step is running anywhere, or after `ms`. Used at shutdown. */
  async waitIdle(ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    while (this.running.size > 0 && Date.now() < deadline) {
      const all = [...this.running.values()].flatMap((m) => [...m.values()].map((r) => r.done));
      await Promise.race([Promise.all(all), delay(Math.max(1, deadline - Date.now()))]);
    }
  }

  isBusy(conversationId: string): boolean {
    return (this.running.get(conversationId)?.size ?? 0) > 0;
  }

  async run(call: AllowedCall, io: ToolIo): Promise<ToolResult> {
    const started = performance.now();
    const tool = this.byName.get(call.tool);
    const command = tool ? this.summary(tool, call.args) : call.tool;
    const result = (
      status: ToolResult['status'],
      output: string,
      extra: {
        exitCode?: number | null;
        truncated?: boolean;
        notice?: string;
        timeoutMs?: number;
      } = {},
    ): ToolResult => ({
      status,
      exitCode: extra.exitCode ?? null,
      output,
      truncated: extra.truncated ?? false,
      details: {
        tool: call.tool,
        command,
        location: tool?.runsIn ?? 'vm',
        durationMs: Math.round(performance.now() - started),
        ...(extra.timeoutMs ? { timeoutMs: extra.timeoutMs } : {}),
        ...(extra.notice ? { sandboxNotice: extra.notice } : {}),
      },
    });

    if (!tool) return result('error', `Unknown tool ${call.tool}`);
    const parsed = tool.parameters.safeParse(call.args);
    if (!parsed.success) return result('error', `Invalid arguments: ${parsed.error.message}`);
    if (tool.runsIn !== 'vm')
      return result('error', `Tools that run in ${tool.runsIn} aren't built yet`);
    if (this.stopping.has(call.conversationId) || io.signal.aborted)
      return result('stopped', 'Stopped before it started.');
    const agentId = this.deps.agentOf(call.conversationId);
    if (!agentId) return result('error', 'This conversation has no agent.');

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    io.signal.addEventListener('abort', onAbort);
    let finish!: () => void;
    const entry: Running = { controller, done: new Promise((r) => (finish = r)) };
    let calls = this.running.get(call.conversationId);
    if (!calls) this.running.set(call.conversationId, (calls = new Map<string, Running>()));
    calls.set(call.toolCallId, entry);
    const rowId = crypto.randomUUID();
    const buffer = new HeadTailBuffer(
      this.deps.outputToModelBytes ?? TOOL_RUNNER_DEFAULTS.outputToModelBytes,
    );
    let notice: string | undefined;
    let handle: SandboxHandle | undefined;

    try {
      try {
        handle = await this.ensureRunning(agentId, call.conversationId, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return result('stopped', 'Stopped before it started.');
        throw error;
      }
      notice = handle.notice?.message;
      this.deps.db
        .query(
          `INSERT INTO tool_processes (id, conversation_id, tool_call_id, location, started_at)
           VALUES (?, ?, ?, 'vm', ?)`,
        )
        .run(rowId, call.conversationId, call.toolCallId, new Date().toISOString());

      const timeoutMs = Math.min(
        tool.timeoutMs ?? this.deps.defaultTimeoutMs ?? TOOL_RUNNER_DEFAULTS.defaultTimeoutMs,
        TOOL_RUNNER_DEFAULTS.maxTimeoutMs,
      );
      const sandbox = handle;
      const ctx: ToolContext = {
        signal: controller.signal,
        exec: (argv, opts) =>
          tee(
            sandbox.exec({
              argv,
              env: { ...GUEST_ENV },
              timeoutMs,
              signal: controller.signal,
              toolCallId: call.toolCallId,
              ...(opts?.cwd ? { cwd: opts.cwd } : {}),
              ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
            }),
            (data) => {
              buffer.push(data);
              io.output(data);
            },
          ),
      };
      const outcome: ToolOutcome = await tool.run(ctx, parsed.data);
      const output = buffer.text();
      const extra = {
        exitCode: outcome.ended.code,
        truncated: buffer.truncated,
        timeoutMs,
        ...(notice ? { notice } : {}),
      };
      const { signal, code } = outcome.ended;
      const status: ToolResult['status'] =
        signal === 'timeout'
          ? 'timed-out'
          : signal !== undefined
            ? 'stopped'
            : code === 0
              ? 'ok'
              : 'failed';
      return result(status, output, extra);
    } catch (error) {
      if (error instanceof SandboxError) {
        const mapped = sandboxErrorResult(error);
        return result(mapped.status, mapped.output, notice ? { notice } : {});
      }
      this.deps.log?.('tool failed', { tool: call.tool, error: String(error) });
      return result(
        'error',
        `The step failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (handle) await this.deps.stepEnded?.(call.conversationId, handle);
      io.signal.removeEventListener('abort', onAbort);
      this.deps.db.query('DELETE FROM tool_processes WHERE id = ?').run(rowId);
      calls.delete(call.toolCallId);
      if (calls.size === 0) this.running.delete(call.conversationId);
      finish();
    }
  }

  /**
   * One step of a tool that works in the sandbox through its own code (Pi's built-in tools, through
   * harness/sandbox-env.ts). The runner keeps its jobs: the `tool_processes` row, `stopAll`, the time
   * limit, and the sandbox notice. The sandbox starts on first use. `SandboxError`s reach `fn`'s caller,
   * which turns them into plain results with `sandboxErrorResult`.
   */
  async step<T>(
    call: AllowedCall,
    signal: AbortSignal,
    fn: (box: SandboxStep) => Promise<T>,
  ): Promise<T> {
    if (this.stopping.has(call.conversationId) || signal.aborted) throw new StepStopped();
    const agentId = this.deps.agentOf(call.conversationId);
    if (!agentId) throw new SandboxError('not_found', 'This conversation has no agent.');
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener('abort', onAbort);
    let finish!: () => void;
    const entry: Running = { controller, done: new Promise((r) => (finish = r)) };
    let calls = this.running.get(call.conversationId);
    if (!calls) this.running.set(call.conversationId, (calls = new Map<string, Running>()));
    calls.set(call.toolCallId, entry);
    const rowId = crypto.randomUUID();
    this.deps.db
      .query(
        `INSERT INTO tool_processes (id, conversation_id, tool_call_id, location, started_at)
         VALUES (?, ?, ?, 'vm', ?)`,
      )
      .run(rowId, call.conversationId, call.toolCallId, new Date().toISOString());
    let handle: Promise<SandboxHandle> | undefined;
    const box: SandboxStep = {
      signal: controller.signal,
      notice: undefined,
      defaultTimeoutMs: Math.min(
        this.deps.defaultTimeoutMs ?? TOOL_RUNNER_DEFAULTS.defaultTimeoutMs,
        TOOL_RUNNER_DEFAULTS.maxTimeoutMs,
      ),
      handle: () => {
        handle ??= this.ensureRunning(agentId, call.conversationId, controller.signal).then((h) => {
          box.notice = h.notice?.message;
          return h;
        });
        return handle;
      },
      exec: async function* (argv, opts) {
        const h = await box.handle();
        const req: ExecRequest = {
          argv,
          env: { ...GUEST_ENV },
          timeoutMs: Math.min(
            opts.timeoutMs ?? box.defaultTimeoutMs,
            TOOL_RUNNER_DEFAULTS.maxTimeoutMs,
          ),
          signal: controller.signal,
          toolCallId: call.toolCallId,
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
          // passed down as asked; the exit event's new fields come back unchanged.
          ...(opts.keepFullOutput ? { keepFullOutput: opts.keepFullOutput } : {}),
        };
        yield* h.exec(req);
      },
      readFile: async (path) => (await box.handle()).readFile(path),
      writeFile: async (path, data) => (await box.handle()).writeFile(path, data),
    };
    try {
      return await fn(box);
    } finally {
      const sandbox = await handle?.catch(() => undefined);
      if (sandbox) await this.deps.stepEnded?.(call.conversationId, sandbox);
      signal.removeEventListener('abort', onAbort);
      this.deps.db.query('DELETE FROM tool_processes WHERE id = ?').run(rowId);
      calls.delete(call.toolCallId);
      if (calls.size === 0) this.running.delete(call.conversationId);
      finish();
    }
  }

  /** `ensureRunning` can wait up to a minute for a free slot; a stop ends the wait for this call. */
  private ensureRunning(
    agentId: AgentId,
    conversationId: string,
    signal: AbortSignal,
  ): Promise<SandboxHandle> {
    this.deps.sandboxes.noteUse(agentId, this.deps.now?.() ?? Date.now());
    const pending =
      this.deps.startSandbox?.(agentId, conversationId) ??
      this.deps.sandboxes.ensureRunning(
        agentId,
        this.deps.needsOf?.(conversationId) ?? DEFAULT_NEEDS,
      );
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error('stopped'));
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        (h) => {
          signal.removeEventListener('abort', onAbort);
          resolve(h);
        },
        (e: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    });
  }

  /**
   * Stop every running step of a conversation. New calls return `stopped`
   * until this finishes. Waits at most `stopWaitMs` for them to end.
   */
  async stopAll(conversationId: string, reason: 'user' | 'shutdown' | 'delete'): Promise<void> {
    const calls = [...(this.running.get(conversationId)?.values() ?? [])];
    if (calls.length === 0 && reason === 'user') return;
    this.stopping.add(conversationId);
    try {
      for (const c of calls) c.controller.abort();
      await Promise.race([
        Promise.all(calls.map((c) => c.done)),
        delay(TOOL_RUNNER_DEFAULTS.stopWaitMs),
      ]);
    } finally {
      this.stopping.delete(conversationId);
    }
    this.deps.log?.('steps stopped', { conversationId, reason, count: calls.length });
  }

  /**
   * At startup, before any conversation resumes. Each leftover row is a command
   * that was running when the app stopped. VM commands are killed by `reconcileOnBoot`; host commands
   * don't exist in the MVP. The rows are deleted, and their tool calls are reported `interrupted` by
   * Pi when the conversation reopens: they are never run again (invariant 4).
   */
  sweepOrphansOnBoot(): SweepReport {
    const rows = this.deps.db
      .query<{ conversation_id: string; tool_call_id: string; location: string }, []>(
        'SELECT conversation_id, tool_call_id, location FROM tool_processes',
      )
      .all();
    this.deps.db.run('DELETE FROM tool_processes');
    const report: SweepReport = {
      interrupted: rows.map((r) => ({
        conversationId: r.conversation_id,
        toolCallId: r.tool_call_id,
      })),
    };
    if (rows.length) this.deps.log?.('swept leftover steps', { count: rows.length });
    return report;
  }

  private summary(tool: ToolDefinition<never>, args: unknown): string {
    const parsed = tool.parameters.safeParse(args);
    return parsed.success ? tool.summary(parsed.data) : JSON.stringify(args);
  }
}

/** Thrown by `step` when the conversation's steps are being stopped. */
export class StepStopped extends Error {
  constructor() {
    super('Stopped before it started.');
  }
}

/** What a sandbox step may use (ToolRunner.step). */
export interface SandboxStep {
  /**
   * `keepFullOutput` asks the sandbox to keep the full output when it passes either limit
   * the exit event then carries `fullOutputPath` or `fullOutputError`.
   */
  exec(
    argv: string[],
    opts: {
      cwd?: string;
      timeoutMs?: number;
      stdin?: string;
      keepFullOutput?: ExecRequest['keepFullOutput'];
    },
  ): AsyncIterable<ExecEvent>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  /** Aborted by Stop, by `stopAll`, or when the app closes. */
  readonly signal: AbortSignal;
  /** The sandbox's notice (SR7), once it has started for this step. */
  notice: string | undefined;
  /** The ToolRunner's default time limit for a command. */
  readonly defaultTimeoutMs: number;
  /** The sandbox, started on first use. */
  handle(): Promise<SandboxHandle>;
}

/** Passes stdout/stderr to `onData` as the tool reads them. */
async function* tee(
  events: AsyncIterable<ExecEvent>,
  onData: (data: string) => void,
): AsyncGenerator<ExecEvent> {
  for await (const ev of events) {
    if (ev.type !== 'exit') onData(ev.data);
    yield ev;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms).unref());
}
