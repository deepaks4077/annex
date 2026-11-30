/**
 * Keeping long command output in full, the harness side (items 15–19): the env asks
 * for it from Pi's `window`, the ToolRunner passes it down and the exit event's fields back, and the
 * `bash` wrapper words failures, puts the path in the step's details, and logs counting drift.
 * The fake SandboxManager stands in for Alex's computer; D20: no live model.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { allowEverything } from '../src/approvals/gate.ts';
import { SandboxExecutionEnv } from '../src/harness/sandbox-env.ts';
import { openDatabase } from '../src/runtime/sqlite.ts';
import { migrateToolProcesses, ToolRunner, type SandboxStep } from '../src/tools/runner.ts';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
  type ExecEvent,
  type ExecRequest,
  type SandboxManager,
} from '../src/tools/sandbox/contract.ts';
import { DEFAULT_NEEDS } from '../src/tools/types.ts';
import {
  createFakeSandboxManager,
  type FakeCommand,
  type FakeSandboxOptions,
} from './fakes/fake-sandbox-manager.ts';
import { bashOnce } from './bash-driver.ts';
import { tempDir } from './helpers.ts';

const dir = tempDir();
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ctx = BACKGROUND_CONTEXT;

type Exit = Extract<ExecEvent, { type: 'exit' }>;
const PATH = '/var/lib/tool-output/call-3f2a9c1e-7b4d-4e0a-9c55-1a2b3c4d5e6f.txt';

/**
 * Test commands. `emit bytes N`: N bytes and no newline. `emit lines N`: N lines. `emit lines N part`:
 * N lines, then a partial line. `slow`: some output, then waits until it is stopped (its time limit).
 */
const emit: FakeCommand = (args) => {
  const [kind, n = '0', part] = args;
  const data =
    kind === 'bytes' ? 'a'.repeat(Number(n)) : 'a\n'.repeat(Number(n)) + (part ? 'a' : '');
  return Promise.resolve([{ type: 'stdout', data }]);
};
const slow: FakeCommand = async function* (_args, c) {
  yield { type: 'stdout', data: 'line\n'.repeat(3000) };
  while (!c.signal.aborted) await new Promise((r) => setTimeout(r, 10));
};

let n = 0;
/** The fake SandboxManager, recording every exec request, with `exit` to rewrite its exit events. */
function sandbox(
  opts: {
    exit?: (ev: Exit, req: ExecRequest) => Exit;
    toolOutputForTest?: FakeSandboxOptions['toolOutputForTest'];
  } = {},
) {
  const agentId = asAgentId(`agent-${String(++n)}`);
  const fake = createFakeSandboxManager({
    config: DEFAULT_SANDBOX_CONFIG,
    commands: { emit, slow },
    ...(opts.toolOutputForTest ? { toolOutputForTest: opts.toolOutputForTest } : {}),
  });
  const requests: ExecRequest[] = [];
  const ensure = fake.ensureRunning.bind(fake);
  fake.ensureRunning = async (id, needs) => {
    const h = await ensure(id, needs);
    return {
      ...h,
      exec: async function* (req) {
        requests.push(req);
        for await (const ev of h.exec(req))
          yield ev.type === 'exit' && opts.exit ? opts.exit(ev, req) : ev;
      },
    };
  };
  return { sandboxes: fake as SandboxManager, agentId, requests, id: `run-${String(n)}` };
}

/** Replaces what the sandbox said about the full output of the command that asked for it. */
const says =
  (fields: Pick<Exit, 'fullOutputPath' | 'fullOutputError'>) =>
  (ev: Exit, req: ExecRequest): Exit => {
    if (!req.keepFullOutput) return ev;
    const { fullOutputPath: _p, fullOutputError: _e, ...rest } = ev;
    return { ...rest, ...fields };
  };

const run = (s: ReturnType<typeof sandbox>, command: string, defaultTimeoutMs?: number) =>
  bashOnce({
    sandboxes: s.sandboxes,
    agentId: s.agentId,
    dir,
    id: s.id,
    command,
    ...(defaultTimeoutMs ? { defaultTimeoutMs } : {}),
  });

/** Only the exec that ran the command (not the env's helpers). */
const commandExec = (requests: ExecRequest[]) => requests.filter((r) => r.argv[0] === 'sh');

