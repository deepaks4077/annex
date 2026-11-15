import type {
  ApiError,
  AppSettings,
  ApplyResult,
  Approval,
  ChangeSet,
  Checkpoint,
  ConversationSummary,
  CreateConversationRequest,
  FinishResponse,
  GrantFolderResponse,
  ModelId,
  SendMessageResponse,
} from '@alexagent/protocol';

export class ApiFailure extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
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

export async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (res.status === 401) noteUnauthorized();
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as ApiError | null;
    throw new ApiFailure(
      res.status,
      err?.error.code ?? 'internal',
      err?.error.message ?? res.statusText,
    );
  }
  return (res.status === 204 || res.status === 202 ? undefined : await res.json()) as T;
}

export const api = {
  /** What this launch offers: models, web search, spending limits. */
  settings: () => call<AppSettings>('GET', '/api/settings'),
  create: (body: CreateConversationRequest = {}) =>
    call<ConversationSummary>('POST', '/api/conversations', body),
  rename: (id: string, title: string) =>
    call<ConversationSummary>('PATCH', `/api/conversations/${id}`, { title }),
  setModel: (id: string, model: ModelId) =>
    call<ConversationSummary>('PATCH', `/api/conversations/${id}`, { model }),
  remove: (id: string) => call<undefined>('DELETE', `/api/conversations/${id}`),
  abort: (id: string) => call<undefined>('POST', `/api/conversations/${id}/abort`),
  /** 202: a pause asked during a command happens when the command ends. */
  pauseSandbox: (id: string) => call<undefined>('POST', `/api/conversations/${id}/sandbox/pause`),
  /** Reset computer. 409 while a step runs. */
  resetSandbox: (id: string) => call<undefined>('POST', `/api/conversations/${id}/sandbox/reset`),
  decide: (approvalId: string, decision: 'approve' | 'decline', note?: string) =>
    call<Approval>('POST', `/api/approvals/${approvalId}`, {
      decision,
      ...(note ? { note } : {}),
    }),
  send: (id: string, requestId: string, content: string, mode?: 'queue' | 'steer') =>
    call<SendMessageResponse>('POST', `/api/conversations/${id}/messages`, {
      requestId,
      content,
      ...(mode ? { mode } : {}),
    }),
  /** The one folder this conversation works on (a copy; your folder changes only on Apply). */
  grantFolder: (id: string, path: string) =>
    call<GrantFolderResponse>('POST', `/api/conversations/${id}/folder`, { path }),
  finish: (id: string) => call<FinishResponse>('POST', `/api/conversations/${id}/finish`),
  changes: (id: string) => call<ChangeSet>('GET', `/api/conversations/${id}/changes`),
  apply: (id: string, version: string) =>
    call<ApplyResult>('POST', `/api/conversations/${id}/changes/apply`, { version }),
  checkpoints: (id: string) => call<Checkpoint[]>('GET', `/api/conversations/${id}/checkpoints`),
  restore: (id: string, checkpointId: string) =>
    call<unknown>('POST', `/api/conversations/${id}/checkpoints/${checkpointId}/restore`),
};
