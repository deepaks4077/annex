/**
 * MVP stage 2, build step 2 (scenario steps 2-4): the ApprovalService as the
 * permission check, approval requests, Approve once / Decline, and the agent's activity signals.
 * Scripted model and fake SandboxManager only (D20).
 */
import { afterEach, expect, test } from 'bun:test';
import type { Approval, ConversationEvent } from '@alexagent/protocol';
import type { PermissionRequest } from '../src/approvals/gate.ts';
import { startAgent, type TestAgent } from './helpers.ts';
import type { FakeCommand } from './fakes/fake-sandbox-manager.ts';
import { assistantText, spiedSandbox, stepItem } from './tool-helpers.ts';
import { networkOn } from './approval-fixtures.ts';

let agent: TestAgent | undefined;
afterEach(async () => {
  await agent?.dispose();
  agent = undefined;
});

/** `mark <name>`: a command that changes things, and counts how often it really ran. */
function marker() {
  const runs: string[] = [];
  const mark: FakeCommand = (args) => {
    runs.push(args.join(' '));
    return Promise.resolve([{ type: 'stdout', data: `marked ${args.join(' ')}\n` }]);
  };
  return { runs, mark };
}

async function open() {
  const m = marker();
  const spy = spiedSandbox({ commands: { mark: m.mark } });
  agent = await startAgent(undefined, {}, { ...spy.parts, sandboxPolicyOf: networkOn });
  const conv = await agent.create();
  const events = agent.events(conv.id);
  await events.until((e) => e.type === 'snapshot');
  return { agent, conv, events, spy, runs: m.runs };
}

const approvalEvent = (e: ConversationEvent): Approval | undefined =>
  e.type === 'approval' ? e.approval : undefined;

const decide = (a: TestAgent, id: string, body: unknown) =>
  a.request('POST', `/api/approvals/${id}`, body);

test('(a) a look-only command (ls) is allowed without asking, and runs', async () => {
  const { agent, conv, events } = await open();
  await agent.send(conv.id, 'run ls /work');
  const step = stepItem(await events.until((e) => stepItem(e) !== undefined));
  expect(step).toMatchObject({ command: 'ls /work', status: 'ok' });
  expect(events.events.some((e) => e.type === 'approval')).toBe(false);
  expect(agent.approvals.list(conv.id)).toEqual([]);
});

test('Balanced allows write and edit inside shared and still checks other paths', async () => {
  const balanced = await startAgent(undefined, { policy: 'balanced' });
  agent = balanced;
  const conv = await balanced.create();
  const check = (tool: 'write' | 'edit', path: string) =>
    balanced.approvals.check({
      conversationId: conv.id,
      toolCallId: crypto.randomUUID(),
      tool,
      args: { path },
      runsIn: 'vm',
    });

  expect((await check('write', '/home/alex/shared/report.txt')).kind).toBe('allow');
  expect((await check('edit', '../home/alex/shared/sub/report.txt')).kind).toBe('allow');
  expect(balanced.approvals.list(conv.id)).toEqual([]);

  for (const path of ['/home/alex/shared-backup/file', '/home/alex/shared/../file']) {
    expect((await check('edit', path)).kind).toBe('block');
  }
  expect(balanced.approvals.list(conv.id, 'pending')).toHaveLength(2);
  expect((await check('write', '/home/alex/shared/.ssh/id_rsa')).kind).toBe('block');
  expect(balanced.approvals.list(conv.id, 'pending')).toHaveLength(2);
});