describe('15. the env asks for the full output from Pi’s window', () => {
  /** A SandboxStep that records what the env asks for. */
  function step(exit: Exit = { type: 'exit', code: 0 }) {
    const asked: Parameters<SandboxStep['exec']>[1][] = [];
    const box: SandboxStep = {
      exec: async function* (_argv, opts) {
        asked.push(opts);
        await Promise.resolve();
        yield exit;
      },
      readFile: () => Promise.reject(new Error('unused')),
      writeFile: () => Promise.reject(new Error('unused')),
      signal: new AbortController().signal,
      notice: undefined,
      defaultTimeoutMs: 60_000,
      handle: () => Promise.reject(new Error('unused')),
    };
    return { box, asked };
  }
  const window = { maxBytes: 32_768, maxLines: 2_000, minIntervalMs: 100, bytesPerSecond: 1e6 };
  const spill = { afterBytes: 50 * 1024, afterLines: 2_000 };

  test('with spill and window: keep past the window, not past spill', async () => {
    const { box, asked } = step();
    const env = new SandboxExecutionEnv(box, { agentId: 'a', cwd: '/work' });
    await env.exec('true', { spill, window }, ctx);
    expect(asked[0]?.keepFullOutput).toEqual({ afterBytes: 32_768, afterLines: 2_000 });
  });

  test('without spill, or without window, nothing new is asked', async () => {
    for (const options of [{ window }, { spill }, {}, undefined]) {
      const { box, asked } = step();
      const env = new SandboxExecutionEnv(box, { agentId: 'a', cwd: '/work' });
      await env.exec('true', options, ctx);
      expect(asked[0]).not.toHaveProperty('keepFullOutput');
      expect(env.fullOutput).toBeUndefined();
    }
  });

  test('the path becomes Pi’s spillPath, on the result and on a time-out’s error', async () => {
    const done = step({ type: 'exit', code: 0, fullOutputPath: PATH });
    const env = new SandboxExecutionEnv(done.box, { agentId: 'a', cwd: '/work' });
    const ok = await env.exec('true', { spill, window }, ctx);
    expect(ok).toEqual({ ok: true, value: { exitCode: 0, spillPath: PATH } });
    expect(env.fullOutput).toEqual({ path: PATH });

    const late = step({ type: 'exit', code: null, signal: 'timeout', fullOutputPath: PATH });
    const env2 = new SandboxExecutionEnv(late.box, { agentId: 'a', cwd: '/work' });
    const timedOut = await env2.exec('true', { spill, window }, ctx);
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.error.code).toBe('timeout');
      expect(timedOut.error.spillPath).toBe(PATH);
    }

    const failed = step({ type: 'exit', code: 0, fullOutputError: 'disk_low' });
    const env3 = new SandboxExecutionEnv(failed.box, { agentId: 'a', cwd: '/work' });
    expect(await env3.exec('true', { spill, window }, ctx)).toEqual({
      ok: true,
      value: { exitCode: 0 },
    });
    expect(env3.fullOutput).toEqual({ error: 'disk_low' });
  });

  test('through Pi’s real bash, the numbers are what Alex is shown: 32 KB / 2,000 lines', async () => {
    const s = sandbox();
    await run(s, 'echo hi');
    expect(commandExec(s.requests).map((r) => r.keepFullOutput)).toEqual([
      { afterBytes: 32 * 1024, afterLines: 2_000 },
    ]);
    // The env's own helpers never ask.
    expect(s.requests.filter((r) => r.argv[0] !== 'sh').map((r) => r.keepFullOutput)).toEqual(
      s.requests.filter((r) => r.argv[0] !== 'sh').map(() => undefined),
    );
  });
});

