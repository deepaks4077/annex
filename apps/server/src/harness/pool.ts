/**
 * HarnessPool: opens conversations on demand, one copy each, closes quiet ones,
 * and reports run state changes.
 */
import { join } from 'node:path';
import type { MessageShare, ModelId } from '@alexagent/protocol';
import type { Models } from '@earendil-works/pi-ai/models';
import type { ExtraReserve } from './compaction.ts';
import type { MemoryPort } from './memory-port.ts';
import {
  openConversationHarness,
  type ConversationHarness,
  type InputPlacement,
  type OpenOptions,
  type RunState,
} from './open.ts';
import type { ToolBridgeDeps } from './tool-bridge.ts';

export class ConversationBroken extends Error {
  readonly conversationId: string;
  constructor(conversationId: string, cause: unknown) {
    super(`Conversation ${conversationId} can't be opened: ${String(cause)}`, { cause });
    this.conversationId = conversationId;
  }
}

/**
 * Only `compacted` is built so far: a summary of older
 * messages was placed. Nobody writes anything for it; the UI shows the note from the record.
 */
export type RunEvent = { type: 'compacted'; entryId: string; reason: string };

type Entry = {
  state: 'opening' | 'open' | 'broken';
  opening?: Promise<ConversationHarness>;
  harness?: ConversationHarness;
  leases: number;
  lastUsedAt: number;
  error?: unknown;
};

export type PoolDeps = {
  dataDir: string;
  models: Models;
  modelOf(conversationId: string): ModelId | undefined;
  onRunState(conversationId: string, state: RunState): void;
  onInputPlacement?: (conversationId: string, requestId: string, placement: InputPlacement) => void;
  onRunEvent?(conversationId: string, event: RunEvent): void;
  idleCloseMs: number;
  retryBaseDelayMs?: number;
  /** `compaction.roomCap`, lowered by `ALEXAGENT_COMPACTION_ROOM_CAP`. */
  compactionRoomCap?: number;
  compactionExtraReserve?: ExtraReserve;
  memory?: MemoryPort;
  tools?: ToolBridgeDeps;
  /** The agent's instructions for a conversation, from its current state. */
  instructionsOf?: (conversationId: string) => string;
  sharesFor?: (conversationId: string, requestId: string) => MessageShare[];
  onReport?: NonNullable<OpenOptions['onReport']>;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  now?: () => number;
};

export function conversationFile(dataDir: string, conversationId: string): string {
  return join(dataDir, 'conversations', `${conversationId}.sqlite`);
}

export class HarnessPool {
  private readonly entries = new Map<string, Entry>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private draining = false;
  private readonly now: () => number;

  private readonly deps: PoolDeps;

