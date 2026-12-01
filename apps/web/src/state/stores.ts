/**
 * Live stores: the conversation list and one open conversation, each fed by server-sent events.
 * React reads them through useSyncExternalStore (hooks.ts).
 */
import {
  ConversationEvent,
  DEFAULT_MEMORY_LIMITS,
  ListEvent,
  PROTOCOL_VERSION,
  type AppSettings,
  type ConversationSummary,
  type MemoryCard,
  type MemoryCount,
  type MemoryLine,
  type SendMessageRequest,
} from '@alexagent/protocol';
import { api, ApiFailure } from '../api.ts';
import {
  initialState,
  reduce,
  type Action,
  type ConversationState,
  type PendingSend,
} from './conversation-state.ts';

type Listener = () => void;

function isOutdatedSnapshot(event: unknown, unversionedIsOutdated = false): boolean {
  if (!event || typeof event !== 'object' || !('type' in event) || event.type !== 'snapshot')
    return false;
  if (!('protocolVersion' in event)) return unversionedIsOutdated;
  return typeof event.protocolVersion === 'number' && event.protocolVersion !== PROTOCOL_VERSION;
}

class Emitter<S> {
  protected state: S;
  private readonly listeners = new Set<Listener>();
  constructor(initial: S) {
    this.state = initial;
  }
  get = (): S => this.state;
  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  protected set(next: S): void {
    if (next === this.state) return;
    this.state = next;
    for (const l of this.listeners) l();
  }
}

// ---------- settings ----------

type MemorySetting =
  'aboutYou' | 'howToWork' | 'memory' | 'memoryLimits' | 'memoryLimitsSetByEnvironment';
/** Older v11 servers omit the fields added by custom instructions. */
export type SettingsResponse = Omit<AppSettings, MemorySetting> &
  Partial<Pick<AppSettings, MemorySetting>>;

function hasMemorySettings(settings: SettingsResponse): settings is AppSettings {
  return (
    settings.aboutYou !== undefined &&
    settings.howToWork !== undefined &&
    settings.memory !== undefined &&
    settings.memoryLimits !== undefined &&
    settings.memoryLimitsSetByEnvironment !== undefined
  );
}

function completeSettings(settings: SettingsResponse): AppSettings {
  if (hasMemorySettings(settings)) return settings;
  return {
    ...settings,
    aboutYou: settings.aboutYou ?? null,
    howToWork: settings.howToWork ?? null,
    memory: settings.memory ?? { enabled: true, askFirst: true },
    memoryLimits: settings.memoryLimits ?? { ...DEFAULT_MEMORY_LIMITS },
    memoryLimitsSetByEnvironment: settings.memoryLimitsSetByEnvironment ?? [],
  };
}

export class SettingsStore extends Emitter<AppSettings | undefined> {
  private readRequest = 0;
  private appliedRead = 0;
  private latestMemoryRead: { request: number; memory: AppSettings['memory'] } | undefined;
  private writeGeneration = 0;
  private pendingWrites = 0;
  private readonly read: () => Promise<SettingsResponse>;
  constructor(read: () => Promise<SettingsResponse> = api.settings) {
    super(undefined);
    this.read = read;
  }
  /** Register a save as soon as it is queued. Its finish callback runs once. */
  beginWrite(): (saved?: SettingsResponse) => void {
    this.pendingWrites++;
    this.writeGeneration++;
    return (saved) => {
      this.pendingWrites--;
      if (saved) {
        this.latestMemoryRead = undefined;
        this.set(completeSettings(saved));
      }
    };
  }

  private beginRead() {
    const request = ++this.readRequest;
    const generation = this.writeGeneration;
    const overlapsWrite = this.pendingWrites > 0;
    return { request, current: () => !overlapsWrite && generation === this.writeGeneration };
  }

  /** Only a completed Memory GET may contribute its two settings. */
  beginMemoryRead(): (memory: AppSettings['memory']) => void {
    const { request, current } = this.beginRead();
    return ({ enabled, askFirst }) => {
      if (!current() || request <= (this.latestMemoryRead?.request ?? 0)) return;
      const memory = { enabled, askFirst };
      this.latestMemoryRead = { request, memory };
      if (
        this.state &&
        (this.state.memory.enabled !== enabled || this.state.memory.askFirst !== askFirst)
      ) {
        this.set({ ...this.state, memory });
      }
    };
  }

