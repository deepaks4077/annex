import { randomBytes } from 'node:crypto';
import {
  DEFAULT_MEMORY_LIMITS,
  PersonChange,
  type MemoryItem,
  type MemoryLimits,
  type MemoryView,
  type PersonChangeResult,
  type Topic,
} from '@alexagent/protocol';
import { MEMORY_ID_LENGTH } from '../config.ts';
import type { MemoryPort, RequestBlocks, RunSnapshot } from '../harness/memory-port.ts';
import { looksLikeSecret } from '../runtime/secret-patterns.ts';
import {
  changeNote,
  fitSnapshot,
  memoryOffNote,
  snapshotItems,
  snapshotTokens,
  tokenLimit,
  type SnapshotItem,
} from './blocks.ts';
import { countCodePoints } from './estimate.ts';
import { hasShownMemory, noteVersions, type SeenVersions } from './seen.ts';
import { MemoryStore, type ChangedLine } from './store.ts';
import { readTopics, seedTopics } from './topics.ts';
import type { MemoryAdmin, MemoryDeps, MemoryPersonApi, MemoryToolPort } from './types.ts';

type ViewBuilder = (stored: MemoryView) => MemoryView;
type EventListener = Parameters<MemoryPersonApi['subscribe']>[1];
type FrozenState = {
  conversation: string;
  requestId: string | undefined;
  items: readonly SnapshotItem[];
  omittedIds: readonly string[];
  showedMemory: boolean;
  noted: SeenVersions;
};

const memoryOff = () => ({ refused: 'memory_off' as const });

const normalized = (text: string) => text.trim().replace(/\s+/gu, ' ').toLowerCase();

function nextMemoryId(items: readonly MemoryItem[]): string {
  // Six random bytes encode to the eight-character suffix used in the startup size check.
  let id: string;
  do id = `m_${randomBytes(6).toString('base64url')}`.slice(0, MEMORY_ID_LENGTH);
  while (items.some((item) => item.id === id));
  return id;
}