  constructor(deps: PoolDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** Open (or reuse) a conversation's engine. Concurrent callers share one open (HP5). */
  async get(conversationId: string): Promise<ConversationHarness> {
    if (this.draining) throw new Error('Annex is shutting down');
    const existing = this.entries.get(conversationId);
    if (existing) {
      existing.lastUsedAt = this.now();
      if (existing.state === 'open' && existing.harness) return existing.harness;
      if (existing.state === 'opening' && existing.opening) return existing.opening;
      throw new ConversationBroken(conversationId, existing.error);
    }
    const model = this.deps.modelOf(conversationId);
    if (!model) throw new Error(`Unknown conversation ${conversationId}`);
    const entry: Entry = { state: 'opening', leases: 0, lastUsedAt: this.now() };
    entry.opening = (async () => {
      try {
        const { onInputPlacement, sharesFor } = this.deps;
        const harness = await openConversationHarness({
          conversationId,
          storagePath: conversationFile(this.deps.dataDir, conversationId),
          models: this.deps.models,
          model,
          ...(this.deps.onReport ? { onReport: this.deps.onReport } : {}),
          ...(onInputPlacement
            ? {
                onInputPlacement: (request, placement) =>
                  onInputPlacement(conversationId, request, placement),
              }
            : {}),
          ...(this.deps.memory ? { memory: this.deps.memory } : {}),
          ...(sharesFor
            ? { sharesFor: (requestId: string) => sharesFor(conversationId, requestId) }
            : {}),
          ...(this.deps.tools ? { tools: this.deps.tools } : {}),
          ...(this.deps.instructionsOf
            ? { instructions: this.deps.instructionsOf(conversationId) }
            : {}),
          ...(this.deps.retryBaseDelayMs === undefined
            ? {}
            : { retryBaseDelayMs: this.deps.retryBaseDelayMs }),
          ...(this.deps.compactionRoomCap === undefined
            ? {}
            : { compactionRoomCap: this.deps.compactionRoomCap }),
          ...(this.deps.compactionExtraReserve
            ? { compactionExtraReserve: this.deps.compactionExtraReserve }
            : {}),
        });
        entry.state = 'open';
        entry.harness = harness;
        harness.onRunState((s) => this.deps.onRunState(conversationId, s));
        harness.onCompaction((e) => {
          if (e.type === 'compacted') {
            this.deps.log?.('older messages summarized', { conversationId, reason: e.reason });
            this.deps.onRunEvent?.(conversationId, e);
            return;
          }
          // the kind and status code only, never the provider's error text.
          const { type: _, ...failure } = e;
          this.deps.log?.('summarizing older messages failed', { conversationId, ...failure });
        });
        harness.resume(); // continues anything a crash cut off (HP2)
        this.deps.log?.('conversation opened', { conversationId });
        return harness;
      } catch (error) {
        entry.state = 'broken';
        entry.error = error;
        this.deps.log?.('conversation broken', { conversationId, error: String(error) });
        throw new ConversationBroken(conversationId, error);
      } finally {
        delete entry.opening;
      }
    })();
    this.entries.set(conversationId, entry);
    return entry.opening;
  }

  /** Keep a conversation open while someone is looking at it (HP3). */
  async lease(conversationId: string): Promise<{ harness: ConversationHarness; release(): void }> {
    const harness = await this.get(conversationId);
    const entry = this.entries.get(conversationId);
    if (entry) entry.leases++;
    let released = false;
    return {
      harness,
      release: () => {
        if (released) return;
        released = true;
        if (entry) {
          entry.leases--;
          entry.lastUsedAt = this.now();
        }
      },
    };
  }

  /**
   * Rebuilds an open conversation's instructions (a folder was granted, the day changed…). A closed
   * one gets them when it opens. Returns whether the text changed.
   */
  async refreshInstructions(conversationId: string): Promise<boolean> {
    const entry = this.entries.get(conversationId);
    if (!this.deps.instructionsOf || entry?.state !== 'open' || !entry.harness) return false;
    return entry.harness.setInstructions(this.deps.instructionsOf(conversationId));
  }

  isBroken(conversationId: string): boolean {
    return this.entries.get(conversationId)?.state === 'broken';
  }

  runState(conversationId: string): RunState | undefined {
    return this.entries.get(conversationId)?.harness?.runState();
  }

  openCount(): number {
    return [...this.entries.values()].filter((e) => e.state === 'open').length;
  }

  /** Stop and close a conversation for deletion. */
  async forget(conversationId: string): Promise<void> {
    const entry = this.entries.get(conversationId);
    if (!entry) return;
    const harness =
      entry.state === 'opening' ? await entry.opening?.catch(() => undefined) : entry.harness;
    this.entries.delete(conversationId);
    if (harness) {
      await harness.abort().catch(() => undefined);
      await harness.close().catch(() => undefined);
    }
  }

  /** Close conversations nobody is using or watching and that aren't working (HP4). */
  async closeQuiet(): Promise<number> {
    const cutoff = this.now() - this.deps.idleCloseMs;
    let closed = 0;
    for (const [id, entry] of this.entries) {
      if (entry.state === 'broken') continue;
      if (entry.state !== 'open' || !entry.harness || entry.leases > 0) continue;
      const s = entry.harness.runState();
      if (s.running || s.queued > 0 || entry.lastUsedAt > cutoff) continue;
      this.entries.delete(id);
      await entry.harness.close().catch(() => undefined);
      this.deps.log?.('conversation closed (quiet)', { conversationId: id });
      closed++;
    }
    return closed;
  }

  startIdleTimer(everyMs = 30_000): void {
    this.timer = setInterval(() => void this.closeQuiet(), everyMs);
    this.timer.unref();
  }

  /** Close everything on quit (HP7). Unfinished answers continue at next start. */
  async drain(): Promise<void> {
    this.draining = true;
    if (this.timer) clearInterval(this.timer);
    const harnesses = await Promise.all(
      [...this.entries.values()].map(async (e) =>
        e.state === 'opening' ? e.opening?.catch(() => undefined) : e.harness,
      ),
    );
    this.entries.clear();
    await Promise.all(harnesses.flatMap((h) => (h ? [h.close().catch(() => undefined)] : [])));
  }
}
