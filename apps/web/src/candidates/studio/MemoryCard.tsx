import { useEffect, useId, useState } from 'react';
import {
  DEFAULT_MEMORY_LIMITS,
  instructionsCharCount,
  type CardDecisionRequest,
  type CardItemEdit,
  type MemoryCard as Card,
  type MemoryCardItem,
  type MemoryLimits,
  type RefusalCode,
  type Topic,
} from '@alexagent/protocol';
import { blockApprovalEnter } from './ApprovalCard.tsx';
import { delayApprovalButtons } from './approval-delay.ts';
import { Icon } from './Icon.tsx';
import { memoryApi } from './memory-client.ts';
import type { MemoryPageState } from './use-memory.ts';
import './memory.css';

const KIND = { add: 'New', change: 'Change', forget: 'Forget' };
const ACCEPTED = { add: 'Saved to memory', change: 'Changed in memory', forget: 'Forgotten' };
const CANNOT_READ = 'Couldn’t check this memory card.';
const REFRESHED = 'This card changed. Review it before deciding.';

type Edits = ReadonlyMap<string, Partial<Omit<CardItemEdit, 'itemId'>>>;

export type CardDrafts = Map<string, Edits>;

type Props = {
  card: Card;
  available: boolean;
  enabled: boolean;
  catalog: MemoryPageState;
  drafts: CardDrafts;
  isCurrentCard: () => boolean;
  onCard: (card: Card, previous?: Card) => void;
  onOpenMemory: () => void;
};

function refusalText(code: RefusalCode, limits: MemoryLimits): string {
  switch (code) {
    case 'memory_full':
      return 'Memory is full. Ask Alex to tidy up, or make room on the Memory page.';
    case 'still_too_full':
      return 'Still too full: remove or shorten one more.';
    case 'looks_like_secret':
      return 'This looks like a password or key. Annex doesn’t save those.';
    case 'too_short':
      return `Use at least ${limits.itemMinChars} characters.`;
    case 'too_long':
      return `Use at most ${limits.itemMaxChars} characters.`;
    case 'unknown_topic':
      return 'Choose a topic from the list.';
    case 'already_saved':
      return 'That memory is already saved.';
    default:
      return 'Couldn’t save that change. Try again.';
  }
}

