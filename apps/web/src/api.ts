import {
  MemoryCard,
  MemoryLine,
  type ApiError,
  type AppSettings,
  type Approval,
  type ConversationSummary,
  type CreateConversationRequest,
  type ModelId,
  type SendMessageRequest,
  type SendMessageResponse,
  type SharedListing,
} from '@alexagent/protocol';

export class ApiFailure extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: ApiError['error'] | undefined;
  readonly payload: unknown;
  constructor(
    status: number,
    code: string,
    message: string,
    details?: ApiError['error'],
    payload?: unknown,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.payload = payload;
  }
}

/**
 * R15: an expired or missing session gets 401. The app explains how to open a fresh link.
 */
let unauthorized = false;
const unauthorizedListeners = new Set<() => void>();
export const authState = {
  get: () => unauthorized,
  subscribe: (fn: () => void) => {
    unauthorizedListeners.add(fn);
    return () => void unauthorizedListeners.delete(fn);
  },
};
export function noteUnauthorized() {
  if (unauthorized) return;
  unauthorized = true;
  for (const fn of unauthorizedListeners) fn();
}

export async function call<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: Pick<RequestInit, 'signal' | 'headers'>,
): Promise<T> {
  const headers = new Headers(options?.headers);
  if (body !== undefined) headers.set('content-type', 'application/json');
  const res = await fetch(path, {
    ...options,
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (res.status === 401) noteUnauthorized();
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as Partial<ApiError> | null;
    throw new ApiFailure(
      res.status,
      err?.error?.code ?? 'internal',
      err?.error?.message ?? res.statusText,
      err?.error,
      err,
    );
  }
  return (res.status === 204 || res.status === 202 ? undefined : await res.json()) as T;
}

export const api = {
  /** What this launch offers: models, web search, spending limits. */
  settings: () => call<AppSettings>('GET', '/api/settings'),
  async conversationMemory(id: string, signal: AbortSignal) {
    const path = `/api/conversations/${encodeURIComponent(id)}/memory-cards?includeLines=1`;
    const state = await call<unknown>('GET', path, undefined, { signal });
    if (!state || typeof state !== 'object' || !('cards' in state) || !('lines' in state))
      throw new Error('Invalid conversation memory response');
    return {
      cards: MemoryCard.array().parse(state.cards),
      lines: MemoryLine.array().parse(state.lines),
    };
  },
  create: (body: CreateConversationRequest = {}) =>
    call<ConversationSummary>('POST', '/api/conversations', body),
  rename: (id: string, title: string) =>
    call<ConversationSummary>('PATCH', `/api/conversations/${id}`, { title }),
  setModel: (id: string, model: ModelId) =>
    call<ConversationSummary>('PATCH', `/api/conversations/${id}`, { model }),
  remove: (id: string) => call<undefined>('DELETE', `/api/conversations/${id}`),
  abort: (id: string) => call<undefined>('POST', `/api/conversations/${id}/abort`),
  /** Reset computer. 409 while a step runs. */
  resetSandbox: (id: string) => call<undefined>('POST', `/api/conversations/${id}/sandbox/reset`),
  decide: (approvalId: string, decision: 'approve' | 'decline', note?: string) =>
    call<Approval>('POST', `/api/approvals/${approvalId}`, {
      decision,
      ...(note ? { note } : {}),
    }),
  send: (id: string, body: SendMessageRequest) =>
    call<SendMessageResponse>('POST', `/api/conversations/${id}/messages`, body),
  shared: (id: string, signal: AbortSignal) =>
    call<SharedListing>('GET', `/api/conversations/${id}/shared`, undefined, { signal }),
  sharedDownload: (id: string, name: string) =>
    `/api/conversations/${id}/shared/download?${new URLSearchParams({ name })}`,
};
