import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  instructionsCharCount,
  type AppSettings,
  type MemoryItem,
  type MemoryLimits,
  type PersonChange,
  type RefusalCode,
} from '@alexagent/protocol';
import { ApiFailure } from '../../api.ts';
import { memoryApi, type MemoryPageData } from './memory-client.ts';
import type { MemoryPageState } from './use-memory.ts';
import './memory.css';

const number = new Intl.NumberFormat('en-US');
const fractional = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
const FULL = 'Memory is full. Delete or shorten a memory first.';
const CHANGED = 'This memory changed elsewhere. Close this window and review the current memory.';
const EDIT_UNVERIFIED = 'This memory changed or was forgotten in another tab.';
const FAILURE = 'Couldn’t save that change. Try again.';

function approximatePages(tokens: number): string {
  // describes 5,000 tokens as about eight pages.
  const pages = tokens / 625;
  return pages < 1 ? fractional.format(pages) : number.format(Math.round(pages));
}

const limitLabels = {
  itemMinChars: 'Shortest memory (characters)',
  itemMaxChars: 'Longest memory (characters)',
  maxTokens: 'Maximum memory size (tokens)',
  contextPercent: 'Share of the model’s context window (%)',
  charsPerToken: 'Characters per token',
  maxTopics: 'Topics per memory',
  maxOpenCards: 'Open cards per conversation',
  undoSeconds: 'Time to undo an automatic save (seconds)',
} satisfies Partial<Record<keyof MemoryLimits, string>>;

type Switches = AppSettings['memory'];
type MemoryAction =
  { kind: 'add' } | { kind: 'edit' | 'delete'; item: MemoryItem } | { kind: 'forget' };