describe('16. the ToolRunner passes it down and the exit fields back, unchanged', () => {
  test('keepFullOutput reaches the ExecRequest; fullOutputPath and fullOutputError come back', async () => {
    for (const extra of [
      { fullOutputPath: PATH },
      { fullOutputError: 'timeout' as const },
      {} as Partial<Exit>,
    ]) {
      const s = sandbox({ exit: (ev) => ({ ...ev, ...extra }) });
      const db = openDatabase(`${dir}/${s.id}.db`);
      migrateToolProcesses(db);
      const runner = new ToolRunner({
        db,
        sandboxes: s.sandboxes,
        agentOf: () => s.agentId,
        needsOf: () => DEFAULT_NEEDS,
        tools: [],
      });
      const decision = await allowEverything.check({
        conversationId: 'c',
        toolCallId: 't',
        tool: 'bash',
        args: {},
        runsIn: 'vm',
      });
      if (decision.kind !== 'allow') throw new Error('not allowed');
      const keep = { afterBytes: 10, afterLines: 3 };
      const events = await runner.step(
        decision.ticket,
        new AbortController().signal,
        async (box) => {
          const all: ExecEvent[] = [];
          for await (const ev of box.exec(['echo', 'hi'], { keepFullOutput: keep })) all.push(ev);
          for await (const ev of box.exec(['echo', 'plain'], {})) all.push(ev);
          return all;
        },
      );
      db.close();
      expect(s.requests[0]?.keepFullOutput).toEqual(keep);
      expect(s.requests[1]).not.toHaveProperty('keepFullOutput');
      const exits = events.filter((e): e is Exit => e.type === 'exit');
      expect(exits[0]).toEqual({ type: 'exit', code: 0, ...extra });
    }
  });
});

describe('17. the bash wrapper: failure wording, and the path in the step details', () => {
  test('a kept full output: Pi’s "Full output" line for Alex, the path in the details', async () => {
    const s = sandbox({
      exit: says({ fullOutputPath: PATH }),
    });
    const r = await run(s, 'emit lines 3000');
    expect(r.text).toContain(`Full output: ${PATH}`);
    expect(r.details.details.fullOutputPath).toBe(PATH);
    expect(r.details.status).toBe('ok');
    expect(r.text).not.toContain("couldn't be saved");
    expect(r.logs).toEqual([]);
  });

  const wording = {
    disk_low: "The full output couldn't be saved: your computer is nearly out of disk space.",
    timeout: "The full output couldn't be saved: saving took too long.",
    failed: "The full output couldn't be saved: saving failed.",
    cancelled: "The full output couldn't be saved: the step was stopped.",
  } as const;
  for (const [code, line] of Object.entries(wording) as [keyof typeof wording, string][]) {
    test(`code ${code} becomes the harness's line, with no path`, async () => {
      const s = sandbox({
        exit: says({ fullOutputError: code }),
      });
      const r = await run(s, 'emit lines 3000');
      expect(r.text).toContain(line);
      expect(r.text).not.toContain('Full output:');
      expect(r.details.details).not.toHaveProperty('fullOutputPath');
      expect(r.logs).toEqual([]);
    });
  }

  test('after a time-out: the path is in the details, and Pi’s line still reaches Alex', async () => {
    const s = sandbox({
      exit: says({ fullOutputPath: PATH }),
    });
    const r = await run(s, 'slow', 300);
    expect(r.details.status).toBe('timed-out');
    expect(r.details.details.fullOutputPath).toBe(PATH);
    expect(r.text).toContain('time limit');
    expect(r.text).toContain(`Full output: ${PATH}`);
  });

  test('after a time-out with a failed save: the harness’s line, and no path', async () => {
    const s = sandbox({
      exit: says({ fullOutputError: 'disk_low' }),
    });
    const r = await run(s, 'slow', 300);
    expect(r.details.status).toBe('timed-out');
    expect(r.details.details).not.toHaveProperty('fullOutputPath');
    expect(r.text).toContain(wording.disk_low);
  });

  test('a short command: no path, no line', async () => {
    const s = sandbox();
    const r = await run(s, 'echo hi');
    expect(r.details.details).not.toHaveProperty('fullOutputPath');
    expect(r.text).not.toContain('Full output');
    expect(r.logs).toEqual([]);
  });
});

