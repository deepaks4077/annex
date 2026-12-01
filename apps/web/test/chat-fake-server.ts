/**
 * A stand-in Annex server for the chat click-through tests (studio-chat.test.tsx). It answers the
 * page's requests and lets a test push the server's live events, so the page runs with no real app,
 * no model, no network and no keys. Every request the page makes is recorded for the test to check.
 */
import {
  DEFAULT_MEMORY_LIMITS,
  IDLE_LIVE,
  PROTOCOL_VERSION,
  SCRIPTED_MODEL,
  type AppSettings,
  type Approval,
  type ConversationEvent,
  type ConversationSummary,
  type KeyStatus,
  type ListEvent,
  type LiveState,
  type Message,
  type MemoryCard,
  type MemoryLine,
  type ModelInfo,
  type ProvidersResponse,
  type QueuedMessage,
  type SandboxView,
  type SetupNeed,
  type SetupState,
  type SharedListing,
  type Step,
  type WebSearchStatus,
} from '@alexagent/protocol';
import type { MemoryPageData } from '../src/candidates/studio/memory-client.ts';

/** The browser's EventSource, replaced: the test decides what the server streams. */
export class FakeEventSource {
  static open: FakeEventSource[] = [];
  private connected = true;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.open.push(this);
  }
  close(): void {
    this.connected = false;
    FakeEventSource.open = FakeEventSource.open.filter((source) => source !== this);
  }
  disconnect(): void {
    this.connected = false;
    this.onerror?.(new Event('error'));
  }
  reconnect(): void {
    this.connected = true;
    this.onopen?.(new Event('open'));
  }
  push(data: unknown): void {
    if (!this.connected) return;
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent<string>);
  }
}

export type RecordedRequest = {
  method: string;
  path: string;
  body: unknown;
  memoryRevision?: string;
};
export type Reply = { status: number; body?: unknown };

const NOW = '2026-11-29T10:00:00.000Z';

const key = (set: boolean): KeyStatus => ({
  set,
  last4: set ? 'FAKE' : null,
  testedAt: set ? NOW : null,
  setByEnvironment: false,
  problem: null,
});

export function conversation(id: string, patch: Partial<ConversationSummary> = {}) {
  return {
    id,
    title: `Conversation ${id}`,
    model: SCRIPTED_MODEL,
    status: 'idle',
    createdAt: NOW,
    lastActiveAt: NOW,
    preview: null,
    spentUsd: 0,
    ...patch,
  } satisfies ConversationSummary;
}

let order = 0;
export function message(role: Message['role'], text: string, patch: Partial<Message> = {}) {
  order += 1;
  return {
    id: `m${order}`,
    role,
    text,
    createdAt: order,
    status: 'done',
    ...patch,
  } satisfies Message;
}

export function step(toolCallId: string, command: string, patch: Partial<Step> = {}): Step {
  return {
    toolCallId,
    tool: 'bash',
    command,
    status: 'ok',
    output: '',
    exitCode: 0,
    truncated: false,
    ...patch,
  };
}

/** A finished step, as the server saves it in the conversation. */
export const stepMessage = (s: Step) => message('step', '', { step: s });

export function approval(id: string, conversationId: string, command: string): Approval {
  return {
    id,
    conversationId,
    tool: 'bash',
    command,
    folder: '/work',
    status: 'pending',
    createdAt: NOW,
  };
}

export const running = (patch: Partial<LiveState> = {}): LiveState => ({
  ...IDLE_LIVE,
  running: true,
  ...patch,
});

export class FakeServer {
  readonly requests: RecordedRequest[] = [];
  models: ModelInfo[] = [];
  memory: MemoryPageData = {
    enabled: true,
    askFirst: true,
    revision: 0,
    items: [],
    topics: [],
    used: { tokens: 0, limitTokens: DEFAULT_MEMORY_LIMITS.maxTokens },
    limits: { ...DEFAULT_MEMORY_LIMITS },
  };
  memoryWrite?: (request: RecordedRequest) => Reply | Promise<Reply>;
  memoryRead?: () => Reply | Promise<Reply>;
  memoryCardRead?: () => Reply | Promise<Reply>;
  conversationMemoryRead?: () => Reply | Promise<Reply>;
  files?: (url: URL, signal?: AbortSignal | null) => Reply | Promise<Reply>;
  shared: SharedListing = { entries: [], clearsAt: null };
  /** What setup still needs: `provider` is the "no AI service set up" state. */
  needs: SetupNeed[] = [];
  /** The reply to the next message sends, in order; afterwards every send succeeds. */
  readonly sendReplies: (Reply | Promise<Reply>)[] = [];
  readonly settings: AppSettings = {
    agentName: 'Alex',
    yourName: null,
    aboutYou: null,
    howToWork: null,
    memory: { enabled: true, askFirst: true },
    memoryLimits: { ...DEFAULT_MEMORY_LIMITS },
    memoryLimitsSetByEnvironment: [],
    defaultModel: SCRIPTED_MODEL,
    models: [SCRIPTED_MODEL],
    webSearch: false,
    webSearchReady: false,
    budget: { conversationCapUsd: 2, dailyCapUsd: 5, todayUsd: 0 },
    setByEnvironment: [],
    version: '0.0.0-test',
  };

