/**
 * The conversation's sandbox for the browser: its status as a `SandboxView`, pushed
 * from the SandboxManager's `onStatusChange` to the conversation's event stream, and the Pause
 * button's route. Agent ids stay on the server.
 */
import type { SandboxView } from '@alexagent/protocol';
import { Conflict, NotFound } from './errors.ts';
import {
  SandboxError,
  type AgentId,
  type SandboxManager,
  type SandboxStatus,
} from '../tools/sandbox/contract.ts';

export function sandboxView(status: SandboxStatus): SandboxView {
  return {
    state: status.state,
    pendingRestart: status.pendingRestart.mounts || status.pendingRestart.network,
    ...(status.notice ? { notice: noticeForYou(status.notice) } : {}),
    ...(status.unresponsive ? { unresponsive: true } : {}),
  };
}

/** The bar speaks to you; the agent's own wording ("Your computer…") goes in its tool result. */
function noticeForYou(notice: SandboxStatus['notice'] & object): string {
  if (notice.kind === 'reset') return "You reset the agent's computer. This emptied Shared.";
  if (notice.kind === 'unresponsive') return "The agent's computer isn't responding.";
  return notice.message;
}

/** the line the conversation gets when you press Reset computer. */
export const RESET_NOTE = "You reset the agent's computer.";

export class SandboxFeed {
  private readonly listeners = new Map<string, Set<(view: SandboxView) => void>>();
  private readonly stop: () => void;
  private readonly d: {
    sandboxes: SandboxManager;
    agentOf(conversationId: string): AgentId | undefined;
    conversationOfAgent(agentId: AgentId): string | undefined;
    /** Adds a plain line to the conversation (the harness's `note`). */
    note?(conversationId: string, text: string): Promise<void>;
    cleared?(conversationId: string): void;
  };

  constructor(deps: SandboxFeed['d']) {
    this.d = deps;
    this.stop = deps.sandboxes.onStatusChange((status) => {
      const id = this.d.conversationOfAgent(status.agentId);
      if (!id) return;
      const view = sandboxView(status);
      for (const fn of this.listeners.get(id) ?? []) fn(view);
    });
  }

  /** The sandbox now, or null before the agent's first step. */
  view(conversationId: string): SandboxView | null {
    const agentId = this.d.agentOf(conversationId);
    const status = agentId ? this.d.sandboxes.status(agentId) : undefined;
    return status ? sandboxView(status) : null;
  }

  subscribe(conversationId: string, fn: (view: SandboxView) => void): () => void {
    const set = this.listeners.get(conversationId) ?? new Set();
    set.add(fn);
    this.listeners.set(conversationId, set);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.listeners.delete(conversationId);
    };
  }

  /**
   * The Pause button. Idempotent; a pause asked during a command happens when the command ends
   * (`pause(agentId, 'user')`). Nothing to pause before the first step.
   */
  async pause(conversationId: string): Promise<void> {
    const agentId = this.d.agentOf(conversationId);
    if (!agentId || !this.d.sandboxes.status(agentId)) return;
    await this.d.sandboxes.pause(agentId, 'user');
  }

  /**
   * Reset computer (G5): only from your click. Refused (`busy`) while a
   * step runs. Afterwards the conversation says you reset it.
   */
  async reset(conversationId: string): Promise<void> {
    const agentId = this.d.agentOf(conversationId);
    if (!agentId || !this.d.sandboxes.status(agentId))
      throw new NotFound("The agent doesn't have a computer yet.");
    try {
      await this.d.sandboxes.reset(agentId);
    } catch (error) {
      if (error instanceof SandboxError && error.code === 'busy')
        throw new Conflict('A step is running. Stop it first, then reset the computer.');
      if (error instanceof SandboxError && error.code === 'not_found')
        throw new NotFound("The agent doesn't have a computer yet.");
      throw error;
    }
    this.d.cleared?.(conversationId);
    await this.d.note?.(conversationId, RESET_NOTE);
  }

  close(): void {
    this.stop();
    this.listeners.clear();
  }
}
