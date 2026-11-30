/**
 * MVP stage 2, build step 1: the scripted model calls `bash`, the permission check
 * (a stand-in that allows everything) lets it through, and the ToolRunner runs it in the
 * conversation's agent's sandbox (the fake SandboxManager). No live model calls (D20).
 */
import { afterEach, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { asAgentId } from '../src/tools/sandbox/contract.ts';
import { DEFAULT_NEEDS } from '../src/tools/types.ts';
import { stagingDirFor, startAgent, type TestAgent } from './helpers.ts';
import { assistantText, liveStep, spiedSandbox, stepItem } from './tool-helpers.ts';

let agent: TestAgent | undefined;
afterEach(async () => {
  await agent?.dispose();
  agent = undefined;
});

async function open(...args: Parameters<typeof startAgent>) {
  agent = await startAgent(...args);
  const conv = await agent.create();
  const events = agent.events(conv.id);
  await events.until((e) => e.type === 'snapshot');
  return { agent, conv, events };
}

test('(a) run ls / → bash → ToolRunner → ensureRunning(agent id) → step over SSE and in the transcript', async () => {
  const spy = spiedSandbox({ allowAll: true });
  const { agent, conv, events } = await open(undefined, {}, spy.parts);
  expect((await agent.send(conv.id, 'run ls /')).status).toBe(202);

  const step = stepItem(await events.until((e) => stepItem(e) !== undefined));
  expect(step).toMatchObject({ tool: 'bash', command: 'ls /', status: 'ok', exitCode: 0 });
  expect(step?.output).toContain('bin\n');
  expect(step?.output).toContain('work\n');
  const answer = await events.until((e) => assistantText(e)?.startsWith('Done') === true);
  expect(answer.type).toBe('item');

  // The sandbox is the conversation's agent's, with this step's needs: network off and the read-only hand-over mount.
  const agentId = agent.service.agentOf(conv.id);
  if (!agentId) throw new Error('Missing sandbox agent');
  expect(spy.ensureCalls).toEqual([
    {
      agentId,
      needs: {
        ...DEFAULT_NEEDS,
        mounts: [
          {
            hostPath: realpathSync(join(stagingDirFor(agent.dataDir), conv.id, 'in')),
            guestPath: '/work/.in',
            readOnly: true,
          },
        ],
      },
    },
  ]);
  expect(agent.db.query('SELECT COUNT(*) AS n FROM tool_processes').get()).toEqual({ n: 0 });

  // A fresh connection gets the step in its snapshot (it's in the saved transcript).
  events.close();
  const again = agent.events(conv.id);
  const snap = await again.until((e) => e.type === 'snapshot');
  const steps = snap.type === 'snapshot' ? snap.items.filter((i) => i.role === 'step') : [];
  expect(steps.map((s) => s.step?.command)).toEqual(['ls /']);
  again.close();
});

test('(b) the time limit ends a long command with a clear result', async () => {
  const { agent, conv, events } = await open(
    undefined,
    { toolTimeoutMs: 300 },
    spiedSandbox({ allowAll: true }).parts,
  );
  const started = Date.now();
  await agent.send(conv.id, 'run sleep 30');
  const step = stepItem(await events.until((e) => stepItem(e) !== undefined));
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(step?.status).toBe('timed-out');
  const answer = await events.until((e) => assistantText(e) !== undefined);
  expect(assistantText(answer)).toContain('time limit');
});

test('(b) stop ends a running command within 5 s, and its output streams while it runs', async () => {
  const { agent, conv, events } = await open(undefined, {}, spiedSandbox({ allowAll: true }).parts);
  await agent.send(conv.id, 'run drip');
  const running = await events.until((e) => (liveStep(e)?.output ?? '').includes('tick'));
  expect(liveStep(running)).toMatchObject({ status: 'running', command: 'drip' });
  expect(agent.runner.isBusy(conv.id)).toBe(true);

  const stoppedAt = Date.now();
  expect((await agent.request('POST', `/api/conversations/${conv.id}/abort`)).status).toBe(204);
  const step = stepItem(await events.until((e) => stepItem(e) !== undefined));
  expect(Date.now() - stoppedAt).toBeLessThan(5_000);
  expect(step?.status).toBe('stopped');
  expect(agent.runner.isBusy(conv.id)).toBe(false);
  expect(agent.db.query('SELECT COUNT(*) AS n FROM tool_processes').get()).toEqual({ n: 0 });
});

test('(c) long output keeps its end (at most 32 KB or 2,000 lines), with a note', async () => {
  // "Limits": Pi's bash keeps the end of the output; we set its limit to 32 KB.
  const { agent, conv, events } = await open(undefined, {}, spiedSandbox({ allowAll: true }).parts);
  await agent.send(conv.id, 'run seq 20000'); // about 108 KB
  const step = stepItem(await events.until((e) => stepItem(e) !== undefined));
  expect(step?.status).toBe('ok');
  expect(step?.truncated).toBe(true);
  const output = step?.output ?? '';
  expect(Buffer.byteLength(output)).toBeLessThan(32 * 1024 + 300);
  expect(output.startsWith('1\n')).toBe(false);
  expect(output).toContain('19999\n20000\n');
  expect(output).not.toContain('<harness>'); // Pi's note is for the model; the card says "cut"
});

test('(f) a capacity error reaches the step result as "too many busy workers"', async () => {
  const spy = spiedSandbox({
    allowAll: true,
    config: { maxRunning: 1, capacityWaitTimeoutMs: 200 },
  });
  const { agent, conv, events } = await open(undefined, {}, spy.parts);
  // Another worker holds the only slot with a running command.
  const busy = await spy.fake.ensureRunning(asAgentId('other-agent'), DEFAULT_NEEDS);
  const hold = new AbortController();
  const holding = (async () => {
    for await (const _ of busy.exec({
      argv: ['sleep', '30'],
      timeoutMs: 60_000,
      signal: hold.signal,
    }));
  })();
  await Bun.sleep(20);

  await agent.send(conv.id, 'run echo hi');
  const step = stepItem(await events.until((e) => stepItem(e) !== undefined));
  expect(step?.status).toBe('capacity');
  expect(step?.output).toContain('Too many busy workers');
  const answer = await events.until((e) => assistantText(e) !== undefined);
  expect(assistantText(answer)).toContain('busy');
  hold.abort();
  await holding;
});

test("(f) a sandbox notice (started fresh, lost live state) reaches that step's result", async () => {
  const spy = spiedSandbox({ allowAll: true });
  const { agent, conv, events } = await open(undefined, {}, spy.parts);
  await agent.send(conv.id, 'run echo one');
  const first = stepItem(await events.until((e) => stepItem(e)?.command === 'echo one'));
  expect(first?.notice).toBeUndefined();
  await events.until((e) => assistantText(e) !== undefined);

  const agentId = agent.service.agentOf(conv.id) ?? asAgentId('');
  await spy.fake.pause(agentId, 'user');
  await spy.fake.simulateColdStart(agentId);
  await agent.send(conv.id, 'run echo two');
  const second = stepItem(await events.until((e) => stepItem(e)?.command === 'echo two'));
  expect(second?.status).toBe('ok');
  expect(second?.notice).toContain('started fresh');
  // Only the first handle after the event carries it.
  await events.until(
    (e) => assistantText(e) !== undefined && e.type === 'item' && e.item.text.startsWith('Done'),
  );
  await agent.send(conv.id, 'run echo three');
  const third = stepItem(await events.until((e) => stepItem(e)?.command === 'echo three'));
  expect(third?.notice).toBeUndefined();
});