  async refresh(): Promise<void> {
    const { request, current } = this.beginRead();
    try {
      const settings = await this.read();
      if (current() && request > this.appliedRead) {
        this.appliedRead = request;
        const next = completeSettings(settings);
        const lastMemory = this.latestMemoryRead;
        // A full read can fill in other settings after a newer Memory GET has completed.
        if (lastMemory && (request < lastMemory.request || !settings.memory)) {
          this.set({ ...next, memory: lastMemory.memory });
        } else {
          this.latestMemoryRead = { request, memory: next.memory };
          this.set(next);
        }
      }
    } catch {
      /* Keep the last settings while reconnecting. */
    }
  }
}

export type ListState = {
  ready: boolean;
  online: boolean;
  outdated: boolean;
  conversations: ConversationSummary[];
  memory?: MemoryCount;
};

function sortList(list: ConversationSummary[]): ConversationSummary[] {
  return [...list].sort(
    (a, b) =>
      b.lastActiveAt.localeCompare(a.lastActiveAt) || b.createdAt.localeCompare(a.createdAt),
  );
}

export class ListStore extends Emitter<ListState> {
  private source: EventSource | undefined;
  private readonly refreshSettings: () => void;
  private readonly makeSource: (url: string) => EventSource;

  constructor(
    refreshSettings = () => void settingsStore.refresh(),
    makeSource = (url: string) => new EventSource(url),
  ) {
    super({ ready: false, online: false, outdated: false, conversations: [] });
    this.refreshSettings = refreshSettings;
    this.makeSource = makeSource;
  }

  start(): void {
    if (this.source) return;
    const source = this.makeSource('/api/events');
    this.source = source;
    source.onopen = () => {
      this.set({ ...this.state, online: true });
      this.refreshSettings();
    };
    source.onerror = () => this.set({ ...this.state, online: false });
    source.onmessage = (m: MessageEvent<string>) => {
      if (this.source !== source) return;
      const payload: unknown = JSON.parse(m.data);
      // List snapshots before v11 had no version field.
      if (isOutdatedSnapshot(payload, true)) {
        this.set({ ...this.state, outdated: true });
        return;
      }
      const parsed = ListEvent.safeParse(payload);
      if (!parsed.success) return; // unknown event: ignore
      const e = parsed.data;
      const list = this.state.conversations;
      if (e.type === 'snapshot')
        this.set({
          ready: true,
          online: true,
          outdated: false,
          conversations: sortList(e.conversations),
          memory: e.memory,
        });
      else if (this.state.outdated) return;
      else if (e.type === 'memory') {
        if (e.revision > (this.state.memory?.revision ?? -1))
          this.set({ ...this.state, memory: { revision: e.revision, count: e.count } });
      } else if (e.type === 'upsert')
        this.set({
          ...this.state,
          conversations: sortList([
            ...list.filter((c) => c.id !== e.conversation.id),
            e.conversation,
          ]),
        });
      else this.set({ ...this.state, conversations: list.filter((c) => c.id !== e.id) });
    };
  }

  /** Stop reconnecting after this copy has removed its data and shut down. */
  stop(): void {
    this.source?.close();
    this.source = undefined;
  }

  /** Show a change at once; the server's event confirms it. */
  upsertLocal(c: ConversationSummary): void {
    this.set({
      ...this.state,
      conversations: sortList([...this.state.conversations.filter((x) => x.id !== c.id), c]),
    });
  }

  removeLocal(id: string): void {
    this.set({ ...this.state, conversations: this.state.conversations.filter((c) => c.id !== id) });
  }
}

// ---------- one conversation ----------

const pendingKey = (id: string) => `alexagent.pending.${id}`;

function loadPending(id: string): PendingSend[] {
  try {
    return JSON.parse(sessionStorage.getItem(pendingKey(id)) ?? '[]') as PendingSend[];
  } catch {
    return [];
  }
}

