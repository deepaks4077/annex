import { versionLabel } from '../../version.ts';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  DEFAULT_MEMORY_LIMITS,
  INSTRUCTIONS_SECRET_MESSAGE,
  instructionsCharCount,
  instructionsTooLongMessage,
  type AppSettings,
} from '@alexagent/protocol';
import { ApiFailure } from '../../api.ts';
import { money } from '../../shared/format.ts';
import { requestSetup } from '../../state/setup-intent.ts';
import type { SettingsResponse } from '../../state/stores.ts';
import {
  keyError,
  maskedKey,
  serviceName,
  type KeyCard,
  type KeyTestResult,
  type KeyService,
  type SettingsSection,
} from './account-types.ts';
import type { PaperTheme } from './paper-theme.ts';
import { SidebarToggle } from './SidebarLayout.tsx';
import { RELEASE_LINKS } from '../../release-links.ts';
import { RemoveDataDialog } from './RemoveDataDialog.tsx';
import { Icon, type IconName } from './Icon.tsx';
import { MemoryPage } from './MemoryPage.tsx';
import { memoryModelWarning } from './memory-client.ts';
import type { MemoryPageState } from './use-memory.ts';

export type SettingsChange = {
  agentName?: string;
  yourName?: string;
  aboutYou?: string;
  howToWork?: string;
  defaultModel?: string;
  webSearch?: boolean;
  memory?: Partial<AppSettings['memory']>;
  budget?: { conversationCapUsd?: number; dailyCapUsd?: number };
};
export type SettingsModel = {
  id: string;
  label: string;
  tested: boolean;
  priceHint: string;
  contextWindow?: number | undefined;
};
export type SettingsScreenProps = {
  section: SettingsSection;
  modelSelection?: { selected: string; onSelect: (id: string) => Promise<void> };
  settings: SettingsResponse | undefined;
  memory?: MemoryPageState;
  userName: string;
  models: SettingsModel[];
  openrouter: KeyCard;
  tinyfish: KeyCard;
  version: string;
  locks: {
    agentName?: boolean;
    yourName?: boolean;
    conversationCapUsd?: boolean;
    dailyCapUsd?: boolean;
    defaultModel?: boolean;
    webSearch?: boolean;
  };
  computer: { state: string; diskBytes?: number | undefined };
  theme: PaperTheme;
  onTheme: (theme: PaperTheme) => void;
  onSave: (change: SettingsChange) => Promise<void>;
  onTest: (service: KeyService) => Promise<KeyTestResult> | Promise<void>;
  onRemove: (service: KeyService) => Promise<void>;
  onKey: (service: KeyService) => void;
  onPrivacy: () => void;
  onDone: () => void;
  onRemoveAll?: (() => Promise<void>) | undefined;
};
const sections: [SettingsSection, string, IconName][] = [
  ['ai', 'AI service', 'sparkle'],
  ['web', 'Web search', 'globe'],
  ['spending', 'Spending', 'coin'],
  ['assistant', 'Alex and you', 'chat'],
  ['memory', 'Memory', 'tray'],
  ['computer', 'Alex’s computer', 'laptop'],
  ['appearance', 'Appearance', 'sun'],
  ['about', 'About', 'info'],
];
export function SettingsScreen(props: SettingsScreenProps) {
  const checkingMemory = !!props.memory && !props.memory.view && !props.memory.error;
  const instructionsMaxChars =
    props.settings?.memoryLimits?.instructionsMaxChars ??
    DEFAULT_MEMORY_LIMITS.instructionsMaxChars;
  const root = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [removeOpen, setRemoveOpen] = useState(false);
  // The section in view, shown in the list on the left (follows clicks and scrolling).
  const [current, setCurrent] = useState<SettingsSection>(props.section);
  const [asked, setAsked] = useState<SettingsSection>(props.section);
  if (asked !== props.section) {
    setAsked(props.section);
    setCurrent(props.section);
  }
  useEffect(() => {
    root.current
      ?.querySelector<HTMLElement>(`#settings-${props.section}`)
      ?.scrollIntoView({ block: 'start' });
    root.current?.querySelector<HTMLElement>(`#settings-${props.section} h2`)?.focus();
  }, [props.section]);
  const perform = async (action: () => Promise<void>, success: string) => {
    setBusy(true);
    setNotice('');
    try {
      await action();
      setNotice(success);
    } catch {
      setNotice('Couldn’t save that change. Check the value and try again.');
    } finally {
      setBusy(false);
    }
  };
  const testService = async (service: KeyService) => {
    setBusy(true);
    setNotice('');
    try {
      const result = await props.onTest(service);
      setNotice(
        !result || result.ok
          ? `Connected.${result?.ok && result.creditUsd !== undefined ? ` This key has ${money(result.creditUsd)} left of its limit.` : ''}`
          : keyError(result.code, service),
      );
    } catch {
      setNotice(keyError('unreachable', service));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="st-settings-screen" ref={root}>
      <nav className="st-settings-nav" aria-label="Settings sections">
        <span className="st-settings-nav-title" aria-hidden>
          Settings
        </span>
        {sections.map(([id, label, icon]) => (
          <a
            key={id}
            href={`#settings-${id}`}
            aria-current={current === id ? 'location' : undefined}
            onClick={(event) => {
              // Conversation navigation owns the URL hash; section jumps must preserve it.
              event.preventDefault();
              setCurrent(id);
              root.current
                ?.querySelector<HTMLElement>(`#settings-${id}`)
                ?.scrollIntoView({ block: 'start' });
              root.current?.querySelector<HTMLElement>(`#settings-${id} h2`)?.focus();
            }}
          >
            <Icon name={icon} />
            {label}
          </a>
        ))}
      </nav>
      <div className="st-settings-main">
        <header className="st-header">
          <SidebarToggle />
          <h1 className="st-title">Settings</h1>
          <button className="st-ghost st-sm" onClick={props.onDone}>
            Done
          </button>
        </header>
        <div
          className="st-settings-content"
          onScroll={(event) => {
            const box = event.currentTarget;
            const top = box.getBoundingClientRect().top + 48;
            let seen: SettingsSection = 'ai';
            for (const [id] of sections) {
              const section = box.querySelector(`#settings-${id}`);
              if (section && section.getBoundingClientRect().top <= top) seen = id;
            }
            // At the very bottom, the last sections can't scroll to the top: pick the last one.
            if (box.scrollTop + box.clientHeight >= box.scrollHeight - 2)
              seen = sections[sections.length - 1]?.[0] ?? seen;
            setCurrent(seen);
          }}
        >
          {notice && (
            <p className="st-settings-notice" role="status">
              {notice}
            </p>
          )}
          <Section id="ai" title="AI service">
            <p className="st-account-muted">
              Alex thinks with AI models through OpenRouter. You use your own OpenRouter account and
              pay it directly. Alex only uses hosts that promise not to keep your conversations.
            </p>
            <ServiceCard
              service="openrouter"
              card={props.openrouter}
              busy={busy}
              onKey={props.onKey}
              onTest={(service) => void testService(service)}
              onRemove={(service) =>
                void perform(
                  () => props.onRemove(service),
                  'Key removed. Your conversations are kept.',
                )
              }
            />
            <div className="st-settings-card">
              <h3>{props.modelSelection ? 'Model for this conversation' : 'Default model'}</h3>
              <label className="st-settings-field">
                Choose another model…
                <input
                  type="search"
                  placeholder="Search models"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <p className="st-account-muted">
                Only models that can see pictures, use tools, and have a private host are listed.
              </p>
              {checkingMemory && (
                <p className="st-account-muted" role="status">
                  Checking which memories fit…
                </p>
              )}
              {props.memory?.error && (
                <p className="st-account-muted" role="status">
                  Couldn’t check which memories fit.
                </p>
              )}
              <div className="st-settings-models">
                {props.models
                  .filter((model) =>
                    `${model.label} ${model.id}`.toLowerCase().includes(query.toLowerCase()),
                  )
                  .map((model) => {
                    const warning = memoryModelWarning(props.memory?.view, model);
                    return (
                      <label className="st-settings-model" key={model.id}>
                        <input
                          type="radio"
                          name="default-model"
                          value={model.id}
                          checked={
                            (props.modelSelection?.selected ?? props.settings?.defaultModel) ===
                            model.id
                          }
                          disabled={
                            busy ||
                            checkingMemory ||
                            (!props.modelSelection && props.locks.defaultModel)
                          }
                          onChange={() =>
                            void perform(
                              () =>
                                props.modelSelection
                                  ? props.modelSelection.onSelect(model.id)
                                  : props.onSave({ defaultModel: model.id }),
                              'Default model saved.',
                            )
                          }
                        />
                        <span>
                          <strong>{model.label}</strong>
                          <small>
                            {model.tested ? 'Tested with Alex' : 'Not yet tested with Alex'}
                          </small>
                          {warning && <small className="st-memory-warning">{warning}</small>}
                        </span>
                        <small>{model.priceHint}</small>
                      </label>
                    );
                  })}
              </div>
              {!props.models.length && (
                <p className="st-account-muted">Connect OpenRouter to choose a model.</p>
              )}
              {props.locks.defaultModel && <EnvironmentNotice />}
            </div>
          </Section>
          <Section id="web" title="Web search">
            <p className="st-account-muted">
              Alex can search the web and read the short results. It can’t open web pages or
              download files.
            </p>
            <ServiceCard
              service="tinyfish"
              card={props.tinyfish}
              busy={busy}
              onKey={props.onKey}
              onTest={(service) => void testService(service)}
              onRemove={(service) =>
                void perform(() => props.onRemove(service), 'Web search key removed.')
              }
            />
            <label className="st-settings-switch">
              <input
                type="checkbox"
                checked={Boolean(props.settings?.webSearch)}
                disabled={busy || !props.tinyfish.last4 || props.locks.webSearch}
                onChange={(event) =>
                  void perform(
                    () => props.onSave({ webSearch: event.target.checked }),
                    'Web search saved.',
                  )
                }
              />
              Web search {props.settings?.webSearch ? 'on' : 'off'}
            </label>
            {!props.tinyfish.last4 && (
              <p className="st-account-muted">
                Off: no TinyFish key, so Alex can’t search the web.
              </p>
            )}
            {props.locks.webSearch && <EnvironmentNotice />}
          </Section>
          <Section id="spending" title="Spending">
            <p className="st-account-muted">
              Alex stops before going over these limits. Spending is counted across models.
            </p>
            {props.settings && (
              <div className="st-settings-card">
                <p>
                  Today{' '}
                  <strong>
                    {money(props.settings.budget.todayUsd)} of{' '}
                    {money(props.settings.budget.dailyCapUsd)}
                  </strong>
                </p>
                <meter
                  className="st-account-meter"
                  min={0}
                  max={Math.max(props.settings.budget.dailyCapUsd, 0.01)}
                  value={props.settings.budget.todayUsd}
                  aria-label="Today's spending"
                />
                <div className="st-settings-columns">
                  <SavedField
                    key={`conversation-${props.settings.budget.conversationCapUsd}`}
                    label="Per conversation ($)"
                    value={String(props.settings.budget.conversationCapUsd)}
                    type="number"
                    locked={props.locks.conversationCapUsd}
                    busy={busy}
                    onSave={(value) =>
                      perform(
                        () => props.onSave({ budget: { conversationCapUsd: Number(value) } }),
                        'Conversation limit saved.',
                      )
                    }
                  />
                  <SavedField
                    key={`daily-${props.settings.budget.dailyCapUsd}`}
                    label="Per day ($)"
                    value={String(props.settings.budget.dailyCapUsd)}
                    type="number"
                    locked={props.locks.dailyCapUsd}
                    busy={busy}
                    onSave={(value) =>
                      perform(
                        () => props.onSave({ budget: { dailyCapUsd: Number(value) } }),
                        'Daily limit saved.',
                      )
                    }
                  />
                </div>
                <p className="st-account-muted">
                  Tip: also set a credit limit on your key at OpenRouter, as a second safety net.{' '}
                  <a href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer">
                    Set a key limit ↗
                  </a>
                </p>
              </div>
            )}
          </Section>
          <Section id="assistant" title="Alex and you">
            <div className="st-settings-card">
              <SavedField
                key={props.settings?.agentName}
                label="Assistant’s name"
                value={props.settings?.agentName ?? 'Alex'}
                locked={props.locks.agentName}
                busy={busy}
                onSave={(value) =>
                  perform(
                    () => props.onSave({ agentName: value.trim() }),
                    'Assistant’s name saved.',
                  )
                }
              />
              <p className="st-account-muted">
                1–40 letters, digits, spaces, periods, apostrophes, or hyphens.
              </p>
              <SavedField
                key={`you-${props.userName}`}
                label="Your name (optional)"
                value={props.userName}
                busy={busy}
                locked={props.locks.yourName}
                optional
                onSave={(value) =>
                  perform(() => props.onSave({ yourName: value.trim() }), 'Your name saved.')
                }
              />
              <p className="st-account-muted">
                Your name is shown only in Annex on this Mac. It isn’t sent to the AI.
              </p>
            </div>
            {props.settings && (
              <div className="st-settings-card">
                <InstructionsField
                  label="About you"
                  value={props.settings.aboutYou ?? ''}
                  maxChars={instructionsMaxChars}
                  onSave={(aboutYou) => props.onSave({ aboutYou })}
                />
                <InstructionsField
                  label="How Alex should work for you"
                  value={props.settings.howToWork ?? ''}
                  maxChars={instructionsMaxChars}
                  onSave={(howToWork) => props.onSave({ howToWork })}
                />
                {props.settings.memoryLimitsSetByEnvironment?.includes('instructionsMaxChars') && (
                  <p className="st-account-muted">Set when Annex was started</p>
                )}
                <p className="st-account-muted">
                  Alex reads these in every conversation, from your next message. They can't switch
                  off its safety rules.
                </p>
                <p className="st-account-muted">
                  Changes apply from your next message. Earlier messages in a conversation aren't
                  rewritten.
                </p>
              </div>
            )}
          </Section>
          <Section id="memory" title="Memory">
            {props.memory && (
              <MemoryPage
                memory={props.memory}
                environment={props.settings?.memoryLimitsSetByEnvironment ?? []}
                switches={props.settings?.memory}
                onSwitch={(memory) => props.onSave({ memory })}
              />
            )}
          </Section>
          <Section id="computer" title="Alex’s computer">
            <div className="st-settings-card">
              <dl className="st-settings-details">
                <dt>State</dt>
                <dd>{props.computer.state}</dd>
                <dt>Disk used by all conversations</dt>
                <dd>
                  {props.computer.diskBytes === undefined
                    ? 'Not available yet'
                    : `${(props.computer.diskBytes / 1_000_000_000).toFixed(2)} GB`}
                </dd>
              </dl>
              <button className="st-ghost st-sm" onClick={() => requestSetup('sandbox')}>
                Prepare again
              </button>
              <p className="st-account-muted">
                If Alex’s computer stopped working after an update.
              </p>
            </div>
          </Section>
          <Section id="appearance" title="Appearance">
            <div className="st-settings-card st-settings-themes">
              {(['system', 'light', 'dark'] as const).map((theme) => (
                <label key={theme}>
                  <input
                    type="radio"
                    name="appearance"
                    checked={props.theme === theme}
                    onChange={() => props.onTheme(theme)}
                  />
                  {theme.charAt(0).toUpperCase() + theme.slice(1)}
                </label>
              ))}
            </div>
          </Section>
          <Section id="about" title="About">
            <div className="st-settings-card">
              <dl className="st-settings-details">
                <dt>Version</dt>
                <dd>
                  {versionLabel(props.version)}
                  {RELEASE_LINKS.releases && (
                    <>
                      {' '}
                      ·{' '}
                      <a href={RELEASE_LINKS.releases} target="_blank" rel="noreferrer">
                        Release notes on GitHub ↗
                      </a>
                    </>
                  )}
                </dd>
                <dt>Help</dt>
                <dd>
                  {RELEASE_LINKS.help ? (
                    <a href={RELEASE_LINKS.help} target="_blank" rel="noreferrer">
                      Get help on GitHub ↗
                    </a>
                  ) : (
                    'On GitHub (link added at release)'
                  )}
                  <small>Replies may be slow.</small>
                </dd>
                <dt>Licence</dt>
                <dd>Apache 2.0</dd>
                <dt>Setup</dt>
                <dd>
                  <button className="st-ghost st-sm" onClick={() => requestSetup('start')}>
                    Run setup again
                  </button>
                  <small>Keeps your conversations.</small>
                </dd>
                <dt>Privacy</dt>
                <dd>
                  <button className="st-ghost st-sm" onClick={props.onPrivacy}>
                    What Annex stores, and what it sends
                  </button>
                </dd>
              </dl>
              <p className="st-account-muted">
                Annex never checks for updates. Compare this version with the GitHub release.
              </p>
            </div>
            <div className="st-settings-card st-settings-danger">
              <h3>Remove all Annex data</h3>
              <p className="st-account-muted">
                Deletes conversations, Alex’s computers, folder copies, and saved keys. Your own
                folders aren’t touched.
              </p>
              <button
                className="st-danger st-sm"
                disabled={!props.onRemoveAll}
                onClick={() => setRemoveOpen(true)}
              >
                Remove all data…
              </button>
            </div>
          </Section>
        </div>
      </div>
      {removeOpen && props.onRemoveAll && (
        <RemoveDataDialog onClose={() => setRemoveOpen(false)} onRemove={props.onRemoveAll} />
      )}
    </div>
  );
}
function Section({
  id,
  title,
  children,
}: {
  id: SettingsSection;
  title: string;
  children: ReactNode;
}) {
  return (
    <section id={`settings-${id}`} className="st-settings-section">
      <h2 tabIndex={-1}>{title}</h2>
      {children}
    </section>
  );
}
function EnvironmentNotice() {
  return <p className="st-account-muted">Set when Annex was started · read-only</p>;
}
function SavedField({
  label,
  value,
  onSave,
  busy,
  locked,
  type = 'text',
  optional = false,
}: {
  label: string;
  value: string;
  onSave: (value: string) => Promise<void>;
  busy: boolean;
  locked?: boolean | undefined;
  type?: 'text' | 'number';
  optional?: boolean;
}) {
  const [draft, setDraft] = useState(value);
  return (
    <form
      className="st-settings-field"
      onSubmit={(event) => {
        event.preventDefault();
        void onSave(draft);
      }}
    >
      <label>
        {label}
        <input
          type={type}
          value={draft}
          disabled={busy || locked}
          onChange={(event) => setDraft(event.target.value)}
          required={!optional}
          min={type === 'number' ? '0.01' : undefined}
          max={type === 'number' ? '1000' : undefined}
          step={type === 'number' ? '0.01' : undefined}
          maxLength={type === 'text' ? 40 : undefined}
        />
      </label>
      {locked ? (
        <EnvironmentNotice />
      ) : (
        <button className="st-ghost st-sm" type="submit" disabled={busy || draft === value}>
          Save
        </button>
      )}
    </form>
  );
}
function InstructionsField({
  label,
  value,
  maxChars,
  onSave,
}: {
  label: string;
  value: string;
  maxChars: number;
  onSave: (value: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const textarea = useRef<HTMLTextAreaElement>(null);
  const counterId = useId();
  const text = draft ?? value;
  const trimmed = text.trim();
  const count = instructionsCharCount(trimmed);
  const tooLong = count > maxChars;
  const tooLongMessage = instructionsTooLongMessage(maxChars);

  const save = async () => {
    if (saving || tooLong || trimmed === value) return;
    // Move focus before Save is disabled and keep the textarea mounted on refresh.
    textarea.current?.focus();
    setSaving(true);
    setError('');
    try {
      await onSave(trimmed);
      setDraft(undefined);
    } catch (cause) {
      setError(
        cause instanceof ApiFailure &&
          cause.status === 422 &&
          cause.code === 'refused' &&
          (cause.message === INSTRUCTIONS_SECRET_MESSAGE || cause.message === tooLongMessage)
          ? cause.message
          : 'Couldn’t save that change. Check the value and try again.',
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="st-settings-field"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label style={{ flexBasis: '100%' }}>
        {label}
        <textarea
          ref={textarea}
          rows={4}
          value={text}
          readOnly={saving}
          aria-invalid={tooLong || Boolean(error)}
          aria-describedby={counterId}
          onChange={(event) => {
            setDraft(event.target.value);
            setError('');
          }}
          style={{
            width: '100%',
            resize: 'vertical',
            padding: '8px 10px',
            border: '1px solid var(--line-strong)',
            borderRadius: '8px',
            background: 'var(--card)',
            color: 'var(--text)',
            font: 'inherit',
            fontSize: '13.5px',
            fontWeight: 400,
          }}
        />
      </label>
      <small id={counterId} className={tooLong ? 'st-account-danger' : 'st-account-muted'}>
        {count.toLocaleString('en-US')} of {maxChars.toLocaleString('en-US')}
      </small>
      <button
        className="st-ghost st-sm"
        type="submit"
        disabled={saving || trimmed === value}
        style={{ marginInlineStart: 'auto' }}
      >
        Save
      </button>
      {(tooLong || error) && (
        <small className="st-account-danger" role="alert" style={{ flexBasis: '100%' }}>
          {tooLong ? tooLongMessage : error}
        </small>
      )}
    </form>
  );
}
function ServiceCard({
  service,
  card,
  busy,
  onKey,
  onTest,
  onRemove,
}: {
  service: KeyService;
  card: KeyCard;
  busy: boolean;
  onKey: (service: KeyService) => void;
  onTest: (service: KeyService) => void;
  onRemove: (service: KeyService) => void;
}) {
  const [removing, setRemoving] = useState(false);
  return (
    <div className="st-settings-card st-settings-service">
      <span className="st-settings-logo" aria-hidden>
        {service === 'openrouter' ? 'OR' : 'TF'}
      </span>
      <div>
        <h3>
          {serviceName(service)}{' '}
          <small
            className={card.status === 'connected' ? 'st-account-success' : 'st-account-warning'}
          >
            {card.status === 'connected'
              ? 'Connected'
              : card.status === 'key-refused'
                ? 'Key refused'
                : card.status === 'no-credit'
                  ? 'No credit left'
                  : 'Not connected'}
          </small>
        </h3>
        <p className="st-account-muted">
          {card.last4 ? `Key ${maskedKey(card.last4)}` : 'No key yet'}
          {card.testedAt ? ` · tested ${new Date(card.testedAt).toLocaleString()}` : ''}
          {card.creditUsd === undefined ? '' : ` · ${money(card.creditUsd)} left of key limit`}
          {service === 'openrouter' ? ' · private hosts only' : ''}
        </p>
      </div>
      <div className="st-account-actions">
        {card.last4 && (
          <button className="st-ghost st-sm" disabled={busy} onClick={() => onTest(service)}>
            Test again
          </button>
        )}
        <button
          className="st-ghost st-sm"
          disabled={busy || card.setByEnvironment}
          onClick={() => onKey(service)}
        >
          {card.last4 ? 'Replace key' : 'Add key…'}
        </button>
        {card.last4 && (
          <button
            className={`st-sm ${removing ? 'st-danger' : 'st-quiet st-account-danger'}`}
            disabled={busy || card.setByEnvironment}
            onClick={() => {
              if (removing) {
                onRemove(service);
                setRemoving(false);
              } else setRemoving(true);
            }}
          >
            {removing ? 'Confirm remove' : 'Remove'}
          </button>
        )}
      </div>
      {card.setByEnvironment && <EnvironmentNotice />}
      {removing && (
        <p className="st-account-muted">
          Removes the key from the Keychain. Your conversations are kept.{' '}
          <button className="st-quiet st-sm" onClick={() => setRemoving(false)}>
            Cancel
          </button>
        </p>
      )}
    </div>
  );
}
