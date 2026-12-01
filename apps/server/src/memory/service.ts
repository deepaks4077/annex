import {
  CardDecisionRequest,
  DEFAULT_MEMORY_LIMITS,
  PersonChange,
  type DecideResult,
  type MemoryCard,
  type MemoryCardItem,
  type MemoryItem,
  type MemoryLimits,
  type MemoryView,
  type PersonChangeResult,
  type Topic,
  type TopicId,
  type UndoResult,
} from '@alexagent/protocol';
import { isHandedToMemory, type AllowedCall } from '../approvals/gate.ts';
import type { InputPlacement } from '../harness/index.ts';
import { memoryDecisionMessage } from '../harness/memory-decision.ts';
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
import { CardStore, decisionRequestId, type UnsentDecision } from './cards.ts';
import { hasShownMemory, noteVersions, type SeenVersions } from './seen.ts';
import { MemoryStore, type ChangedLine, type StoredMemory } from './store.ts';
import { readTopics, seedTopics } from './topics.ts';
import type {
  MemoryAdmin,
  MemoryDeps,
  MemoryPersonApi,
  MemoryToolPort,
  MemoryWriteInput,
  ProposeResult,
} from './types.ts';
import { UndoStore } from './undo.ts';
import {
  duplicateOf,
  expandWrite,
  newId,
  planWrite,
  touchesSensitiveTopic,
  validateText,
  type PlannedChange,
} from './write.ts';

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

const memoryOff = { refused: 'memory_off' } as const;
const conversationGone = { refused: 'conversation_gone' } as const;
const missing = { refused: 'no_longer_exists' } as const;
const badInput = { refused: 'bad_input' } as const;
const indexMemories = (items: readonly MemoryItem[]) =>
  new Map(items.map((item) => [item.id, item]));

type Effects = {
  wrote: boolean;
  removedText: boolean;
  memoryIds: string[];
  cards: MemoryCard[];
  lines: string[];
};

const effects = (): Effects => ({
  wrote: false,
  removedText: false,
  memoryIds: [],
  cards: [],
  lines: [],
});

