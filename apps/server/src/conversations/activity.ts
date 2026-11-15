/**
 * The agent's activity, derived from its conversation ("Agent (D19)"), and the signals
 * sent to the SandboxManager.
 */
import type { AgentActivity, AgentId } from '../tools/sandbox/contract.ts';

export type ConversationActivity = {
  /** An answer is running, or messages are waiting their turn. */
  working: boolean;
  /** At least one approval is waiting for you. */
  awaitingUser: boolean;
  finished?: boolean;
};

const ORDER: readonly AgentActivity[] = ['active', 'awaiting-user', 'idle', 'finished'];

/**
 * The one function that maps conversation states to the agent's activity. While each agent has one
 * conversation it just passes that state through; with several, the most active one wins.
 */
export function agentActivity(conversations: readonly ConversationActivity[]): AgentActivity {
  let best: AgentActivity = 'idle';
  let first = true;
  for (const c of conversations) {
    // A waiting approval wins over the end of the run that asked for it: with block-then-retry the
    // run stops right after asking, so "active" there would only flap (awaiting-user, active, …).
    const a: AgentActivity = c.awaitingUser
      ? 'awaiting-user'
      : c.working
        ? 'active'
        : c.finished
          ? 'finished'
          : 'idle';
    if (first || ORDER.indexOf(a) < ORDER.indexOf(best)) best = a;
    first = false;
  }
  return best;
}

/** Sends each agent's activity when it changes (never the same signal twice in a row). */
export class ActivitySignals {
  private readonly last = new Map<string, AgentActivity>();
  private readonly deps: {
    agentOf(conversationId: string): AgentId | undefined;
    noteActivity(agentId: AgentId, activity: AgentActivity): void;
  };

  constructor(deps: ActivitySignals['deps']) {
    this.deps = deps;
  }

  /** From the HarnessPool's run-state changes. */
  update(conversationId: string, state: ConversationActivity): void {
    this.send(conversationId, agentActivity([state]));
  }

  /** From the ApprovalService when it asks you (it owns that state). */
  send(conversationId: string, activity: AgentActivity): void {
    if (this.last.get(conversationId) === activity) return;
    const agentId = this.deps.agentOf(conversationId);
    if (!agentId) return;
    this.last.set(conversationId, activity);
    this.deps.noteActivity(agentId, activity);
  }

  forget(conversationId: string): void {
    this.last.delete(conversationId);
  }
}
