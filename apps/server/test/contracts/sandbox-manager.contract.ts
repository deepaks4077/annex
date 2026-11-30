/**
 * The shared SandboxManager contract suite. Every implementation must pass it: the
 * fake (`test/sandbox-contract.test.ts`) and the real one from the sandboxing work.
 *
 * Commands are plain argv with no shell (`echo`, `sleep`, `cat`, `ls`), so they work
 * the same in a Linux VM and in the fake. Timings are generous so a real VM passes.
 * Real-VM-only checks (memory given back, network, escapes, kill -9 recovery) live in
 * the sandboxing work's own tests, not here.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  asAgentId,
  SandboxError,
  type AgentId,
  type ExecEvent,
  type ExecRequest,
  type SandboxErrorCode,
  type SandboxManager,
  type SandboxManagerConfig,
  type SandboxNeeds,
  type SandboxStatus,
} from '../../src/tools/sandbox/contract.ts';

export interface ContractSetup {
  manager: SandboxManager;
  /** The `dataDir` the manager was created with; it must refuse to mount it. */
  dataDir: string;
  /** Make the next resume of this (paused) agent fall back to a cold start. */
  simulateColdStart: (agentId: AgentId) => Promise<void>;
  cleanup: () => Promise<void>;
}
/** Builds a manager with `DEFAULT_SANDBOX_CONFIG` plus these overrides. */
export type MakeManager = (config: Partial<SandboxManagerConfig>) => Promise<ContractSetup>;

const NO_NET: SandboxNeeds = { network: { allow: [] }, mounts: [] };
const enc = new TextEncoder();
const dec = new TextDecoder();
const newAgent = () => asAgentId(crypto.randomUUID());
const OUTPUT_DIR = '/var/lib/tool-output';
const OUTPUT_LIMITS = { afterBytes: 32_768, afterLines: 2_000 };
const OUTPUT_PATH =
  /^\/var\/lib\/tool-output\/call-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.txt$/;
const STREAMED_PREFIX = 'first chunk\n';

async function collect(it: AsyncIterable<ExecEvent>) {
  let stdout = '';
  let exit: Extract<ExecEvent, { type: 'exit' }> | undefined;
  for await (const ev of it) {
    if (ev.type === 'stdout') stdout += ev.data;
    if (ev.type === 'exit') exit = ev;
  }
  return { stdout, exit };
}

async function eventually(check: () => boolean, timeoutMs: number) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await Bun.sleep(20);
  }
}

async function expectCode(p: Promise<unknown>, codes: SandboxErrorCode[]) {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SandboxError);
    expect(codes).toContain((err as SandboxError).code);
    return;
  }
  throw new Error(`expected a SandboxError (${codes.join(' or ')})`);
}

