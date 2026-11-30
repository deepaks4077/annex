import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { AppSettings, ModelId, SendMessageRequest } from '@alexagent/protocol';
import { api, authState } from '../api.ts';
import { timeline } from './conversation-state.ts';
import { conversationStore, listStore, settingsStore } from './stores.ts';

/** Whether this browser lost (or never had) its session; see api.ts. */
export function useUnauthorized(): boolean {
  return useSyncExternalStore(authState.subscribe, authState.get);
}

/**
 * The launch's settings, read once and again when `refreshKey` changes (e.g. after an answer, so
 * today's spending stays current). Undefined until loaded, or if it can't be read.
 */
export function useSettings(refreshKey?: unknown): AppSettings | undefined {
  useEffect(() => {
    void settingsStore.refresh();
  }, [refreshKey]);
  return useSyncExternalStore(settingsStore.subscribe, settingsStore.get);
}

export function useConversationList() {
  useEffect(() => listStore.start(), []);
  return useSyncExternalStore(listStore.subscribe, listStore.get);
}

export function useConversation(id: string) {
  const store = conversationStore(id);
  useEffect(() => store.retain(), [store]);
  const state = useSyncExternalStore(store.subscribe, store.get);
  const entries = useMemo(() => timeline(state), [state]);
  return {
    state,
    entries,
    send: useCallback(
      (text: string, mode?: SendMessageRequest['mode'], shares?: SendMessageRequest['shares']) =>
        store.send(text, mode, shares),
      [store],
    ),
    retry: useCallback((requestId: string) => store.retry(requestId), [store]),
    discard: useCallback((requestId: string) => store.discard(requestId), [store]),
    stop: useCallback(() => store.abort(), [store]),
  };
}

/** Conversation actions. Errors are rethrown for the caller to show. */
export const actions = {
  async create(model?: ModelId) {
    const c = await api.create(model ? { model } : {});
    listStore.upsertLocal(c);
    return c;
  },
  async rename(id: string, title: string) {
    const trimmed = title.trim();
    if (!trimmed) return;
    listStore.upsertLocal(await api.rename(id, trimmed));
  },
  async setModel(id: string, model: ModelId) {
    listStore.upsertLocal(await api.setModel(id, model));
  },
  /** Approve once or Decline. The card updates from the server's `approval` event. */
  async decide(approvalId: string, decision: 'approve' | 'decline', note?: string) {
    await api.decide(approvalId, decision, note);
  },
  async remove(id: string) {
    listStore.removeLocal(id);
    await api.remove(id);
  },
};