export function MemoryCard({
  card,
  available,
  enabled: memoryEnabled,
  catalog,
  drafts,
  isCurrentCard,
  onCard,
  onOpenMemory,
}: Props) {
  const [draft, setDraft] = useState(() => drafts.get(card.id));
  const [readyCard, setReadyCard] = useState<Card>();
  const [initialRevision] = useState(card.revision);
  const [busyRevision, setBusyRevision] = useState<number>();
  const [unverifiedCard, setUnverifiedCard] = useState<Card>();
  const [refusal, setRefusal] = useState<{ revision: number; code: RefusalCode }>();
  const [disabledAt, setDisabledAt] = useState<{ view: MemoryPageState['view'] }>();
  const [missingCard, setMissingCard] = useState<Card>();
  const open = card.status === 'open';
  const stale = unverifiedCard === card;
  const missing = missingCard === card;
  const busy = busyRevision === card.revision;
  useEffect(() => {
    if (open && available && !stale) return delayApprovalButtons(() => setReadyCard(card));
  }, [available, card, open, stale]);
  useEffect(() => {
    if (!open || missing) drafts.delete(card.id);
  }, [card.id, drafts, missing, open]);

  const tidy = card.kind === 'tidy-up';
  const kind = card.items[0]?.kind ?? 'add';
  const label = tidy ? 'Tidy up' : KIND[kind];
  if (!open || missing) {
    const text =
      missing || card.status === 'gone'
        ? 'This memory no longer exists'
        : card.status === 'accepted'
          ? tidy
            ? 'Memory tidied up'
            : ACCEPTED[kind]
          : card.status === 'declined' && !tidy && kind === 'forget'
            ? 'Kept'
            : 'Not saved';
    return (
      <p className={`st-decided${card.status === 'accepted' ? '' : ' is-declined'}`}>
        <Icon name={card.status === 'accepted' ? 'check' : 'x'} />
        <span>{text}</span>
        {card.status === 'accepted' && <OpenMemory onClick={onOpenMemory} />}
      </p>
    );
  }

  const { view } = catalog;
  const enabled = memoryEnabled && (!disabledAt || disabledAt.view !== view);
  const limits = view?.limits ?? DEFAULT_MEMORY_LIMITS;
  const topics = view?.topics ?? [];
  const updateDraft = (next: Edits | undefined) => {
    if (next) drafts.set(card.id, next);
    else drafts.delete(card.id);
    setDraft(next);
  };
  const updateItem = (itemId: string, changes: Partial<Omit<CardItemEdit, 'itemId'>>) => {
    const next = new Map(draft);
    next.set(itemId, { ...next.get(itemId), ...changes });
    updateDraft(next);
  };
  const selected = card.items.filter(({ itemId }) => draft?.get(itemId)?.include !== false);
  const danger = selected.some(({ kind }) => kind === 'forget');
  const valid =
    selected.length > 0 &&
    selected.every((item) => {
      const edit = draft?.get(item.itemId);
      if (edit?.text !== undefined) {
        const length = instructionsCharCount(edit.text.trim());
        if (length < limits.itemMinChars || length > limits.itemMaxChars) return false;
      }
      return (
        edit?.topics === undefined ||
        (edit.topics.length >= 1 && edit.topics.length <= limits.maxTopics)
      );
    });
  const finish = () =>
    setBusyRevision((revision) => (revision === card.revision ? undefined : revision));
  const refresh = async () => {
    setBusyRevision(card.revision);
    try {
      const cards = await memoryApi.cards(card.conversationId);
      if (!isCurrentCard()) return;
      const current = cards.find(({ id }) => id === card.id);
      if (!current) setMissingCard(card);
      else if (current.revision >= card.revision) onCard(current, card);
    } catch {
      if (isCurrentCard()) setUnverifiedCard(card);
    } finally {
      finish();
    }
  };
  const ready = available && !stale && readyCard === card && !busy;
  const decide = async (accept: boolean) => {
    if (!isCurrentCard() || !ready || !enabled || (accept && !valid)) return;
    setBusyRevision(card.revision);
    setRefusal(undefined);
    const request: CardDecisionRequest = { revision: card.revision, accept };
    if (accept && draft) {
      request.items = card.items.map(({ itemId }) => {
        const edit = draft.get(itemId);
        return edit?.include === false
          ? { itemId, include: false }
          : { itemId, include: true, ...edit };
      });
    }
    try {
      const result = await memoryApi.decide(card.conversationId, card.id, request);
      if ('card' in result) onCard(result.card);
      else if (!isCurrentCard()) return;
      else if (result.refused === 'no_longer_exists' || result.refused === 'unknown_memory')
        setMissingCard(card);
      else if (result.refused === 'memory_off') {
        setDisabledAt({ view });
        catalog.refresh();
      } else setRefusal({ revision: card.revision, code: result.refused });
    } catch {
      if (!isCurrentCard()) return;
      // The server might have decided the card before the response failed. Hide the copy until verified.
      setUnverifiedCard(card);
      await refresh();
    } finally {
      finish();
    }
  };
  const room = card.items.find(({ itemId }) => itemId === card.makesRoomFor);
  const mergedIds = new Set(card.items.flatMap(({ mergedFrom }) => mergedFrom ?? []));
  const refusalForRevision = refusal?.revision === card.revision ? refusal.code : undefined;
  const saveStyle = card.webPage
    ? danger
      ? 'st-ghost st-memory-danger'
      : 'st-ghost'
    : danger
      ? 'st-danger'
      : 'st-primary';
  return (
    <div className="st-chat-memory-card" role="group" aria-label={`Memory, ${label.toLowerCase()}`}>
      <div className="st-chat-memory-head">
        <Icon name="sparkle" />
        <strong>Memory</strong>
        <span className="st-chat-memory-kind">{label}</span>
      </div>
      <div className="st-chat-memory-body">
        {!available || stale ? (
          <p className="st-chat-memory-alert" role="status">
            {stale ? CANNOT_READ : 'Checking this memory card…'}{' '}
            {available && stale && (
              <button
                type="button"
                className="st-memory-link"
                disabled={busy}
                onClick={() => void refresh()}
              >
                Retry
              </button>
            )}
          </p>
        ) : (
          <>
            {room?.text && <p className="st-chat-memory-meta">To make room for “{room.text}”</p>}
            {card.items.map((item) => {
              if (!draft && item.kind === 'forget' && item.memoryId && mergedIds.has(item.memoryId))
                return null;
              const oldTexts = card.items
                .filter(
                  ({ kind, memoryId }) =>
                    kind === 'forget' && memoryId && item.mergedFrom?.includes(memoryId),
                )
                .map(({ oldText }) => oldText);
              return (
                <CardItem
                  key={item.itemId}
                  item={item}
                  tidy={tidy}
                  editing={draft !== undefined}
                  edit={draft?.get(item.itemId)}
                  oldTexts={draft ? [] : oldTexts}
                  topics={topics}
                  limits={limits}
                  disabled={!enabled || busy}
                  update={(changes) => updateItem(item.itemId, changes)}
                />
              );
            })}
            {draft && !view && (
              <p className="st-chat-memory-meta" role="status">
                {catalog.error ? 'Couldn’t load topics.' : 'Loading topics…'}{' '}
                {catalog.error && (
                  <button type="button" className="st-memory-link" onClick={catalog.refresh}>
                    Retry topics
                  </button>
                )}
              </p>
            )}
            {card.flaggedByAlex && (
              <p className="st-chat-memory-meta">
                Alex asked you to check this{card.reason ? `: ${card.reason}` : '.'}
              </p>
            )}
            {card.sensitive && (
              <p className="st-chat-memory-meta">This includes a sensitive topic.</p>
            )}
            {card.webPage && (
              <p className="st-chat-memory-alert">
                Alex read a web page in this conversation. Make sure this is something you told it.
              </p>
            )}
            {card.revision !== initialRevision && (
              <p className="st-chat-memory-alert" role="status">
                {REFRESHED}
              </p>
            )}
            {(!enabled || refusalForRevision) && (
              <p className="st-chat-memory-alert" role="status">
                {!enabled
                  ? 'Memory is off'
                  : refusalText(refusalForRevision ?? 'bad_input', limits)}
                {enabled && refusalForRevision === 'memory_full' && (
                  <>
                    {' '}
                    <OpenMemory onClick={onOpenMemory} />
                  </>
                )}
              </p>
            )}
            <div className="st-chat-memory-foot">
              <span className="st-chat-memory-meta">From this conversation</span>
              <div className="st-memory-actions">
                <button
                  type="button"
                  className={`st-sm ${saveStyle}`}
                  disabled={!ready || !enabled || !valid}
                  onKeyDown={blockApprovalEnter}
                  onClick={() => void decide(true)}
                >
                  {draft ? 'Save' : tidy ? 'Save all' : kind === 'forget' ? 'Forget' : 'Save'}
                </button>
                {draft ? (
                  <button
                    type="button"
                    className="st-quiet st-sm"
                    disabled={busy}
                    onClick={() => updateDraft(undefined)}
                  >
                    Back
                  </button>
                ) : (
                  (tidy || kind !== 'forget') && (
                    <button
                      type="button"
                      className="st-ghost st-sm"
                      disabled={!ready || !enabled}
                      onClick={() => updateDraft(new Map())}
                    >
                      {tidy ? 'Review each' : 'Edit'}
                    </button>
                  )
                )}
                {(!draft || card.webPage) && (
                  <button
                    type="button"
                    className={`st-sm ${card.webPage ? 'st-primary' : 'st-quiet'}`}
                    disabled={!ready || !enabled}
                    onClick={() => void decide(false)}
                  >
                    No thanks
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function CardItem({
  item,
  tidy,
  editing,
  edit,
  oldTexts,
  topics,
  limits,
  disabled,
  update,
}: {
  item: MemoryCardItem;
  tidy: boolean;
  editing: boolean;
  edit: Partial<Omit<CardItemEdit, 'itemId'>> | undefined;
  oldTexts: (string | undefined)[];
  topics: Topic[];
  limits: MemoryLimits;
  disabled: boolean;
  update: (edit: Partial<Omit<CardItemEdit, 'itemId'>>) => void;
}) {
  const label = KIND[item.kind];
  const textId = useId();
  const included = edit?.include !== false;
  const editable = editing && included && item.kind !== 'forget';
  const text = edit?.text ?? item.text ?? '';
  const selected = edit?.topics ?? item.topics ?? [];
  return (
    <div className="st-chat-memory-item">
      {tidy &&
        (editing ? (
          <label className="st-chat-memory-kind">
            <input
              type="checkbox"
              checked={included}
              disabled={disabled}
              onChange={(e) => update({ include: e.target.checked })}
            />
            {label}
          </label>
        ) : (
          <span className="st-chat-memory-kind">{label}</span>
        ))}
      {item.kind === 'change' &&
        [item.oldText, ...oldTexts].map(
          (old, index) =>
            old && (
              <del className="st-chat-memory-text" key={index}>
                {old}
              </del>
            ),
        )}
      {editable ? (
        <>
          <label className="visually-hidden" htmlFor={textId}>
            {tidy ? `${label} memory text` : 'Memory text'}
          </label>
          <textarea
            id={textId}
            rows={2}
            value={text}
            disabled={disabled}
            onChange={(e) => update({ text: e.target.value })}
          />
          <small className="st-chat-memory-meta">
            {instructionsCharCount(text.trim())} / {limits.itemMaxChars}
          </small>
        </>
      ) : (
        <p className="st-chat-memory-text">
          {item.kind === 'forget' ? (item.oldText ?? item.text) : text}
        </p>
      )}
      {editable && topics.length ? (
        <fieldset className="st-memory-topic-field" disabled={disabled}>
          <legend>Topics</legend>
          {topics.map(({ id, name }) => (
            <label className="st-memory-topic-choice" key={id}>
              <input
                type="checkbox"
                checked={selected.includes(id)}
                disabled={!selected.includes(id) && selected.length >= limits.maxTopics}
                onChange={(e) =>
                  update({
                    topics: e.target.checked
                      ? [...selected, id]
                      : selected.filter((value) => value !== id),
                  })
                }
              />
              {name}
            </label>
          ))}
        </fieldset>
      ) : (
        selected.length > 0 && (
          <ul className="st-memory-chips" aria-label="Topics">
            {selected.map((id) => {
              const topic = topics.find((value) => value.id === id);
              return (
                <li key={id} className={`st-memory-chip${topic?.sensitive ? ' is-sensitive' : ''}`}>
                  {topic?.name ?? id.charAt(0).toUpperCase() + id.slice(1)}
                </li>
              );
            })}
          </ul>
        )
      )}
    </div>
  );
}

export function OpenMemory({
  onClick,
  label = 'Open memory',
}: {
  onClick: () => void;
  label?: string;
}) {
  return (
    <button type="button" className="st-memory-link" onClick={onClick}>
      {label}
    </button>
  );
}