function savePending(id: string, pending: PendingSend[]): void {
  try {
    if (pending.length) sessionStorage.setItem(pendingKey(id), JSON.stringify(pending));
    else sessionStorage.removeItem(pendingKey(id));
  } catch {
    // storage unavailable: sends still work, they just don't survive a reload
  }
}

export class ConversationStore extends Emitter<ConversationState> {
  readonly id: string;
  private source: EventSource | undefined;
  private refs = 0;
  private viewEpoch = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private memoryRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private memoryRecovery: AbortController | undefined;
  private backoffMs = 500;
  private readonly posting = new Set<string>();

  constructor(id: string) {
    super({ ...initialState, pending: loadPending(id) });
    this.id = id;
  }

  private dispatch(action: Action): void {
    const next = reduce(this.state, action);
    if (next.pending !== this.state.pending) savePending(this.id, next.pending);
    this.set(next);
  }

  retain(): () => void {
    if (this.refs++ === 0) {
      this.connect();
      // Messages that were still sending when the page reloaded go again, same requestId (UI3).
      for (const p of this.state.pending) if (p.state === 'sending') void this.post(p);
    }
    return () => {
      if (--this.refs !== 0) return;
      this.viewEpoch++;
      this.disconnect();
      if (this.state.connection === 'live')
        this.dispatch({ type: 'connection', connection: 'reconnecting' });
    };
  }

  private connect(): void {
    const source = new EventSource(`/api/conversations/${this.id}/events`);
    let incompleteSnapshot = false;
    this.source = source;
    source.onopen = () => {
      this.backoffMs = 500;
    };
    source.onmessage = (m: MessageEvent<string>) => {
      if (this.source !== source) return;
      const payload: unknown = JSON.parse(m.data);
      const parsed = ConversationEvent.safeParse(payload);
      if (!parsed.success) {
        if (isOutdatedSnapshot(payload)) {
          this.stopMemoryRecovery();
          this.dispatch({ type: 'connection', connection: 'outdated' });
        }
        return;
      }
      if (this.state.connection === 'outdated' && parsed.data.type !== 'snapshot') return;
      const event = parsed.data;
      if (event.type === 'snapshot') {
        this.stopMemoryRecovery();
        if (incompleteSnapshot && event.protocolVersion === PROTOCOL_VERSION) {
          // The same stream repaired its memory subscription. Its chat deltas already arrived.
          this.dispatch({
            type: 'memory-catch-up',
            ...(event.memoryUnavailable
              ? {}
              : {
                  memory: { cards: event.memoryCards, lines: event.memoryLines },
                }),
          });
        } else this.dispatch({ type: 'event', event });
        incompleteSnapshot = this.state.connection === 'live' && event.memoryUnavailable === true;
        if (incompleteSnapshot) this.recoverMemory();
        return;
      }
      this.dispatch({ type: 'event', event });
      if (event.type === 'deleted') this.disconnect();
    };
    source.onerror = () => {
      // Reconnect ourselves with backoff (0.5 s → 10 s); every connect starts with a fresh snapshot.
      source.close();
      if (this.source !== source) return;
      source.onmessage = null;
      this.stopMemoryRecovery();
      this.dispatch({ type: 'connection', connection: 'reconnecting' });
      this.reconnectTimer = setTimeout(() => {
        if (this.source === source) this.connect();
      }, this.backoffMs);
      this.backoffMs = Math.min(this.backoffMs * 2, 10_000);
    };
  }

  private disconnect(): void {
    clearTimeout(this.reconnectTimer);
    this.stopMemoryRecovery();
    this.source?.close();
    this.source = undefined;
  }

