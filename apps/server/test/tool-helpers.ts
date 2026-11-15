/** Helpers for the tool tests: a fake SandboxManager the test can see into, and step lookups. */
import type { ConversationEvent, Step } from '@alexagent/protocol';
import type { AlexAgentOverrides } from '../src/app.ts';
import { allowEverything } from '../src/approvals/gate.ts';
import { FAKE_DEV_COMMANDS } from '../src/sandbox-choice.ts';
import type {
  AgentActivity,
  AgentId,
  ExecRequest,
  SandboxNeeds,
  SandboxManagerConfig,
} from '../src/tools/sandbox/contract.ts';
import {
  createFakeSandboxManager,
  type FakeCommand,
  type FakeSandboxManager,
} from './fakes/fake-sandbox-manager.ts';

/** `drip`: prints "tick" every 50 ms until it is stopped. */
export const drip: FakeCommand = async function* (_args, ctx) {
  while (!ctx.signal.aborted) {
    yield { type: 'stdout', data: 'tick\n' };
    await new Promise((r) => setTimeout(r, 50));
  }
};

export function spiedSandbox(
  opts: {
    commands?: Record<string, FakeCommand>;
    config?: Partial<SandboxManagerConfig>;
    /** Skip approvals (ToolRunner tests): every call is allowed. */
    allowAll?: boolean;
  } = {},
) {
  const ensureCalls: { agentId: AgentId; needs: SandboxNeeds }[] = [];
  const execs: ExecRequest[] = [];
  const destroyed: AgentId[] = [];
  let fake: FakeSandboxManager | undefined;
  const activity: { agentId: AgentId; activity: AgentActivity }[] = [];
  const parts: AlexAgentOverrides = {
    ...(opts.config ? { sandboxConfig: opts.config } : {}),
    ...(opts.allowAll ? { gate: allowEverything } : {}),
    createSandboxManager: (deps) => {
      const f = createFakeSandboxManager({
        ...deps,
        commands: { ...FAKE_DEV_COMMANDS, drip, ...opts.commands },
      });
      const ensure = f.ensureRunning.bind(f);
      f.ensureRunning = async (agentId, needs) => {
        ensureCalls.push({ agentId, needs });
        const handle = await ensure(agentId, needs);
        return {
          ...handle,
          exec: (req) => {
            execs.push(req);
            return handle.exec(req);
          },
        };
      };
      const destroy = f.destroy.bind(f);
      f.destroy = (agentId) => {
        destroyed.push(agentId);
        return destroy(agentId);
      };
      const note = f.noteActivity.bind(f);
      f.noteActivity = (agentId, a) => {
        activity.push({ agentId, activity: a });
        note(agentId, a);
      };
      fake = f;
      return Promise.resolve(f);
    },
  };
  return {
    parts,
    ensureCalls,
    /** Every command the sandbox was asked to run, with its time limit. */
    execs,
    destroyed,
    /** Every `noteActivity` signal, in order. */
    activity,
    get fake(): FakeSandboxManager {
      if (!fake) throw new Error('the agent has not created its sandbox manager yet');
      return fake;
    },
  };
}

/** A finished step, from an `item` event. */
export const stepItem = (e: ConversationEvent): Step | undefined =>
  e.type === 'item' && e.item.role === 'step' ? e.item.step : undefined;

/** A running step, from a `live` event. */
export const liveStep = (e: ConversationEvent): Step | undefined =>
  e.type === 'live' ? e.live.steps[0] : undefined;

export const assistantText = (e: ConversationEvent): string | undefined =>
  e.type === 'item' && e.item.role === 'assistant' ? e.item.text : undefined;

/** An assistant message matching `pred`, whether it arrives later or is already in the snapshot. */
export const answered =
  (pred: (text: string) => boolean) =>
  (e: ConversationEvent): boolean =>
    e.type === 'snapshot'
      ? e.items.some((i) => i.role === 'assistant' && pred(i.text))
      : e.type === 'item' && e.item.role === 'assistant' && pred(e.item.text);