export function MemoryPage({
  memory,
  environment,
  switches,
  onSwitch,
}: {
  memory: MemoryPageState;
  environment: string[];
  switches: Switches | undefined;
  onSwitch: (change: Partial<Switches>) => Promise<void>;
}) {
  const [topic, setTopic] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [newest, setNewest] = useState(false);
  const [action, setAction] = useState<MemoryAction | null>(null);
  const [savingSwitch, setSavingSwitch] = useState(false);
  const [switchError, setSwitchError] = useState('');
  const { view } = memory;
  if (!view) {
    return memory.error ? (
      <MemoryRefreshNotice onRetry={memory.refresh} />
    ) : (
      <p className="st-account-muted" role="status">
        Loading memory…
      </p>
    );
  }

  const changeSwitch = async (change: Partial<Switches>) => {
    setSavingSwitch(true);
    setSwitchError('');
    try {
      await onSwitch(change);
    } catch {
      setSwitchError(FAILURE);
    } finally {
      memory.refresh();
      setSavingSwitch(false);
    }
  };
  const { limits, used } = view;
  const topics = [...view.topics].sort((a, b) => a.sort - b.sort);
  const byId = new Map(topics.map((entry) => [entry.id, entry]));
  const count = view.items.length;
  const showSearch = count > 10 || query !== '';
  const search = query.trim().toLocaleLowerCase();
  const items = view.items
    .filter((item) => topic === null || item.topics.includes(topic))
    .filter((item) => item.text.toLocaleLowerCase().includes(search))
    .sort((a, b) => {
      const order = a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
      return newest ? -order : order;
    });
  const groups = topic === null ? topics : topics.filter(({ id }) => id === topic);
  const over = used.tokens > used.limitTokens;
  const rows = (entries: MemoryItem[]) => (
    <ul className="st-memory-list">
      {entries.map((item) => (
        <li key={item.id} className="st-memory-item">
          <div>
            <p>{item.text}</p>
            <ul className="st-memory-chips" aria-label="Topics">
              {item.topics.map((id) => {
                const topic = byId.get(id);
                return (
                  <li
                    className={`st-memory-chip${topic?.sensitive ? ' is-sensitive' : ''}`}
                    key={id}
                  >
                    {topic?.name ?? id}
                    {topic?.sensitive && <span className="visually-hidden"> (sensitive)</span>}
                  </li>
                );
              })}
            </ul>
            <small className="st-account-muted">
              {item.source} ·{' '}
              <time dateTime={item.createdAt}>{date.format(new Date(item.createdAt))}</time>
            </small>
          </div>
          <div className="st-memory-actions">
            <button
              className="st-ghost st-sm"
              type="button"
              onClick={() => setAction({ kind: 'edit', item })}
            >
              Edit
            </button>
            <button
              className="st-ghost st-sm st-memory-danger"
              type="button"
              onClick={() => setAction({ kind: 'delete', item })}
            >
              Delete
            </button>
          </div>
        </li>
      ))}
    </ul>
  );

  return (
    <>
      {memory.error && !memory.awaitingRevision && !action && (
        <MemoryRefreshNotice onRetry={memory.refresh} loaded />
      )}
      <p>
        Alex gets this list in every conversation. Conversations that are already open hear about a
        change when you next write there.
      </p>
      {switches && (
        <div className="st-settings-card st-memory-switches">
          <MemorySwitch
            label="Use memory"
            hint="Off means Alex stops using and suggesting memories. Your list is kept."
            checked={switches.enabled}
            disabled={savingSwitch}
            onChange={(enabled) => void changeSwitch({ enabled })}
          />
          <MemorySwitch
            label="Ask before saving"
            hint={`When on, Alex asks with a card before saving, changing or forgetting anything. When off, Alex saves on its own and tells you in the chat, with Undo for ${limits.undoSeconds} seconds. Something Alex reads could trick it into a save. It still asks when it’s unsure or once it has read a web page in the conversation.`}
            checked={switches.askFirst}
            disabled={savingSwitch}
            onChange={(askFirst) => void changeSwitch({ askFirst })}
          />
          {switchError && <p role="alert">{switchError}</p>}
        </div>
      )}

      <div className="st-settings-card st-memory-collection">
        {!memory.awaitingRevision && (
          <div className="st-memory-meter">
            <strong>Remembered · {number.format(count)}</strong>
            <div>
              {number.format(used.tokens)} of {number.format(used.limitTokens)} tokens (about{' '}
              {approximatePages(used.tokens)} of {approximatePages(used.limitTokens)} pages)
            </div>
            <meter
              className={`st-account-meter ${over ? 'is-over' : ''}`}
              aria-label="Memory use"
              max={Math.max(1, used.limitTokens)}
              value={Math.min(used.tokens, used.limitTokens)}
            />
            {over ? (
              <p className="st-memory-warning">
                Over the limit for your model. Delete or shorten some memories.
              </p>
            ) : (
              used.tokens >= used.limitTokens && <p className="st-memory-warning">{FULL}</p>
            )}
          </div>
        )}
        <div className="st-memory-controls">
          <div className="st-memory-chips" role="group" aria-label="Filter by topic">
            <button
              type="button"
              className="st-memory-chip"
              aria-pressed={topic === null}
              onClick={() => setTopic(null)}
            >
              All
            </button>
            {topics.map(({ id, name }) => (
              <button
                type="button"
                className="st-memory-chip"
                aria-pressed={topic === id}
                key={id}
                onClick={() => setTopic(id)}
              >
                {name}
              </button>
            ))}
          </div>
          <div className="st-memory-actions" role="group" aria-label="Memory order">
            <button
              type="button"
              className="st-ghost st-sm"
              aria-pressed={!newest}
              onClick={() => setNewest(false)}
            >
              By topic
            </button>
            <button
              type="button"
              className="st-ghost st-sm"
              aria-pressed={newest}
              onClick={() => setNewest(true)}
            >
              Newest first
            </button>
          </div>
        </div>
        {showSearch && (
          <input
            className="st-memory-search"
            type="search"
            aria-label="Search memories"
            placeholder="Search memories…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
        {memory.awaitingRevision ? (
          memory.error ? (
            <MemoryRefreshNotice onRetry={memory.refresh} />
          ) : (
            <p className="st-account-muted" role="status">
              Loading the latest memories…
            </p>
          )
        ) : items.length === 0 ? (
          <p className="st-account-muted">{count ? 'No matching memories.' : 'No memories yet.'}</p>
        ) : newest ? (
          rows(items)
        ) : (
          groups.map((group) => {
            const members = items.filter((item) => item.topics.includes(group.id));
            if (!members.length) return null;
            return (
              <section key={group.id} className="st-memory-group" aria-label={group.name}>
                <h3>{group.name}</h3>
                {rows(members)}
              </section>
            );
          })
        )}
        <button type="button" className="st-ghost st-sm" onClick={() => setAction({ kind: 'add' })}>
          Add a memory…
        </button>
      </div>

      <div className="st-settings-card st-settings-danger">
        <button
          type="button"
          className="st-danger st-sm"
          onClick={() => setAction({ kind: 'forget' })}
        >
          Forget everything…
        </button>
        <p className="st-account-muted">
          Your Mac’s backups, such as Time Machine, may keep older copies.
        </p>
      </div>
      <EnvironmentLimits environment={environment} limits={limits} />
      {action && (
        <MemoryDialog
          action={action}
          view={view}
          memory={memory}
          onClose={() => setAction((current) => (current === action ? null : current))}
        />
      )}
    </>
  );
}

function MemoryRefreshNotice({
  onRetry,
  loaded = false,
}: {
  onRetry: () => void;
  loaded?: boolean;
}) {
  return (
    <p className="st-account-muted" role="status">
      {loaded ? 'Couldn’t refresh memory.' : 'Couldn’t load your memories.'}{' '}
      <button className="st-ghost st-sm" type="button" onClick={onRetry}>
        Try again
      </button>
    </p>
  );
}

function MemorySwitch({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="st-memory-switch">
      <div>
        <label htmlFor={id}>{label}</label>
        <small className="st-account-muted" id={`${id}-hint`}>
          {hint}
        </small>
      </div>
      <div className="st-settings-switch">
        <input
          id={id}
          type="checkbox"
          role="switch"
          aria-describedby={`${id}-hint`}
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
      </div>
    </div>
  );
}

function EnvironmentLimits({
  environment,
  limits,
}: {
  environment: string[];
  limits: MemoryLimits;
}) {
  const fields = (Object.keys(limitLabels) as (keyof typeof limitLabels)[]).filter((field) =>
    environment.includes(field),
  );
  if (fields.length === 0) return null;
  return (
    <div className="st-settings-card">
      <h3>Memory limits</h3>
      <p className="st-account-muted">Set when Annex was started · read-only</p>
      <dl className="st-settings-details">
        {fields.map((field) => (
          <Fragment key={field}>
            <dt>{limitLabels[field]}</dt>
            <dd>{number.format(limits[field])}</dd>
          </Fragment>
        ))}
      </dl>
    </div>
  );
}

function refusalMessage(refused: RefusalCode, limits: MemoryLimits): string {
  switch (refused) {
    case 'memory_full':
    case 'still_too_full':
      return FULL;
    case 'looks_like_secret':
      return 'This looks like a password or key. Annex doesn’t save those.';
    case 'too_short':
      return `Use at least ${limits.itemMinChars} characters.`;
    case 'too_long':
      return `Use at most ${limits.itemMaxChars} characters.`;
    case 'already_saved':
      return 'That memory is already saved.';
    case 'unknown_topic':
      return 'Choose a topic from the list.';
    case 'memory_off':
      return 'Memory is off.';
    case 'unknown_memory':
    case 'no_longer_exists':
      return 'This memory no longer exists.';
    default:
      return FAILURE;
  }
}

function MemoryDialog({
  action,
  view,
  memory,
  onClose,
}: {
  action: MemoryAction;
  view: MemoryPageData;
  memory: MemoryPageState;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const item = 'item' in action ? action.item : undefined;
  const [text, setText] = useState(item?.text ?? '');
  const [topics, setTopics] = useState(item?.topics ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [targetMissing, setTargetMissing] = useState(false);
  const [rejectedRevision, setRejectedRevision] = useState<number>();
  const { limits } = view;
  const count = instructionsCharCount(text.trim());
  const waitingForCount =
    action.kind === 'forget' &&
    (memory.awaitingRevision || memory.error || rejectedRevision === view.revision);
  const currentItem =
    item !== undefined &&
    !memory.awaitingRevision &&
    view.items.some((saved) => saved.id === item.id && saved.version === item.version);
  const currentDelete = action.kind === 'delete' && currentItem;
  const unverifiedEdit = action.kind === 'edit' && (!currentItem || targetMissing || conflict);
  const closeUntouched =
    action.kind === 'edit' &&
    unverifiedEdit &&
    text === action.item.text &&
    topics.length === action.item.topics.length &&
    topics.every((topic, index) => topic === action.item.topics[index]);
  const saveAsNew = action.kind === 'edit' && targetMissing;
  useEffect(() => {
    const element = dialog.current;
    const restore = document.activeElement as HTMLElement | null;
    element?.showModal();
    element?.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => {
      element?.close();
      restore?.focus();
    };
  }, []);
  useEffect(() => {
    if (closeUntouched) onClose();
  }, [closeUntouched, onClose]);
  const editing = action.kind === 'add' || action.kind === 'edit';
  const valid =
    action.kind === 'delete'
      ? currentDelete
      : !editing ||
        (count >= limits.itemMinChars &&
          count <= limits.itemMaxChars &&
          topics.length >= 1 &&
          topics.length <= limits.maxTopics);
  const offerSaveAsNew = (memoryId: string) => {
    setTargetMissing(true);
    memory.updateItems((current) => current.items.filter(({ id }) => id !== memoryId));
    memory.refresh();
  };
  const save = async () => {
    if (busy || conflict || !valid || waitingForCount) return;
    setBusy(true);
    setError('');
    try {
      if (action.kind === 'forget') {
        await memoryApi.forgetAll(view.revision);
        memory.updateItems(() => []);
      } else {
        let change: PersonChange;
        if (action.kind === 'add' || saveAsNew) change = { kind: 'add', text, topics };
        else if (action.kind === 'edit') {
          change = {
            kind: 'change',
            text,
            topics,
            memoryId: action.item.id,
            expectedVersion: action.item.version,
          };
        } else
          change = {
            kind: 'forget',
            memoryId: action.item.id,
            expectedVersion: action.item.version,
          };
        const result = await memoryApi.apply(change);
        if ('conflict' in result) {
          if (change.kind === 'change' && !result.current) {
            offerSaveAsNew(change.memoryId);
            return;
          }
          setConflict(true);
          setError(result.current ? CHANGED : 'This memory no longer exists.');
          memory.refresh();
          return;
        }
        if ('refused' in result) {
          if (
            change.kind === 'change' &&
            (result.refused === 'unknown_memory' || result.refused === 'no_longer_exists')
          ) {
            offerSaveAsNew(change.memoryId);
            return;
          }
          setError(refusalMessage(result.refused, limits));
          if (result.refused === 'memory_full' || result.refused === 'still_too_full')
            memory.refresh();
          return;
        }
        if (change.kind === 'forget') {
          memory.updateItems((current) => current.items.filter(({ id }) => id !== change.memoryId));
        } else if (result.item) {
          const saved = result.item;
          // A newer snapshot can already include a subsequent edit or forget.
          memory.updateItems((current) =>
            current.revision > view.revision
              ? current.items
              : [...current.items.filter(({ id }) => id !== saved.id), saved],
          );
        }
      }
      memory.refresh();
      onClose();
    } catch (failure) {
      if (action.kind === 'forget' && failure instanceof ApiFailure && failure.status === 409) {
        setRejectedRevision(view.revision);
        memory.refresh();
        setError('The list changed. Review the updated count before confirming.');
      } else if (
        action.kind === 'edit' &&
        !saveAsNew &&
        failure instanceof ApiFailure &&
        failure.status === 404
      ) {
        offerSaveAsNew(action.item.id);
      } else setError(FAILURE);
    } finally {
      setBusy(false);
    }
  };

  const title = {
    add: 'Add a memory',
    edit: 'Edit memory',
    delete: 'Delete this memory?',
    forget: 'Forget everything?',
  }[action.kind];
  const submit = {
    add: 'Save',
    edit: 'Save',
    delete: 'Delete memory',
    forget: 'Forget everything',
  }[action.kind];
  let explanation: ReactNode;
  if (action.kind === 'delete') {
    explanation = currentDelete ? (
      <>
        Delete “{action.item.text}”? It’s erased from your memory list. Conversations already open
        are told when you next write there.
      </>
    ) : memory.awaitingRevision ? null : (
      CHANGED
    );
  } else if (action.kind === 'forget' && !waitingForCount) {
    const savedCount = view.items.length;
    explanation = (
      <>
        Erase{' '}
        {savedCount === 1 ? 'the one saved memory' : `all ${number.format(savedCount)} memories`}?
        This can’t be undone. Conversations already open are told when you next write there.
      </>
    );
  }

  if (closeUntouched) return null;

  return (
    <dialog
      ref={dialog}
      className="st-key-dialog st-memory-dialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={explanation ? `${id}-description` : undefined}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <h2 id={`${id}-title`}>{title}</h2>
      {explanation && (
        <p id={`${id}-description`} aria-live={action.kind === 'forget' ? 'polite' : undefined}>
          {explanation}
        </p>
      )}
      {memory.error ? (
        <MemoryRefreshNotice onRetry={memory.refresh} loaded={!memory.awaitingRevision} />
      ) : (
        waitingForCount && (
          <p className="st-account-muted" role="status">
            Checking the latest count…
          </p>
        )
      )}
      {unverifiedEdit && !conflict && (
        <p className="st-account-muted" role="status">
          {EDIT_UNVERIFIED}
        </p>
      )}
      {editing && (
        <>
          <label htmlFor={`${id}-text`}>Memory text</label>
          <textarea
            id={`${id}-text`}
            data-initial-focus
            rows={4}
            value={text}
            disabled={busy || conflict}
            onChange={(event) => setText(event.target.value)}
            aria-describedby={`${id}-length`}
          />
          <small id={`${id}-length`} className="st-account-muted">
            {number.format(count)} of {number.format(limits.itemMaxChars)} characters · minimum{' '}
            {number.format(limits.itemMinChars)}
          </small>
          <fieldset className="st-memory-topic-field" disabled={busy || conflict}>
            <legend>
              {limits.maxTopics === 1
                ? 'Choose one topic'
                : `Topics (choose 1–${limits.maxTopics})`}
            </legend>
            {view.topics.map(({ id: topicId, name, sensitive }) => (
              <label className="st-memory-topic-choice" key={topicId}>
                <input
                  type="checkbox"
                  checked={topics.includes(topicId)}
                  disabled={!topics.includes(topicId) && topics.length >= limits.maxTopics}
                  onChange={(event) =>
                    setTopics(
                      event.target.checked
                        ? [...topics, topicId]
                        : topics.filter((topic) => topic !== topicId),
                    )
                  }
                />
                {name}
                {sensitive && <small> · sensitive</small>}
              </label>
            ))}
          </fieldset>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="st-dialog-buttons">
        <button
          type="button"
          className="st-ghost"
          disabled={busy}
          data-initial-focus={editing ? undefined : true}
          onClick={onClose}
        >
          Cancel
        </button>
        <button
          type="button"
          className={`st-primary${editing ? '' : ' st-remove-data'}`}
          disabled={busy || conflict || !valid || waitingForCount}
          onClick={() => void save()}
        >
          {busy ? 'Working…' : saveAsNew ? 'Save as new' : submit}
        </button>
      </div>
    </dialog>
  );
}