  private recoverMemory(): void {
    const request = new AbortController();
    this.memoryRecovery = request;
    const read = async (delay: number) => {
      const { memoryCards, memoryLines } = this.state;
      try {
        const memory = await api.conversationMemory(this.id, request.signal);
        if (request.signal.aborted) return;
        // A memory delta received during the read may be newer than its response.
        if (memoryCards === this.state.memoryCards && memoryLines === this.state.memoryLines) {
          this.memoryRecovery = undefined;
          this.dispatch({ type: 'memory-catch-up', memory });
          return;
        }
      } catch (error) {
        if (
          request.signal.aborted ||
          (error instanceof ApiFailure && [401, 404].includes(error.status))
        )
          return;
      }
      this.memoryRetryTimer = setTimeout(() => void read(Math.min(delay * 2, 10_000)), delay);
    };
    void read(500);
  }

  private stopMemoryRecovery(): void {
    clearTimeout(this.memoryRetryTimer);
    this.memoryRecovery?.abort();
    this.memoryRecovery = undefined;
  }

  isCurrentMemoryCard(card: MemoryCard): boolean {
    return this.state.memoryCards.includes(card);
  }

  receiveMemoryCard(card: MemoryCard, previous?: MemoryCard): void {
    if (card.conversationId !== this.id || this.state.connection !== 'live') return;
    if (previous) this.dispatch({ type: 'memory-card-read', card, previous });
    else this.dispatch({ type: 'event', event: { type: 'memory.card', card } });
  }

  refreshSnapshot(line: MemoryLine): void {
    if (!this.source || this.state.connection !== 'live') return;
    if (!this.state.memoryLines.includes(line)) return;
    this.dispatch({ type: 'connection', connection: 'reconnecting' });
    this.disconnect();
    this.connect();
  }

  send(
    content: string,
    mode?: SendMessageRequest['mode'],
    shares?: SendMessageRequest['shares'],
  ): Promise<void> {
    const pending: PendingSend = {
      requestId: crypto.randomUUID(),
      content,
      state: 'sending',
      createdAt: Date.now(),
      ...(shares?.length ? { shares } : {}),
      ...(this.state.live.running && mode !== 'steer' ? { waitingForAnswer: true } : {}),
    };
    this.dispatch({ type: 'send', pending });
    return this.post(pending, mode, shares?.length ? this.viewEpoch : undefined);
  }

  retry(requestId: string): void {
    const p = this.state.pending.find((x) => x.requestId === requestId);
    if (!p) return;
    this.dispatch({ type: 'send-retry', requestId });
    void this.post(p);
  }

  discard(requestId: string): void {
    this.dispatch({ type: 'discard', requestId });
  }

  private async post(
    { requestId, content, shares }: PendingSend,
    mode?: SendMessageRequest['mode'],
    composerEpoch?: number,
  ): Promise<void> {
    if (this.posting.has(requestId)) return;
    this.posting.add(requestId);
    try {
      for (let attempt = 0, wait = 500; ; attempt++, wait = Math.min(wait * 2, 10_000)) {
        // The conversation stream may confirm a send whose HTTP response was lost.
        if (!this.state.pending.some((p) => p.requestId === requestId)) return;
        try {
          await api.send(this.id, { requestId, content, mode, shares });
          if (shares) this.dispatch({ type: 'send-accepted', requestId });
          return;
        } catch (error) {
          if (!this.state.pending.some((p) => p.requestId === requestId)) return;
          const retryable = !(error instanceof ApiFailure) || error.status >= 500;
          // Keep the pending send available for Retry if its composer has closed.
          if (!retryable && composerEpoch === this.viewEpoch) {
            this.discard(requestId);
            throw error;
          }
          if (!retryable || attempt >= 5) {
            const message = error instanceof Error ? error.message : 'Not sent';
            this.dispatch({ type: 'send-failed', requestId, error: message });
            return;
          }
          await new Promise((r) => setTimeout(r, wait));
        }
      }
    } finally {
      this.posting.delete(requestId);
    }
  }

  abort(): Promise<void> {
    return api.abort(this.id);
  }
}

// ---------- registry ----------

export const settingsStore = new SettingsStore();
export const listStore = new ListStore();
const conversationStores = new Map<string, ConversationStore>();

export function conversationStore(id: string): ConversationStore {
  let store = conversationStores.get(id);
  if (!store) conversationStores.set(id, (store = new ConversationStore(id)));
  return store;
}