export function createMemoryService(
  deps: MemoryDeps,
  buildView: ViewBuilder = (stored) => stored,
): MemoryPort & MemoryPersonApi & MemoryAdmin & MemoryToolPort {
  const { db } = deps;
  // The app supplies config's validated limits. The frozen dependency shape predates them.
  const limits = (deps.limits as MemoryLimits | undefined) ?? DEFAULT_MEMORY_LIMITS;
  const isSecret = (deps.secretPatterns as typeof looksLikeSecret | undefined) ?? looksLikeSecret;
  const store = new MemoryStore(db, (id) => deps.titleOf(id));
  const cards = new CardStore(db);
  const undos = new UndoStore(db);
  seedTopics(db);

  const readView = () => db.transaction(() => buildView(store.readView()))();
  const topics = () => readTopics(db);
  const limitOf = (model = deps.defaultModel()) => tokenLimit(limits, deps.windowOf(model));
  const frozenStates = new WeakMap<RunSnapshot, FrozenState>();
  const viewListeners = new Set<(view: MemoryView) => void>();
  const eventListeners = new Map<string, Set<EventListener>>();
  const nextExpiry = db.query<{ expires_at: string }, []>(
    'SELECT expires_at FROM memory_undo ORDER BY expires_at LIMIT 1',
  );
  let undoTimer: ReturnType<typeof setTimeout> | undefined;
  let scheduledFor: string | undefined;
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

  function publish(conversation: string, event: Parameters<EventListener>[0]): void {
    for (const listener of eventListeners.get(conversation) ?? []) {
      try {
        listener(event);
      } catch {
        deps.log('memory_listener_failed');
      }
    }
  }

  function publishEffects(effect: Effects): void {
    if (effect.removedText) checkpoint();
    if (effect.wrote || effect.lines.length) scheduleUndo();
    for (const card of effect.cards) publish(card.conversationId, { card });
    for (const conversation of new Set(effect.cards.map((card) => card.conversationId))) {
      try {
        deps.cardsChanged?.(conversation);
      } catch {
        deps.log('memory_listener_failed');
      }
    }
    if (eventListeners.size && (effect.memoryIds.length || effect.lines.length)) {
      const at = deps.now().toISOString();
      const lines = [
        ...undos.linesForMemories(effect.memoryIds, at),
        ...undos.linesById(effect.lines, at),
      ];
      const published = new Set<string>();
      for (const { conversation, line } of lines) {
        if (published.has(line.id) || !deps.isLive(conversation)) continue;
        published.add(line.id);
        publish(conversation, { line });
      }
    }
    if (effect.wrote) publishView();
  }

  function scheduleUndo(): void {
    // The app can close its database while an unref'ed timer is still queued.
    if (nextExpiry.isFinalized) return;
    const expiresAt = nextExpiry.get()?.expires_at;
    if (scheduledFor === expiresAt) return;
    clearTimeout(undoTimer);
    scheduledFor = expiresAt;
    if (expiresAt === undefined) return;
    const wait = Math.min(2_147_483_647, Date.parse(expiresAt) - deps.now().getTime());
    undoTimer = setTimeout(
      () => {
        scheduledFor = undefined;
        if (nextExpiry.isFinalized) return;
        try {
          sweep(deps.now());
        } catch {
          deps.log('memory_undo_sweep_failed');
        }
      },
      Math.max(1, wait),
    ).unref();
  }

  function sweep(now: Date): void {
    const effect = effects();
    effect.lines = db.transaction(() => undos.expireDue(now.toISOString())).immediate();
    effect.removedText = effect.lines.length > 0 || checkpointPending;
    publishEffects(effect);
    scheduleUndo();
  }

  function tokenCount(view: MemoryView, catalog: readonly Topic[]): number {
    return snapshotTokens(snapshotItems(view.items, catalog), limits.charsPerToken);
  }

  function nextMemoryId(): string {
    let id: string;
    do id = newId('m');
    while (store.hasUsedId(id));
    return id;
  }

  const validate = (catalog: readonly Topic[]) => (text: string, itemTopics: TopicId[]) =>
    validateText(text, itemTopics, catalog, limits, isSecret);

  function apply(change: PersonChange): PersonChangeResult {
    const parsed = PersonChange.safeParse(change);
    if (!parsed.success) return { refused: 'bad_input' };
    const effect = effects();
    const result = db
      .transaction((input: PersonChange): PersonChangeResult => {
        const stored = store.readView();
        const current =
          input.kind === 'add' ? undefined : stored.items.find(({ id }) => id === input.memoryId);
        if (input.kind !== 'add' && (!current || input.expectedVersion !== current.version))
          return current ? { conflict: true, current } : { conflict: true };

        if (input.kind === 'forget') {
          store.nextRevision();
          undos.expireMemory(input.memoryId);
          store.forget(input.memoryId);
          effect.cards = cards.closeForMemories([input.memoryId], deps.now().toISOString());
          effect.wrote = effect.removedText = true;
          effect.memoryIds.push(input.memoryId);
          return { ok: true };
        }

        const catalog = topics();
        const content = validate(catalog)(
          input.text ?? current?.text ?? '',
          input.topics ?? current?.topics ?? [],
        );
        if ('refused' in content) return content;
        const { text, topics: itemTopics } = content;

        if (input.kind === 'add') {
          const duplicate = duplicateOf(text, stored.items);
          if (duplicate) return { refused: 'already_saved', memoryId: duplicate.id };
        }
        const at = deps.now().toISOString();
        const item: MemoryItem = {
          id: current?.id ?? nextMemoryId(),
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
        if (current) {
          undos.expireMemory(current.id);
          store.change(item, revision);
        } else store.add(item, revision);
        effect.wrote = true;
        effect.removedText = !!current;
        effect.memoryIds.push(item.id);
        return { ok: true, item: store.readView().items.find(({ id }) => id === item.id) ?? item };
      })
      .immediate(parsed.data);
    publishEffects(effect);
    return result;
  }

  function applyPlanned(
    changes: readonly PlannedChange[],
    conversation: string,
    effect: Effects,
    at: string,
    card?: string,
  ): number {
    const revision = store.nextRevision();
    const forgotten: string[] = [];
    for (const change of changes) {
      if (change.kind !== 'add') {
        // A later write consumes any earlier Undo, including one made in another conversation.
        undos.expireMemory(change.before.id);
        effect.removedText = true;
      }
      if (change.kind === 'forget') {
        store.forget(change.before.id);
        forgotten.push(change.before.id);
        effect.memoryIds.push(change.before.id);
      } else {
        const { item } = change;
        store.add(
          item,
          revision,
          card === undefined
            ? { by: 'alex', conversation }
            : { by: 'card', conversation, card, edited: change.edited },
        );
        store.recordKnown(conversation, item.id, item.version);
        effect.memoryIds.push(item.id);
      }
    }
    effect.cards = cards.closeForMemories(forgotten, at, card);
    effect.wrote = true;
    return revision;
  }

  function writeTransaction<T>(operation: () => T): T {
    try {
      return db.transaction(operation).immediate();
    } catch {
      throw new Error('memory_write_failed');
    }
  }

  function propose(ticket: AllowedCall, input: MemoryWriteInput): ProposeResult {
    if (ticket.tool !== 'memory_write' || !isHandedToMemory(ticket))
      return { refused: 'not_handed_off' };
    const { conversationId, toolCallId } = ticket;
    const effect = effects();
    const result = writeTransaction((): ProposeResult => {
      if (!deps.isLive(conversationId)) return conversationGone;
      const stored = store.toolResult(conversationId, toolCallId);
      if (stored) return stored;
      const next = proposeNew(conversationId, toolCallId, input, effect);
      store.recordToolResult(conversationId, toolCallId, next);
      return next;
    });
    publishEffects(effect);
    return result;
  }

  function proposeNew(
    conversationId: string,
    toolCallId: string,
    input: MemoryWriteInput,
    effect: Effects,
  ): ProposeResult {
    const settings = deps.settings();
    if (!settings.enabled) return memoryOff;
    const stored = store.readView();
    const memories = indexMemories(stored.items);
    const catalog = topics();
    const expanded = expandWrite(
      input,
      memories,
      store.readKnown(conversationId),
      validate(catalog),
      isSecret,
    );
    if ('refused' in expanded) return expanded;
    const { items, tidy, stale, makesRoomFor } = expanded;
    const now = deps.now();
    const at = now.toISOString();
    const plan = planWrite(items, memories, at, nextMemoryId);
    if ('refused' in plan)
      return plan.refused === 'bad_input' ? { ...plan, detail: 'duplicate_adds' } : plan;
    const limit = limitOf();
    const wouldUse = tokenCount(
      buildView({ revision: stored.revision + 1, items: plan.items }),
      catalog,
    );
    const reducing = tidy || plan.changes[0]?.kind === 'forget';
    if (wouldUse > limit && (!reducing || wouldUse >= tokenCount(buildView(stored), catalog)))
      return { refused: tidy ? 'still_too_full' : 'memory_full', wouldUse, limit };

    const flaggedByAlex = !settings.askFirst && expanded.askFirst;
    const webPage = store.sawWebPage(conversationId);
    const sensitive = touchesSensitiveTopic(items, memories, catalog);
    if (tidy || settings.askFirst || sensitive || flaggedByAlex || webPage || stale) {
      if (cards.openCount(conversationId) >= limits.maxOpenCards)
        return { refused: 'too_many_open_cards' };
      const card: MemoryCard = {
        id: newId('c'),
        conversationId,
        toolCallId,
        revision: 1,
        kind: tidy ? 'tidy-up' : 'single',
        ...(makesRoomFor === undefined ? {} : { makesRoomFor }),
        webPage,
        sensitive,
        flaggedByAlex,
        ...(flaggedByAlex && expanded.reason !== undefined ? { reason: expanded.reason } : {}),
        status: 'open',
        items,
      };
      cards.insert(card, at, expanded.inheritedTopics);
      effect.cards.push(card);
      return { cardId: card.id };
    }

    const [change] = plan.changes;
    if (!change) return badInput;
    const previous = change.kind === 'add' ? undefined : store.before(change.before);
    const revision = applyPlanned(plan.changes, conversationId, effect, at);
    const after = change.kind === 'forget' ? undefined : change.item;
    const memoryId = change.kind === 'forget' ? change.before.id : change.item.id;
    const expiresAt = new Date(now.getTime() + limits.undoSeconds * 1000).toISOString();
    undos.insert({
      id: newId('l'),
      conversation: conversationId,
      toolCallId,
      action: change.kind,
      memoryId,
      before: previous,
      afterVersion: after?.version,
      revision,
      at,
      expiresAt,
    });
    return { saved: memoryId };
  }

  function decide(
    conversation: string,
    cardId: string,
    rawDecision: CardDecisionRequest,
  ): DecideResult {
    const parsed = CardDecisionRequest.safeParse(rawDecision);
    if (!parsed.success) return badInput;
    const decision = parsed.data;
    const effect = effects();
    let acceptedWithEdits = false;
    const result = writeTransaction((): DecideResult => {
      if (!deps.isLive(conversation)) return conversationGone;
      const stored = store.readView();
      const memories = indexMemories(stored.items);
      const card = cards.get(conversation, cardId, memories);
      if (!card) return missing;
      if (card.revision !== decision.revision || card.status !== 'open')
        return { conflict: true, card };
      if (!deps.settings().enabled) return memoryOff;

      const at = deps.now().toISOString();
      if (card.items.some(({ memoryId }) => memoryId !== undefined && !memories.has(memoryId))) {
        const gone = cards.finish(card, 'gone', at);
        effect.cards.push(gone);
        effect.removedText = true;
        return { conflict: true, card: gone };
      }

      const catalog = topics();
      if (
        card.items.some(
          ({ memoryId, memoryVersion }) =>
            memoryId !== undefined && memories.get(memoryId)?.version !== memoryVersion,
        )
      ) {
        const refreshedItems = card.items.map((item) => {
          const memory = item.memoryId === undefined ? undefined : memories.get(item.memoryId);
          if (!memory) return item;
          return {
            ...item,
            memoryVersion: memory.version,
            oldText: memory.text,
            topics: item.kind === 'forget' ? memory.topics : item.topics,
          };
        });
        const refreshed = {
          ...card,
          revision: card.revision + 1,
          sensitive: touchesSensitiveTopic(refreshedItems, memories, catalog),
          items: refreshedItems,
        };
        cards.refresh(refreshed);
        effect.cards.push(refreshed);
        return { conflict: true, card: refreshed };
      }

      if (!decision.accept) {
        const declined = cards.finish(card, 'declined', at);
        effect.cards.push(declined);
        effect.removedText = true;
        return { ok: true, card: declined };
      }

      const edits = new Map(decision.items?.map((item) => [item.itemId, item]));
      if (
        edits.size !== (decision.items?.length ?? 0) ||
        [...edits.keys()].some((id) => !card.items.some((item) => item.itemId === id))
      )
        return badInput;
      const edited = new Set<string>();
      let changedTopics = false;
      const included: MemoryCardItem[] = [];
      for (const item of card.items) {
        const edit = edits.get(item.itemId);
        if (item.kind === 'forget') {
          if (edit?.text !== undefined || edit?.topics !== undefined) return badInput;
          if (edit?.include !== false) included.push(item);
          continue;
        }
        const content = validate(catalog)(
          edit?.text ?? item.text ?? '',
          edit?.topics ?? item.topics ?? [],
        );
        if ('refused' in content) return content;
        if (edit?.include === false) continue;
        if (content.text !== item.text) edited.add(item.itemId);
        if (edit?.topics !== undefined)
          changedTopics ||=
            content.topics.length !== item.topics?.length ||
            content.topics.some((topic, index) => topic !== item.topics?.[index]);
        included.push({ ...item, ...content });
      }
      if (!included.length) return badInput;
      const plan = planWrite(included, memories, at, nextMemoryId, edited);
      if ('refused' in plan) return { refused: plan.refused };
      const wouldUse = tokenCount(
        buildView({ revision: stored.revision + 1, items: plan.items }),
        catalog,
      );
      const tidy = card.kind === 'tidy-up';
      const reducing = tidy || plan.changes[0]?.kind === 'forget';
      if (wouldUse > limitOf() && (!reducing || wouldUse >= tokenCount(buildView(stored), catalog)))
        return { refused: tidy ? 'still_too_full' : 'memory_full' };

      applyPlanned(plan.changes, conversation, effect, at, cardId);
      acceptedWithEdits = edited.size > 0 || changedTopics;
      const accepted = cards.finish(card, 'accepted', at, acceptedWithEdits);
      effect.cards.push(accepted);
      effect.removedText = true;
      return { ok: true, card: accepted };
    });
    publishEffects(effect);
    if ('ok' in result)
      void sendFollowUp({
        id: cardId,
        conversation_id: conversation,
        status: decision.accept ? 'accepted' : 'declined',
        edited: Number(acceptedWithEdits),
      });
    return result;
  }

  function recordFollowUpPlacement(
    conversation: string,
    request: string,
    placement: InputPlacement,
  ) {
    try {
      cards.recordFollowUpPlacement(conversation, request, placement, deps.now().toISOString());
    } catch {
      deps.log('memory_followup_receipt_failed');
    }
  }

  async function sendFollowUp(
    { id, conversation_id, status, edited }: UnsentDecision,
    recovery = false,
  ) {
    try {
      if (!deps.isLive(conversation_id)) return;
      const request = decisionRequestId(id);
      if (recovery) {
        // Recover a placement or withdrawal a crash cut off before the observer recorded it.
        const placement = await deps.followUpPlacement(conversation_id, request);
        if (placement) {
          recordFollowUpPlacement(conversation_id, request, placement);
          return;
        }
      }
      const text = memoryDecisionMessage(
        id,
        status === 'accepted' && edited ? 'accepted with edits' : status,
      );
      await deps.sendFollowUp(conversation_id, request, text);
    } catch {
      // Keep the durable decision eligible for startup resend.
      deps.log('memory_followup_not_sent');
    }
  }

  function undo(id: string): UndoResult {
    const effect = effects();
    const result = writeTransaction((): UndoResult => {
      const row = undos.get(id);
      if (!row) return missing;
      if (!deps.isLive(row.conversation_id)) return conversationGone;
      const at = deps.now().toISOString();
      const current = store.stamp(row.memory_id);
      // Any later write to the id invalidates a forget's Undo row in the same transaction.
      const canUndo =
        row.kind === 'forget'
          ? current === null
          : current?.version === row.after_version && current.last_revision === row.after_revision;
      if (row.expires_at <= at || !canUndo) {
        undos.remove(id, 'expired');
        effect.removedText = true;
        effect.lines.push(id);
        return missing;
      }
      const revision = store.nextRevision();
      if (row.kind === 'add') {
        store.forget(row.memory_id);
        effect.cards = cards.closeForMemories([row.memory_id], at);
      } else {
        if (!row.before) throw new Error('memory_undo_snapshot_unavailable');
        const before = JSON.parse(row.before) as StoredMemory;
        store.restore({
          ...before,
          version: (row.after_version ?? before.version) + 1,
          last_revision: revision,
          updated_at: at,
        });
      }
      undos.remove(id, 'undone');
      effect.wrote = effect.removedText = true;
      effect.memoryIds.push(row.memory_id);
      return { ok: true };
    });
    publishEffects(effect);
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
          requestId === undefined ? undefined : memoryOffNote(history.previous?.seen, showedMemory);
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
          : changeNote(
              history,
              selection.items,
              currentIds,
              noted,
              limit,
              charsPerToken,
              undos.undoneAdds(conversation, requestId, !history.recorded),
              cards.outcomes(conversation, requestId, !history.recorded),
            );
      return {
        ...(selection.snapshot ? { snapshot: selection.snapshot } : {}),
        ...note,
        frozen: next,
        seen,
      };
    })();
  }

  return {
    propose,
    decide,
    undo,
    apply,
    view: readView,
    topics,
    usage: () =>
      db.transaction(() => ({
        tokens: tokenCount(buildView(store.readView()), topics()),
        limitTokens: limitOf(),
      }))(),
    requestBlocks,
    hasOpenCards: (conversation) => cards.openCount(conversation) > 0,
    recordFollowUpPlacement,
    async resendFollowUps() {
      for (const decision of cards.unsentDecisions()) await sendFollowUp(decision, true);
    },
    forgetAll(confirm: string) {
      if (confirm !== 'forget') return;
      const effect = effects();
      db.transaction(() => {
        effect.memoryIds = store.memoryIds();
        effect.lines = undos.expireAll();
        const at = deps.now().toISOString();
        effect.cards = [...cards.closeForMemories(effect.memoryIds, at), ...cards.closeAll(at)];
        effect.wrote = store.forgetAll();
        if (effect.wrote) store.nextRevision();
      }).immediate();
      effect.removedText = true;
      publishEffects(effect);
    },
    recordSeen(conversation, request, seen, counts) {
      const line = db
        .transaction((): ChangedLine | undefined => {
          if (!deps.isLive(conversation)) return;
          const at = deps.now().toISOString();
          if (seen !== 'off' && !store.readSeen(conversation, request).recorded) {
            cards.recordOutcomes(conversation, request);
            undos.recordOutcomes(conversation, request);
          }
          store.recordSeen(conversation, request, seen, at);
          if (seen === 'off' || !counts || (!counts.added && !counts.changed && !counts.forgotten))
            return;
          const event: ChangedLine = {
            ...counts,
            kind: 'changed',
            id: newId('l'),
            requestId: request,
          };
          return store.writeLine(conversation, event, at);
        })
        .immediate();
      if (line) publish(conversation, { line });
      return undefined;
    },
    markWebPage(conversation, at) {
      db.transaction(() => {
        if (!deps.isLive(conversation)) throw new Error('conversation_gone');
        store.markWebPage(conversation, at);
      }).immediate();
      return undefined;
    },
    conversationState: (conversation) =>
      db.transaction(() => {
        if (!deps.isLive(conversation)) return { cards: [], lines: [] };
        return {
          cards: cards.list(conversation, indexMemories(store.readView().items)),
          lines: [
            ...store.conversationLines(conversation),
            ...undos.conversationLines(conversation, deps.now().toISOString()),
          ],
        };
      })(),
    subscribe(conversation, listener) {
      const listeners = eventListeners.get(conversation) ?? new Set<EventListener>();
      listeners.add(listener);
      eventListeners.set(conversation, listeners);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && eventListeners.get(conversation) === listeners)
          eventListeners.delete(conversation);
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
      eventListeners.delete(conversation);
      checkpoint();
      scheduleUndo();
    },
    sweep,
  };
}