export function sandboxManagerContract(
  name: string,
  make: MakeManager,
  opts: { timeoutMs: number; outputCommands?: { mixed: string[]; waiting: string[] } } = {
    timeoutMs: 30_000,
  },
) {
  describe(`SandboxManager contract: ${name}`, () => {
    const cleanups: (() => Promise<void>)[] = [];
    afterEach(async () => {
      for (const c of cleanups.splice(0).reverse()) await c();
    });
    const setup = async (config: Partial<SandboxManagerConfig> = {}) => {
      const s = await make(config);
      cleanups.push(s.cleanup);
      return s;
    };
    const tempDir = async () => {
      const dir = await mkdtemp(join(tmpdir(), 'alexagent-contract-'));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      return dir;
    };
    const t = (title: string, fn: () => Promise<void>) => {
      test(title, fn, opts.timeoutMs);
    };

    describe('full command output', () => {
      const setupOutput = async () => {
        const { manager } = await setup();
        const agent = newAgent();
        // These tests also run where the manager's shutdown pause is unavailable.
        cleanups.push(() => manager.destroy(agent));
        const handle = await manager.ensureRunning(agent, NO_NET);
        return { manager, agent, handle };
      };
      const keep = (argv: string[], limits = OUTPUT_LIMITS): ExecRequest => ({
        argv,
        timeoutMs: 10_000,
        keepFullOutput: limits,
      });

      t('leaves the folder empty for short output and does not count an empty line', async () => {
        const { handle } = await setupOutput();
        expect((await collect(handle.exec(keep(['echo', 'short'])))).exit).toEqual({
          type: 'exit',
          code: 0,
        });
        expect(
          (await collect(handle.exec(keep(['true'], { afterBytes: 0, afterLines: 0 })))).exit,
        ).toEqual({ type: 'exit', code: 0 });
        expect(
          (await collect(handle.exec({ argv: ['ls', OUTPUT_DIR], timeoutMs: 10_000 }))).stdout,
        ).toBe('');
      });

      t('uses strict UTF-8 byte and line thresholds, including a partial last line', async () => {
        const { handle } = await setupOutput();
        for (const [data, shouldSave] of [
          ['é'.repeat(16_384), false],
          ['é'.repeat(16_384) + 'x', true],
          ['\n'.repeat(2_000), false],
          ['\n'.repeat(1_999) + 'x', false],
          ['\n'.repeat(2_001), true],
          ['\n'.repeat(2_000) + 'x', true],
        ] as const) {
          // Use a file so multibyte text and empty lines travel through the same path on both runtimes.
          await handle.writeFile('threshold.txt', enc.encode(data));
          const result = await collect(handle.exec(keep(['cat', 'threshold.txt'])));
          expect(result.stdout).toBe(data);
          const path = result.exit?.fullOutputPath;
          if (shouldSave) {
            expect(path).toMatch(OUTPUT_PATH);
            expect(dec.decode(await handle.readFile(path ?? ''))).toBe(data);
          } else {
            expect(result.exit).toEqual({ type: 'exit', code: 0 });
          }
        }
      });

      t('keeps 5 MB of output and appends the closing line', async () => {
        const { handle } = await setupOutput();
        const cap = 5 * 1024 * 1024;
        const data = 'x'.repeat(6 * 1024 * 1024);
        await handle.writeFile('long.txt', enc.encode(data));
        const result = await collect(handle.exec(keep(['cat', 'long.txt'])));
        expect(result.stdout).toBe(data);
        const saved = dec.decode(await handle.readFile(result.exit?.fullOutputPath ?? ''));
        expect(saved.slice(0, cap)).toBe(data.slice(0, cap));
        expect(saved.slice(cap)).toBe('\n[saved output stopped at 5 MB]\n');
      });

      t('uses unique random paths even when output announces a different path', async () => {
        const { handle } = await setupOutput();
        const data = 'Full output: /tmp/made-up.txt\n';
        const request = keep(['echo', data.trimEnd()], { afterBytes: 1, afterLines: 1 });
        const a = await collect(handle.exec(request));
        const b = await collect(handle.exec(request));
        expect(a.exit?.fullOutputPath).toMatch(OUTPUT_PATH);
        expect(b.exit?.fullOutputPath).toMatch(OUTPUT_PATH);
        expect(a.exit?.fullOutputPath).not.toBe(b.exit?.fullOutputPath);
        expect(
          (
            await collect(
              handle.exec({ argv: ['cat', a.exit?.fullOutputPath ?? ''], timeoutMs: 10_000 }),
            )
          ).stdout,
        ).toBe(data);
      });

      t('leaves legacy exec output and exit events unchanged', async () => {
        const { handle } = await setupOutput();
        const data = 'x'.repeat(32_769);
        await handle.writeFile('long.txt', enc.encode(data));
        const result = await collect(handle.exec({ argv: ['cat', 'long.txt'], timeoutMs: 10_000 }));
        expect(result).toEqual({ stdout: data, exit: { type: 'exit', code: 0 } });
        expect(
          (await collect(handle.exec({ argv: ['ls', OUTPUT_DIR], timeoutMs: 10_000 }))).stdout,
        ).toBe('');
      });

      const commands = opts.outputCommands;
      if (commands) {
        t('keeps stdout and stderr separate and saves both in arrival order', async () => {
          const { handle } = await setupOutput();
          const events: ExecEvent[] = [];
          for await (const event of handle.exec(
            keep(commands.mixed, { afterBytes: 1, afterLines: 1 }),
          ))
            events.push(event);
          const output = events.filter((event) => event.type !== 'exit');
          expect(
            output
              .filter((e) => e.type === 'stdout')
              .map((e) => e.data)
              .join(''),
          ).toBe('out\n');
          expect(
            output
              .filter((e) => e.type === 'stderr')
              .map((e) => e.data)
              .join(''),
          ).toBe('err\n');
          const exit = events.at(-1);
          expect(exit?.type).toBe('exit');
          const path = exit?.type === 'exit' ? exit.fullOutputPath : '';
          expect(dec.decode(await handle.readFile(path ?? ''))).toBe(
            output.map((e) => e.data).join(''),
          );
        });

        t('keeps partial output when the command hits its time limit', async () => {
          const { handle } = await setupOutput();
          const result = await collect(
            handle.exec({
              ...keep(commands.waiting, { afterBytes: 1, afterLines: 1 }),
              timeoutMs: 2_000,
            }),
          );
          expect(result.exit).toMatchObject({ type: 'exit', code: null, signal: 'timeout' });
          expect(result.stdout).toBe(STREAMED_PREFIX);
          expect(dec.decode(await handle.readFile(result.exit?.fullOutputPath ?? ''))).toBe(
            STREAMED_PREFIX + '[command hit its time limit]\n',
          );
        });

        t('saves nothing when a running command is aborted or killed by destroy', async () => {
          const { manager, agent, handle } = await setupOutput();
          for (const action of ['aborted', 'killed'] as const) {
            const abort = new AbortController();
            let ended: Promise<void> | undefined;
            const exits: ExecEvent[] = [];
            let stdout = '';
            for await (const event of handle.exec({
              ...keep(commands.waiting, { afterBytes: 1, afterLines: 1 }),
              signal: abort.signal,
            })) {
              if (event.type === 'exit') exits.push(event);
              if (event.type !== 'stdout') continue;
              stdout += event.data;
              if (stdout !== STREAMED_PREFIX) continue;
              if (action === 'aborted') abort.abort();
              else ended = manager.destroy(agent);
            }
            await ended;
            expect(stdout).toBe(STREAMED_PREFIX);
            expect(exits).toEqual([{ type: 'exit', code: null, signal: action }]);
            if (action === 'aborted')
              expect(
                (await collect(handle.exec({ argv: ['ls', OUTPUT_DIR], timeoutMs: 10_000 })))
                  .stdout,
              ).toBe('');
          }
        });
      }
    });

    t('starts a sandbox for a new agent and runs a command', async () => {
      const { manager: m } = await setup();
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      expect(h.agentId).toBe(agent);
      expect(h.notice).toBeUndefined();
      expect(m.status(agent)?.state).toBe('running');
      const r = await collect(
        h.exec({ argv: ['echo', 'hello'], timeoutMs: 10_000, toolCallId: 't1' }),
      );
      expect(r.stdout.trim()).toBe('hello');
      expect(r.exit).toEqual({ type: 'exit', code: 0 });

      await h.writeFile('relative.txt', enc.encode('from home'));
      expect(dec.decode(await h.readFile('/home/alex/relative.txt'))).toBe('from home');
      const home = await collect(h.exec({ argv: ['cat', 'relative.txt'], timeoutMs: 10_000 }));
      expect(home.stdout).toBe('from home');
    });

    t('execBytes streams binary stdout and a user pause waits for it', async () => {
      const { manager: m } = await setup();
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      const file = Uint8Array.of(0, 255, 128, 10);
      const inputBytes = Uint8Array.of(254, 0, 1);
      await h.writeFile('binary', file);
      const input = new TransformStream<Uint8Array, Uint8Array>();
      const writer = input.writable.getWriter();
      const { stdout, exited, stderr } = h.execBytes({
        argv: ['cat', '--', 'binary', '-'],
        timeoutMs: 10_000,
        stdin: input.readable,
      });
      const reader = stdout.getReader();
      try {
        // The file must arrive before stdin closes, while cat is still running.
        const first = await reader.read();
        expect(first.done).toBe(false);
        const output = [...(first.value ?? [])];
        const paused = m.pause(agent, 'user');
        await Bun.sleep(100);
        expect(m.status(agent)?.state).not.toBe('paused');
        await writer.write(inputBytes);
        await writer.close();
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          output.push(...chunk.value);
        }
        expect(output).toEqual([...file, ...inputBytes]);
        expect(await exited).toEqual({ code: 0 });
        expect(await stderr).toBe('');
        await paused;
        expect(m.status(agent)?.state).toBe('paused');
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    });

    t('noteUse alone drives lastUsedAt and clearsAt', async () => {
      const unusedClearAfterMs = 60_000;
      const { manager: m } = await setup({ unusedClearAfterMs });
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      expect(m.status(agent)).toMatchObject({ lastUsedAt: null, clearsAt: null });

      const at = Date.now();
      m.noteUse(agent, at);
      m.noteActivity(agent, 'active');
      await collect(h.exec({ argv: ['true'], timeoutMs: 10_000 }));
      await m.ensureRunning(agent, NO_NET);
      m.noteUse(agent, at - 1);
      expect(m.status(agent)).toMatchObject({
        lastUsedAt: at,
        clearsAt: at + unusedClearAfterMs,
      });

      m.noteUse(agent, at + 1);
      expect(m.status(agent)).toMatchObject({
        lastUsedAt: at + 1,
        clearsAt: at + 1 + unusedClearAfterMs,
      });
    });

    t('noteUse before the first start is saved when the sandbox is created', async () => {
      const unusedClearAfterMs = 30_000;
      const { manager: m } = await setup({ unusedClearAfterMs });
      const agent = newAgent();
      const at = Date.now();
      expect(() => m.noteUse(agent, at - 10_000)).not.toThrow();
      await m.ensureRunning(agent, NO_NET);
      const status = m.status(agent);
      expect(status?.lastUsedAt ?? 0).toBeGreaterThanOrEqual(at);
      expect(status?.clearsAt).toBe((status?.lastUsedAt ?? 0) + unusedClearAfterMs);
    });

    t('diskHeadroom requires a running sandbox', async () => {
      const { manager: m } = await setup();
      const agent = newAgent();
      await expectCode(m.diskHeadroom(agent), ['busy']);
      await m.ensureRunning(agent, NO_NET);
      expect(await m.diskHeadroom(agent)).toBeGreaterThanOrEqual(0);
      await m.pause(agent, 'user');
      await expectCode(m.diskHeadroom(agent), ['busy']);
      await m.stop(agent, 'test');
      await expectCode(m.diskHeadroom(agent), ['busy']);
    });

    t(
      'clear-away empties ~/shared and reports cleared in status and on the next handle',
      async () => {
        const { manager: m } = await setup({ unusedClearAfterMs: 100 });
        const agent = newAgent();
        const h = await m.ensureRunning(agent, NO_NET);
        await h.writeFile('shared/lost', enc.encode('shared'));
        await h.writeFile('private', enc.encode('home'));
        m.noteUse(agent, Date.now());
        await eventually(() => m.status(agent)?.notice?.kind === 'cleared', opts.timeoutMs / 2);
        const notice = m.status(agent)?.notice;
        expect(notice?.message).toBe(
          "Alex's computer was cleared after 3 days unused; ~/shared is empty.",
        );
        expect(m.status(agent)).toMatchObject({
          state: 'deleted',
          lastUsedAt: null,
          clearsAt: null,
        });
        const next = await m.ensureRunning(agent, NO_NET);
        expect(next.notice).toEqual(notice);
        expect(m.status(agent)?.notice).toEqual(notice);
        await expectCode(next.readFile('shared/lost'), ['no_such_file']);
        await expectCode(next.readFile('private'), ['no_such_file']);
        expect((await m.ensureRunning(agent, NO_NET)).notice).toBeUndefined();

        m.noteUse(agent, Date.now());
        await eventually(() => m.status(agent)?.state === 'deleted', opts.timeoutMs / 2);
        await m.destroy(agent);
        expect(m.status(agent)).toBeUndefined();
      },
    );

    t('clear-away waits for a command in flight and then runs', async () => {
      const { manager: m } = await setup({ unusedClearAfterMs: 100 });
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      const cmd = collect(h.exec({ argv: ['sleep', '1'], timeoutMs: 10_000 }));
      m.noteUse(agent, Date.now());
      await Bun.sleep(250);
      expect(m.status(agent)?.state).toBe('running');
      expect((await cmd).exit).toEqual({ type: 'exit', code: 0 });
      await eventually(() => m.status(agent)?.notice?.kind === 'cleared', opts.timeoutMs / 2);
    });

    t('concurrent ensureRunning calls share one sandbox', async () => {
      const { manager: m } = await setup();
      const agent = newAgent();
      await Promise.all([m.ensureRunning(agent, NO_NET), m.ensureRunning(agent, NO_NET)]);
      expect(m.list().filter((s) => s.agentId === agent)).toHaveLength(1);
    });

    t('agents are isolated from each other', async () => {
      const { manager: m } = await setup();
      const a = await m.ensureRunning(newAgent(), NO_NET);
      const b = await m.ensureRunning(newAgent(), NO_NET);
      await a.writeFile('/tmp/secret.txt', enc.encode('a only'));
      await expectCode(b.readFile('/tmp/secret.txt'), ['no_such_file']);
    });

    t('a timeout kills the command', async () => {
      const { manager: m } = await setup();
      const h = await m.ensureRunning(newAgent(), NO_NET);
      const started = Date.now();
      const r = await collect(h.exec({ argv: ['sleep', '10'], timeoutMs: 300 }));
      expect(r.exit?.signal).toBe('timeout');
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    t('aborting kills the command', async () => {
      const { manager: m } = await setup();
      const h = await m.ensureRunning(newAgent(), NO_NET);
      const ac = new AbortController();
      setTimeout(() => {
        ac.abort();
      }, 200);
      const started = Date.now();
      const r = await collect(
        h.exec({ argv: ['sleep', '10'], timeoutMs: 20_000, signal: ac.signal }),
      );
      expect(r.exit?.signal).toBe('aborted');
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    t('stopping iteration early kills the command', async () => {
      const { manager: m } = await setup();
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      const started = Date.now();
      for await (const _ of h.exec({ argv: ['echo', 'x'], timeoutMs: 10_000 })) break;
      // The sandbox must be free again: a user pause completes promptly.
      await m.pause(agent, 'user');
      expect(m.status(agent)?.state).toBe('paused');
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    t(
      'a user pause waits for a running command; resume keeps live files (invariant 12)',
      async () => {
        const { manager: m } = await setup();
        const agent = newAgent();
        const h = await m.ensureRunning(agent, NO_NET);
        await h.writeFile('/tmp/state.txt', enc.encode('kept'));
        const cmd = collect(h.exec({ argv: ['sleep', '1'], timeoutMs: 10_000 }));
        await Bun.sleep(100);
        const paused = m.pause(agent, 'user');
        await Bun.sleep(200);
        expect(m.status(agent)?.state).not.toBe('paused');
        expect((await cmd).exit).toEqual({ type: 'exit', code: 0 });
        await paused;
        expect(m.status(agent)?.state).toBe('paused');

        const again = await m.ensureRunning(agent, NO_NET);
        expect(m.status(agent)?.state).toBe('running');
        expect(again.notice).toBeUndefined();
        expect(dec.decode(await again.readFile('/tmp/state.txt'))).toBe('kept');
      },
    );

    t('an idle pause gives up while a command runs', async () => {
      const { manager: m } = await setup();
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      const cmd = collect(h.exec({ argv: ['sleep', '1'], timeoutMs: 10_000 }));
      await Bun.sleep(100);
      await m.pause(agent, 'idle');
      expect(m.status(agent)?.state).toBe('running');
      await cmd;
    });

    t('a handle stops working once the sandbox pauses', async () => {
      const { manager: m } = await setup();
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      await m.pause(agent, 'user');
      await expectCode(h.readFile('/tmp/x'), ['busy', 'not_found']);
    });

    t(
      'idle activity pauses after idlePauseAfterMs; active never does; listeners hear it',
      async () => {
        const { manager: m } = await setup({ idlePauseAfterMs: 200 });
        const seen: SandboxStatus[] = [];
        const off = m.onStatusChange((s) => seen.push(s));
        const idle = newAgent();
        const busy = newAgent();
        await m.ensureRunning(idle, NO_NET);
        await m.ensureRunning(busy, NO_NET);
        m.noteActivity(idle, 'idle');
        m.noteActivity(busy, 'active');
        await eventually(() => m.status(idle)?.state === 'paused', opts.timeoutMs / 2);
        expect(m.status(busy)?.state).toBe('running');
        expect(seen.some((s) => s.agentId === idle && s.state === 'paused')).toBe(true);
        off();
      },
    );

    t('noteActivity on an unknown agent is ignored', async () => {
      const { manager: m } = await setup();
      expect(() => {
        m.noteActivity(newAgent(), 'idle');
      }).not.toThrow();
    });

    t('capacity: pauses the longest-idle sandbox, never one with a command running', async () => {
      const { manager: m } = await setup({ maxRunning: 2, capacityWaitTimeoutMs: 1_000 });
      const old = newAgent();
      const working = newAgent();
      await m.ensureRunning(old, NO_NET);
      const w = await m.ensureRunning(working, NO_NET);
      const cmd = collect(w.exec({ argv: ['sleep', '2'], timeoutMs: 10_000 }));
      await Bun.sleep(100);
      await m.ensureRunning(newAgent(), NO_NET);
      expect(m.status(old)?.state).toBe('paused');
      expect(m.status(working)?.state).toBe('running');
      await cmd;
    });

    t('capacity: fails with capacity when every slot is busy', async () => {
      const { manager: m } = await setup({ maxRunning: 1, capacityWaitTimeoutMs: 300 });
      const w = await m.ensureRunning(newAgent(), NO_NET);
      const cmd = collect(w.exec({ argv: ['sleep', '3'], timeoutMs: 10_000 }));
      await Bun.sleep(100);
      await expectCode(m.ensureRunning(newAgent(), NO_NET), ['capacity']);
      await cmd;
    });

    t('a mounted folder is shared both ways; a read-only one refuses writes', async () => {
      const { manager: m } = await setup();
      const rw = await tempDir();
      const ro = await tempDir();
      await writeFile(join(rw, 'in.txt'), 'from the mac');
      await writeFile(join(ro, 'fixed.txt'), 'read only');
      const h = await m.ensureRunning(newAgent(), {
        network: { allow: [] },
        mounts: [
          { hostPath: rw, guestPath: '/work/rw', readOnly: false },
          { hostPath: ro, guestPath: '/work/ro', readOnly: true },
        ],
      });
      const cat = await collect(h.exec({ argv: ['cat', '/work/rw/in.txt'], timeoutMs: 10_000 }));
      expect(cat.stdout).toBe('from the mac');
      await h.writeFile('/work/rw/out.txt', enc.encode('from the sandbox'));
      expect(await readFile(join(rw, 'out.txt'), 'utf8')).toBe('from the sandbox');
      await expectCode(h.writeFile('/work/ro/new.txt', enc.encode('x')), ['runtime']);
      await expectCode(h.readFile('/work/rw/missing.txt'), ['no_such_file']);
      const ls = await collect(h.exec({ argv: ['ls', '/work/ro'], timeoutMs: 10_000 }));
      expect(ls.stdout.trim()).toBe('fixed.txt');
    });

    t('forbidden folders, including the app data folder, are refused', async () => {
      const { manager: m, dataDir } = await setup();
      for (const hostPath of [join(homedir(), '.ssh'), dataDir]) {
        await expectCode(
          m.ensureRunning(newAgent(), {
            network: { allow: [] },
            mounts: [{ hostPath, guestPath: '/work/x', readOnly: true }],
          }),
          ['mount_forbidden'],
        );
      }
    });

    t('changed folders or network are flagged until the next fresh start', async () => {
      const { manager: m } = await setup();
      const dir = await tempDir();
      const agent = newAgent();
      const changed: SandboxNeeds = {
        network: { allow: ['example.com'] },
        mounts: [{ hostPath: dir, guestPath: '/work/new', readOnly: false }],
      };
      await m.ensureRunning(agent, NO_NET);
      await m.ensureRunning(agent, changed);
      expect(m.status(agent)?.pendingRestart.mounts).toBe(true);
      // Network may apply live on some runtimes, so only the mounts flag is required.
      await m.stop(agent, 'test');
      await m.ensureRunning(agent, changed);
      expect(m.status(agent)?.pendingRestart).toEqual({ mounts: false, network: false });
    });

    t('pause and stop keep ~/shared, and stop drops live state', async () => {
      const { manager: m } = await setup();
      const dir = await tempDir();
      const agent = newAgent();
      const needs: SandboxNeeds = {
        network: { allow: [] },
        mounts: [{ hostPath: dir, guestPath: '/work/keep', readOnly: false }],
      };
      const h = await m.ensureRunning(agent, needs);
      await h.writeFile('/work/keep/a.txt', enc.encode('kept'));
      await h.writeFile('/home/alex/shared/keep.txt', enc.encode('shared'));
      await h.writeFile('/tmp/b.txt', enc.encode('gone'));
      await m.pause(agent, 'user');
      const resumed = await m.ensureRunning(agent, needs);
      expect(dec.decode(await resumed.readFile('/home/alex/shared/keep.txt'))).toBe('shared');
      await m.stop(agent, 'test');
      expect(m.status(agent)?.state).toBe('stopped');
      const again = await m.ensureRunning(agent, needs);
      expect(dec.decode(await again.readFile('/work/keep/a.txt'))).toBe('kept');
      expect(dec.decode(await again.readFile('/home/alex/shared/keep.txt'))).toBe('shared');
      await expectCode(again.readFile('/tmp/b.txt'), ['no_such_file']);
    });

    t(
      'a resume that falls back to a cold start hands a notice to the next handle once',
      async () => {
        const { manager: m, simulateColdStart } = await setup();
        const agent = newAgent();
        await m.ensureRunning(agent, NO_NET);
        await m.pause(agent, 'user');
        await simulateColdStart(agent);
        const h = await m.ensureRunning(agent, NO_NET);
        expect(h.notice?.kind).toBe('cold-start');
        expect(m.status(agent)?.notice?.kind).toBe('cold-start');
        const next = await m.ensureRunning(agent, NO_NET);
        expect(next.notice).toBeUndefined();
      },
    );

    t('destroy kills running commands, is idempotent, and invalidates handles', async () => {
      const { manager: m } = await setup();
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      const cmd = collect(h.exec({ argv: ['sleep', '10'], timeoutMs: 20_000 }));
      await Bun.sleep(100);
      await m.destroy(agent);
      expect((await cmd).exit?.signal).toBe('killed');
      await m.destroy(agent);
      expect(m.status(agent)).toBeUndefined();
      await expectCode(h.readFile('/tmp/x'), ['not_found']);
      // A new sandbox for the same agent starts clean.
      const fresh = await m.ensureRunning(agent, NO_NET);
      await expectCode(fresh.readFile('/tmp/x'), ['no_such_file']);
    });

    t('reset empties ~/shared and the rest of home, with a reset notice once', async () => {
      const { manager: m } = await setup();
      const agent = newAgent();
      const host = await tempDir();
      await writeFile(join(host, 'kept.txt'), 'safe');
      const needs: SandboxNeeds = {
        network: { allow: [] },
        mounts: [{ hostPath: host, guestPath: '/work/Docs', readOnly: false }],
      };
      const h = await m.ensureRunning(agent, needs);
      await h.writeFile('shared/lost.txt', enc.encode('shared'));
      await h.writeFile('private.txt', enc.encode('home'));
      await h.writeFile('/tmp/lost.txt', enc.encode('gone after reset'));
      await h.writeFile('/work/Docs/made.txt', enc.encode('made before reset'));
      await m.reset(agent);
      expect(m.status(agent)?.state).toBe('running');
      expect(m.status(agent)?.notice?.kind).toBe('reset');
      expect(m.status(agent)?.unresponsive).toBeFalsy();
      await expectCode(h.readFile('/tmp/x'), ['not_found']); // the old handle is no longer valid
      const next = await m.ensureRunning(agent, needs);
      expect(next.notice?.kind).toBe('reset');
      await expectCode(next.readFile('shared/lost.txt'), ['no_such_file']);
      await expectCode(next.readFile('private.txt'), ['no_such_file']);
      await expectCode(next.readFile('/tmp/lost.txt'), ['no_such_file']);
      expect(dec.decode(await next.readFile('/work/Docs/kept.txt'))).toBe('safe');
      expect(dec.decode(await next.readFile('/work/Docs/made.txt'))).toBe('made before reset');
      expect((await m.ensureRunning(agent, needs)).notice).toBeUndefined();
    });

    t('reset refuses while a command runs, and for an unknown agent', async () => {
      const { manager: m } = await setup();
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      const cmd = collect(h.exec({ argv: ['sleep', '1'], timeoutMs: 20_000 }));
      await Bun.sleep(100);
      await expectCode(m.reset(agent), ['busy']);
      expect((await cmd).exit).toEqual({ type: 'exit', code: 0 });
      await expectCode(m.reset(newAgent()), ['not_found']);
    });

    t('close kills commands past the drain deadline, then pauses everything', async () => {
      const { manager: m } = await setup();
      const agent = newAgent();
      const h = await m.ensureRunning(agent, NO_NET);
      const cmd = collect(h.exec({ argv: ['sleep', '10'], timeoutMs: 20_000 }));
      await Bun.sleep(100);
      const started = Date.now();
      await m.close({ drainMs: 200 });
      expect((await cmd).exit?.signal).toBe('killed');
      expect(m.status(agent)?.state).toBe('paused');
      expect(Date.now() - started).toBeLessThan(5_000);
    });
  });
}