describe('18. the mismatch log', () => {
  /** Drops whatever the sandbox said about the full output, as if its counting had drifted. */
  const drift = (ev: Exit): Exit => {
    const { fullOutputPath: _p, fullOutputError: _e, ...rest } = ev;
    return rest;
  };

  test('fires when Pi cut the output but no path or error came back, and never reaches Alex', async () => {
    const s = sandbox({ exit: drift });
    const r = await run(s, 'emit lines 3000');
    expect(r.details.truncated).toBe(true);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]?.msg).toBe('bash: warning');
    expect(JSON.stringify(r.logs[0]?.extra)).toContain('call-');
    expect(r.text).not.toMatch(/sandbox kept no full output|warning/i);
  });

  test('fires after a time-out too', async () => {
    const s = sandbox({ exit: drift });
    const r = await run(s, 'slow', 300);
    expect(r.details.status).toBe('timed-out');
    expect(r.logs.map((l) => l.msg)).toEqual(['bash: warning']);
  });

  test('stays quiet when the output wasn’t cut, or a code came back', async () => {
    const quiet = await run(sandbox({ exit: drift }), 'emit lines 10');
    expect(quiet.details.truncated).toBe(false);
    expect(quiet.logs).toEqual([]);
    const coded = await run(
      sandbox({
        exit: says({ fullOutputError: 'failed' }),
      }),
      'emit lines 3000',
    );
    expect(coded.logs).toEqual([]);
  });
});

describe('19. end to end: Pi’s real bash, the bridge, the env, the runner and the fake manager', () => {
  /** Edges of what Alex is shown (32 KB / 2,000 lines), and whether Pi cuts there. */
  const edges = [
    { command: 'emit bytes 32768', cut: false },
    { command: 'emit bytes 32769', cut: true },
    { command: 'emit lines 2000', cut: false },
    { command: 'emit lines 2001', cut: true },
    { command: 'emit lines 2000 part', cut: true },
    { command: 'emit lines 1999 part', cut: false },
  ];
  for (const { command, cut } of edges)
    test(`${command}: ${cut ? 'cut, and the full output is saved' : 'shown whole, nothing saved'}`, async () => {
      const s = sandbox();
      const r = await run(s, command);
      expect(r.details.truncated).toBe(cut);
      const path = r.details.details.fullOutputPath;
      expect(path !== undefined).toBe(cut);
      expect(r.text.includes('Full output: ')).toBe(cut);
      expect(r.logs).toEqual([]);
      if (path === undefined) return;
      expect(r.text).toContain(`Full output: ${path}`);
      expect(r.diagnostics.find((d) => d.code === 'full_output')?.message).toBe(
        `Full output: ${path}`,
      );
      // The file holds everything the command printed.
      const handle = await s.sandboxes.ensureRunning(s.agentId, DEFAULT_NEEDS);
      const [kind, count = '0', part] = command.split(' ').slice(1);
      const printed =
        kind === 'bytes'
          ? 'a'.repeat(Number(count))
          : 'a\n'.repeat(Number(count)) + (part ? 'a' : '');
      expect(new TextDecoder().decode(await handle.readFile(path))).toBe(printed);
    });

  test('a time-out keeps the output so far, marked as cut by the time limit', async () => {
    const s = sandbox();
    const r = await run(s, 'slow', 300);
    expect(r.details.status).toBe('timed-out');
    const path = r.details.details.fullOutputPath;
    if (path === undefined) throw new Error('no full output after the time-out');
    expect(r.text).toContain(`Full output: ${path}`);
    expect(r.logs).toEqual([]);
    const handle = await s.sandboxes.ensureRunning(s.agentId, DEFAULT_NEEDS);
    expect(new TextDecoder().decode(await handle.readFile(path))).toBe(
      'line\n'.repeat(3000) + '[command hit its time limit]\n',
    );
  });

  for (const error of ['disk_low', 'failed'] as const)
    test(`a save that fails (${error}) reaches Alex as the harness's line, with no path`, async () => {
      const r = await run(sandbox({ toolOutputForTest: { error } }), 'emit lines 2001');
      expect(r.details.truncated).toBe(true);
      expect(r.details.details).not.toHaveProperty('fullOutputPath');
      expect(r.text).not.toContain('Full output: ');
      expect(r.text).toContain("The full output couldn't be saved: ");
      expect(r.logs).toEqual([]);
    });

  test('a save that takes too long reaches Alex as "saving took too long"', async () => {
    const r = await run(
      sandbox({ toolOutputForTest: { delayMs: 200, timeoutMs: 20 } }),
      'emit lines 2001',
    );
    expect(r.details.details).not.toHaveProperty('fullOutputPath');
    expect(r.text).toContain("The full output couldn't be saved: saving took too long.");
  });
});