test('(b) ask → Approve once → the same call runs once → used up; the same step later asks again', async () => {
  const { agent, conv, events, spy, runs } = await open();
  const agentId = agent.service.agentOf(conv.id);
  await agent.send(conv.id, 'change mark notes.txt');

  const asked = approvalEvent(await events.until((e) => approvalEvent(e)?.status === 'pending'));
  expect(asked).toMatchObject({ tool: 'bash', command: 'mark notes.txt', folder: '/work' });
  const blocked = stepItem(await events.until((e) => stepItem(e) !== undefined));
  expect(blocked?.status).toBe('blocked');
  expect(blocked?.output).toBe('Waiting for your OK: see the request below.');
  await events.until((e) => assistantText(e)?.includes('needs your OK') === true);
  expect(runs).toEqual([]);
  expect(spy.activity.filter((s) => s.agentId === agentId).map((s) => s.activity)).toContain(
    'awaiting-user',
  );
  // Listed as pending, and in a fresh snapshot.
  const listed = (await (
    await agent.request('GET', `/api/conversations/${conv.id}/approvals?status=pending`)
  ).json()) as Approval[];
  expect(listed.map((a) => a.id)).toEqual([asked?.id ?? '']);
  expect(agent.service.get(conv.id).needsApproval).toBe(true);
  expect(agent.service.list().find((c) => c.id === conv.id)?.needsApproval).toBe(true);

  const res = await decide(agent, asked?.id ?? '', { decision: 'approve' });
  expect(res.status).toBe(200);
  expect(((await res.json()) as Approval).status).toBe('approved');
  expect(agent.service.get(conv.id).needsApproval).toBe(false);
  await events.until(
    (e) =>
      e.type === 'item' && e.item.role === 'user' && e.item.text === `Approved ${asked?.id ?? ''}`,
  );
  const ran = stepItem(await events.until((e) => stepItem(e)?.status === 'ok'));
  expect(ran?.command).toBe('mark notes.txt');
  await events.until((e) => assistantText(e)?.startsWith('Done') === true);
  expect(runs).toEqual(['notes.txt']);
  expect(agent.approvals.get(asked?.id ?? '')?.status).toBe('consumed');
  await events.until((e) => approvalEvent(e)?.status === 'consumed');

  // Used once: the identical step asks again.
  await agent.send(conv.id, 'change mark notes.txt');
  const again = approvalEvent(
    await events.until(
      (e) =>
        approvalEvent(e)?.status === 'pending' &&
        e.type === 'approval' &&
        e.approval.id !== asked?.id,
    ),
  );
  expect(again?.command).toBe('mark notes.txt');
  await events.until(
    (e) =>
      assistantText(e)?.includes('needs your OK') === true &&
      events.events.filter((x) => assistantText(x)?.includes('needs your OK')).length === 2,
  );
  expect(runs).toEqual(['notes.txt']);
});

test('(c) Decline with a note: the model is told, stops, and the command never runs', async () => {
  const { agent, conv, events, runs } = await open();
  await agent.send(conv.id, 'change mark report.csv');
  const asked = approvalEvent(await events.until((e) => approvalEvent(e)?.status === 'pending'));
  const id = asked?.id ?? '';
  const res = await decide(agent, id, { decision: 'decline', note: 'Not that file, please.' });
  expect(res.status).toBe(200);
  expect((await res.json()) as Approval).toMatchObject({
    status: 'denied',
    note: 'Not that file, please.',
  });
  await events.until(
    (e) =>
      e.type === 'item' &&
      e.item.role === 'user' &&
      e.item.text === `Declined ${id}: Not that file, please.`,
  );
  const reply = await events.until((e) => assistantText(e)?.startsWith('Understood') === true);
  expect(assistantText(reply)).toContain('Not that file, please.');
  await Bun.sleep(100);
  expect(runs).toEqual([]);
  expect(events.events.filter((e) => stepItem(e)?.status === 'ok')).toEqual([]);
});

test('(d) a Locked command is refused as "not allowed" and never creates an approval', async () => {
  const { agent, conv, events, spy } = await open();
  await agent.send(conv.id, 'change cat ~/.ssh/id_rsa');
  const step = stepItem(await events.until((e) => stepItem(e) !== undefined));
  expect(step?.status).toBe('blocked');
  expect(step?.output).toContain(
    'Not allowed: it touches a password, key or cloud-credential folder',
  );
  await events.until((e) => assistantText(e)?.startsWith("I can't do that") === true);
  expect(agent.approvals.list(conv.id)).toEqual([]);
  expect(events.events.some((e) => e.type === 'approval')).toBe(false);
  expect(spy.activity.map((s) => s.activity)).not.toContain('awaiting-user');
  // Even look-only programs are refused on Locked targets, and so is reaching the Mac.
  for (const command of ['ls ~/.aws', 'curl http://127.0.0.1:4317/api/conversations']) {
    const decision = await agent.approvals.check({
      conversationId: conv.id,
      toolCallId: `t-${command}`,
      tool: 'bash',
      args: { command },
      runsIn: 'vm',
    });
    expect(decision.kind).toBe('block');
  }
  expect(agent.approvals.list(conv.id)).toEqual([]);
});