export function createMemoryService(
  deps: MemoryDeps,
  buildView: ViewBuilder = (stored) => stored,
): MemoryPort & MemoryPersonApi & MemoryAdmin & MemoryToolPort {
  const { db } = deps;
  // The app supplies config's validated limits. The frozen dependency shape predates them.
  const limits = (deps.limits as MemoryLimits | undefined) ?? DEFAULT_MEMORY_LIMITS;
  const isSecret = (deps.secretPatterns as typeof looksLikeSecret | undefined) ?? looksLikeSecret;
  const store = new MemoryStore(db, (id) => deps.titleOf(id));
  seedTopics(db);

  const readView = () => db.transaction(() => buildView(store.readView()))();
  const topics = () => readTopics(db);
  const limitOf = (model = deps.defaultModel()) => tokenLimit(limits, deps.windowOf(model));
  const frozenStates = new WeakMap<RunSnapshot, FrozenState>();
  const viewListeners = new Set<(view: MemoryView) => void>();
  const lineListeners = new Map<string, Set<EventListener>>();
  let checkpointPending = true; // A previous process may have left a checkpoint incomplete.

  function checkpoint(): void {
    try {
      const result = db.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get();
      checkpointPending = result?.busy !== 0;
    } catch {
      checkpointPending = true;
      deps.log('memory_checkpoint_failed');
    }
  }

  function publishView(): void {
    if (!viewListeners.size) return;
    try {
      const view = readView();
      for (const listener of viewListeners) {
        try {
          listener(view);
        } catch {
          deps.log('memory_listener_failed');
        }
      }
    } catch {
      deps.log('memory_view_failed');
    }
  }

  function publishLine(conversation: string, line: ChangedLine): void {
    for (const listener of lineListeners.get(conversation) ?? []) {
      try {
        listener({ line });
      } catch {
        deps.log('memory_listener_failed');
      }
    }
  }

  function tokenCount(view: MemoryView, catalog: readonly Topic[]): number {
    return snapshotTokens(snapshotItems(view.items, catalog), limits.charsPerToken);
  }

  function apply(change: PersonChange): PersonChangeResult {
    const parsed = PersonChange.safeParse(change);
    if (!parsed.success) return { refused: 'bad_input' };
    const effect = { wrote: false, removedText: false };
    const result = db
      .transaction((input: PersonChange): PersonChangeResult => {
        const stored = store.readView();
        const current =
          input.kind === 'add' ? undefined : stored.items.find(({ id }) => id === input.memoryId);
        if (input.kind !== 'add' && (!current || input.expectedVersion !== current.version))
          return current ? { conflict: true, current } : { conflict: true };

        if (input.kind === 'forget') {
          store.nextRevision();
          store.forget(input.memoryId);
          effect.wrote = effect.removedText = true;
          return { ok: true };
        }

        const catalog = topics();
        const text = (input.text ?? current?.text ?? '').trim();
        // With Unicode matching, this range finds only surrogates outside valid pairs.
        if (/[\uD800-\uDFFF]/u.test(text)) return { refused: 'bad_input' };
        const itemTopics = input.topics ?? current?.topics ?? [];
        const length = countCodePoints(text);
        if (length < limits.itemMinChars) return { refused: 'too_short' };
        if (length > limits.itemMaxChars) return { refused: 'too_long' };
        if (isSecret(text)) return { refused: 'looks_like_secret' };
        if (
          !itemTopics.length ||
          itemTopics.length > limits.maxTopics ||
          new Set(itemTopics).size !== itemTopics.length
        )
          return { refused: 'bad_input' };
        if (itemTopics.some((id) => !catalog.some((topic) => topic.id === id)))
          return { refused: 'unknown_topic' };

        if (input.kind === 'add') {
          const key = normalized(text);
          const duplicate = stored.items.find((item) => normalized(item.text) === key);
          if (duplicate) return { refused: 'already_saved', memoryId: duplicate.id };
        }
        const at = deps.now().toISOString();
        const item: MemoryItem = {
          id: current?.id ?? nextMemoryId(stored.items),
          text,
          version: (current?.version ?? 0) + 1,
          topics: itemTopics,
          source: current?.source ?? 'added by you',
          createdAt: current?.createdAt ?? at,
          updatedAt: at,
        };
        const nextItems = current
          ? stored.items.map((old) => (old.id === current.id ? item : old))
          : [...stored.items, item];
        const nextTokens = tokenCount(
          buildView({ revision: stored.revision + 1, items: nextItems }),
          catalog,
        );
        if (
          nextTokens > limitOf() &&
          (!current || nextTokens >= tokenCount(buildView(stored), catalog))
        )
          return { refused: 'memory_full' };

        if (
          current &&
          current.text === text &&
          itemTopics.length === current.topics.length &&
          itemTopics.every((topic, index) => topic === current.topics[index])
        )
          return { ok: true, item: current };
        const revision = store.nextRevision();
        if (current) store.change(item, revision);
        else store.add(item, revision);
        effect.wrote = true;
        effect.removedText = !!current && current.text !== item.text;
        return { ok: true, item: store.readView().items.find(({ id }) => id === item.id) ?? item };
      })
      .immediate(parsed.data);
    if (effect.removedText) checkpoint();
    if (effect.wrote) publishView();
    return result;
  }

  function requestBlocks(
    conversation: string,
    { requestId, frozen }: Parameters<MemoryPort['requestBlocks']>[1],
  ): RequestBlocks {
    return db.transaction((): RequestBlocks => {
      const limit = limitOf(deps.modelOf(conversation));
      const { charsPerToken } = limits;
      const history = requestId === undefined ? {} : store.readSeen(conversation, requestId);
      const key = requestId === undefined ? {} : { requestId };
      const old = frozen && frozenStates.get(frozen);
      const active =
        old?.conversation === conversation && old.requestId === requestId ? old : undefined;
      const showedMemory = active?.showedMemory === true || hasShownMemory(history.recorded);
      if (!deps.settings().enabled) {
        const next = active && frozen ? frozen : { ...key, items: [] };
        if (!active)
          frozenStates.set(next, {
            conversation,
            requestId,
            items: [],
            omittedIds: [],
            noted: {},
            showedMemory,
          });
        const changes =
          requestId === undefined ? undefined : memoryOffNote(history.previous, showedMemory);
        return { ...(changes ? { changes } : {}), frozen: next, seen: 'off' };
      }

      const { items } = buildView(store.readView());
      const currentIds = new Set(items.map(({ id }) => id));
      const available = active
        ? active.items.filter(({ id }) => currentIds.has(id))
        : snapshotItems(items, topics());
      const omittedIds = active?.omittedIds.filter((id) => currentIds.has(id));
      const selection = fitSnapshot(available, limit, charsPerToken, omittedIds);
      const seen = Object.fromEntries(selection.items.map(({ id, version }) => [id, version]));
      const next: RunSnapshot = {
        ...key,
        items: selection.items.map(({ id, version }) => ({ id, version })),
      };
      const noted =
        requestId === undefined
          ? {}
          : (active?.noted ?? noteVersions(history, seen, store.readKnown(conversation)));
      frozenStates.set(next, {
        conversation,
        requestId,
        items: selection.items,
        omittedIds: selection.omittedIds,
        showedMemory: showedMemory || selection.items.length > 0,
        noted,
      });
      const note =
        requestId === undefined
          ? {}
          : changeNote(history.previous, selection.items, currentIds, noted, limit, charsPerToken);
      return {
        ...(selection.snapshot ? { snapshot: selection.snapshot } : {}),
        ...note,
        frozen: next,
        seen,
      };
    })();
  }

  return {
    propose: memoryOff,
    decide: memoryOff,
    undo: memoryOff,
    apply,
    view: readView,
    topics,
    usage: () =>
      db.transaction(() => ({
        tokens: tokenCount(buildView(store.readView()), topics()),
        limitTokens: limitOf(),
      }))(),
    requestBlocks,
    forgetAll(confirm: string) {
      if (confirm !== 'forget') return;
      const changed = db
        .transaction(() => {
          if (!store.forgetAll()) return false;
          store.nextRevision();
          return true;
        })
        .immediate();
      checkpoint();
      if (changed) publishView();
    },
    recordSeen(conversation, request, seen, counts) {
      const line = db
        .transaction((): ChangedLine | undefined => {
          if (!deps.isLive(conversation)) return;
          const at = deps.now().toISOString();
          store.recordSeen(conversation, request, seen, at);
          if (seen === 'off' || !counts || (!counts.added && !counts.changed && !counts.forgotten))
            return;
          const event: ChangedLine = {
            ...counts,
            kind: 'changed',
            id: `l_${randomBytes(12).toString('base64url')}`,
            requestId: request,
          };
          return store.writeLine(conversation, event, at);
        })
        .immediate();
      if (line) publishLine(conversation, line);
      return undefined;
    },
    markWebPage(conversation, at) {
      db.transaction(() => {
        if (!deps.isLive(conversation)) throw new Error('conversation_gone');
        store.markWebPage(conversation, at);
      }).immediate();
      return undefined;
    },
    conversationState: (conversation) => ({
      cards: [],
      lines: store.conversationLines(conversation),
    }),
    subscribe(conversation, listener) {
      const listeners = lineListeners.get(conversation) ?? new Set<EventListener>();
      listeners.add(listener);
      lineListeners.set(conversation, listeners);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && lineListeners.get(conversation) === listeners)
          lineListeners.delete(conversation);
      };
    },
    onChange(listener) {
      viewListeners.add(listener);
      return () => {
        viewListeners.delete(listener);
      };
    },
    forgetConversation(conversation) {
      try {
        db.transaction(() => store.forgetConversation(conversation)).immediate();
      } catch {
        throw new Error('memory_cleanup_failed');
      }
      lineListeners.delete(conversation);
      checkpoint();
    },
    sweep(now) {
      const removed = db.transaction(() => store.expireUndo(now.toISOString())).immediate();
      if (removed || checkpointPending) checkpoint();
    },
  };
}