  /** The requests the page sent to `path` with `method`, oldest first. */
  sent(method: string, path: string): RecordedRequest[] {
    return this.requests.filter((r) => r.method === method && r.path === path);
  }

  /** Stream an event to the page, as the server's /api/conversations/:id/events would. */
  emit(conversationId: string, event: ConversationEvent): void {
    const url = `/api/conversations/${conversationId}/events`;
    for (const source of FakeEventSource.open.filter((s) => s.url === url)) source.push(event);
  }

  emitList(event: ListEvent): void {
    for (const source of FakeEventSource.open.filter((s) => s.url === '/api/events'))
      source.push(event);
  }

  /** The first event of every connection: the whole conversation as it is now. */
  snapshot(
    c: ConversationSummary,
    state: {
      items?: Message[];
      live?: LiveState;
      queued?: QueuedMessage[];
      approvals?: Approval[];
      sandbox?: SandboxView;
      memoryCards?: MemoryCard[];
      memoryLines?: MemoryLine[];
      memoryUnavailable?: true;
      hasEarlier?: boolean;
    } = {},
  ): void {
    this.emit(c.id, {
      type: 'snapshot',
      protocolVersion: PROTOCOL_VERSION,
      conversation: c,
      items: state.items ?? [],
      hasEarlier: state.hasEarlier ?? false,
      live: state.live ?? IDLE_LIVE,
      queued: state.queued ?? [],
      pendingApprovals: state.approvals ?? [],
      sandbox: state.sandbox ?? null,
      memoryCards: state.memoryCards ?? [],
      memoryLines: state.memoryLines ?? [],
      memoryUnavailable: state.memoryUnavailable,
    });
  }

  private setup(): SetupState {
    return {
      completedSteps: [],
      skippedSteps: [],
      nextStep: null,
      needs: this.needs,
      platform: {
        appleSilicon: true,
        macos: '26.1',
        virtualization: true,
        freeDiskGb: 100,
        enoughDisk: true,
        keychain: true,
        ok: true,
      },
      sandbox: {
        state: 'fake',
        failures: 0,
        diskGb: 2,
        totals: { count: 0, running: 0, paused: 0, diskUsedGb: null },
      },
    };
  }

  private route(method: string, path: string): Reply | Promise<Reply> {
    const connected = !this.needs.includes('provider');
    if (method === 'GET' && path === '/api/settings') return { status: 200, body: this.settings };
    if (method === 'GET' && path === '/api/setup') return { status: 200, body: this.setup() };
    if (method === 'GET' && path === '/api/models') return { status: 200, body: this.models };
    if (method === 'GET' && path === '/api/providers/openrouter/models')
      return { status: 200, body: { models: this.models } };
    if (method === 'GET' && path === '/api/memory')
      return this.memoryRead?.() ?? { status: 200, body: this.memory };
    if (method === 'GET' && path.endsWith('/memory-cards'))
      return this.memoryCardRead?.() ?? { status: 200, body: [] };
    if (method === 'GET' && path.endsWith('/memory-cards?includeLines=1'))
      return this.conversationMemoryRead?.() ?? { status: 200, body: { cards: [], lines: [] } };
    if (method === 'GET' && path === '/api/providers')
      return {
        status: 200,
        body: {
          providers: [
            {
              id: 'openrouter',
              name: 'OpenRouter',
              privacy: 'zdr-locked',
              connected,
              key: key(connected),
              defaultModel: SCRIPTED_MODEL,
              keyPageUrl: 'https://openrouter.ai/keys',
            },
          ],
        } satisfies ProvidersResponse,
      };
    if (method === 'GET' && path === '/api/web-search')
      return {
        status: 200,
        body: {
          name: 'TinyFish',
          enabled: false,
          ready: false,
          key: key(false),
          keyPageUrl: 'https://tinyfish.ai',
        } satisfies WebSearchStatus,
      };
    if (method === 'POST' && /^\/api\/conversations\/[\w-]+\/messages$/.test(path))
      return this.sendReplies.shift() ?? { status: 200, body: { submissionId: 'submission' } };
    if (method === 'POST' && /^\/api\/conversations\/[\w-]+\/abort$/.test(path))
      return { status: 204 };
    if (method === 'GET' && /^\/api\/conversations\/[\w-]+\/shared$/.test(path))
      return { status: 200, body: this.shared };
    if (method === 'POST' && /^\/api\/approvals\/[\w-]+$/.test(path))
      // The decision is recorded; the card leaves only on the server's `approval` event.
      return { status: 200, body: {} };
    return { status: 404, body: { error: { code: 'not_found', message: 'Not found' } } };
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const path =
      input instanceof Request ? input.url : input instanceof URL ? input.pathname : input;
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const memoryRevision = new Headers(init?.headers).get('X-Memory-Revision');
    const request = { method, path, body, ...(memoryRevision === null ? {} : { memoryRevision }) };
    this.requests.push(request);
    const reply =
      this.files && method === 'GET' && path.startsWith('/api/files/')
        ? await this.files(new URL(path, 'http://localhost'), init?.signal)
        : this.memoryWrite &&
            method !== 'GET' &&
            (path.startsWith('/api/memory') ||
              path.includes('/memory-cards/') ||
              path === '/api/settings')
          ? await this.memoryWrite(request)
          : await this.route(method, path);
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}