test('(g) deciding twice the same way is a no-op; a different second decision is 409; unknown is 404', async () => {
  const { agent, conv, events } = await open();
  await agent.send(conv.id, 'change mark a');
  const id =
    approvalEvent(await events.until((e) => approvalEvent(e)?.status === 'pending'))?.id ?? '';
  expect((await decide(agent, id, { decision: 'approve' })).status).toBe(200);
  expect((await decide(agent, id, { decision: 'approve' })).status).toBe(200);
  expect((await decide(agent, id, { decision: 'decline' })).status).toBe(409);
  expect((await decide(agent, crypto.randomUUID(), { decision: 'approve' })).status).toBe(404);
  expect((await decide(agent, id, { decision: 'maybe' })).status).toBe(400);
  await events.until((e) => assistantText(e)?.startsWith('Done') === true);
  // The follow-up was submitted once.
  const snap = agent.events(conv.id);
  const s = await snap.until((e) => e.type === 'snapshot');
  const followUps = s.type === 'snapshot' ? s.items.filter((i) => i.text === `Approved ${id}`) : [];
  expect(followUps).toHaveLength(1);
  snap.close();
});

test('(D-HA2) the check is safe to repeat: no second card, and a used approval never allows a second run', async () => {
  const { agent, conv } = await open();
  const call: PermissionRequest = {
    conversationId: conv.id,
    toolCallId: 'call-x',
    tool: 'bash',
    args: { command: 'mark twice' },
    runsIn: 'vm',
  };
  const first = await agent.approvals.check(call);
  const second = await agent.approvals.check(call); // Pi re-asks after a crash
  expect(first.kind).toBe('block');
  expect(second).toEqual(first);
  const pending = agent.approvals.list(conv.id, 'pending');
  expect(pending).toHaveLength(1);

  await agent.approvals.decide(pending[0]?.id ?? '', { decision: 'approve' });
  const retry = { ...call, toolCallId: 'call-y' };
  const allowed = await agent.approvals.check(retry);
  expect(allowed.kind === 'allow' && allowed.ticket.approvalId).toBe(pending[0]?.id ?? '');
  // A crash after the approval was used, before the step ran: Pi asks again for the same call.
  const reasked = await agent.approvals.check(retry);
  expect(reasked.kind).toBe('block');
  expect(agent.approvals.list(conv.id, 'pending')).toHaveLength(1); // a new card: approve again
  expect(agent.approvals.list(conv.id, 'consumed')).toHaveLength(1);
});

test('(h) agentActivity: active while working, awaiting-user while it waits for you, then active and idle', async () => {
  const { agent, conv, events, spy } = await open();
  const agentId = agent.service.agentOf(conv.id);
  const signals = () => spy.activity.filter((s) => s.agentId === agentId).map((s) => s.activity);
  await agent.send(conv.id, 'change mark x');
  const id =
    approvalEvent(await events.until((e) => approvalEvent(e)?.status === 'pending'))?.id ?? '';
  await events.until((e) => assistantText(e)?.includes('needs your OK') === true);
  await Bun.sleep(50);
  // The run ended, but you still owe an answer: awaiting-user, not idle.
  expect(signals().at(-1)).toBe('awaiting-user');
  expect(signals()).toContain('active');

  await decide(agent, id, { decision: 'approve' });
  await events.until((e) => assistantText(e)?.startsWith('Done') === true);
  for (let i = 0; i < 20 && signals().at(-1) !== 'idle'; i++) await Bun.sleep(25);
  const all = signals();
  const fromAsk = all.slice(all.indexOf('awaiting-user'));
  expect(fromAsk).toEqual(['awaiting-user', 'active', 'idle']);
  expect(all.slice(0, all.indexOf('awaiting-user')).at(-1)).toBe('active');
});
