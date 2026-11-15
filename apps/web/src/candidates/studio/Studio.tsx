/**
 * Studio. Two columns (Q1a): conversation list on the left, chat on the right.
 * Calm and familiar; your messages in bubbles, the agent's answers as plain text.
 */
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { type ModelInfo, type AppSettings, type ConversationSummary } from '@alexagent/protocol';
import { approvalFollowUp, failureText } from '../../state/conversation-state.ts';
import { conversationStore } from '../../state/stores.ts';
import {
  actions,
  useConversation,
  useConversationList,
  useSettings,
  useUnauthorized,
} from '../../state/hooks.ts';
import { money } from '../../shared/format.ts';
import { useSelectedId } from '../../state/navigation.ts';
import { Composer } from '../../shared/Composer.tsx';
import { EditableTitle } from '../../shared/EditableTitle.tsx';
import { relativeTime } from '../../shared/format.ts';
import { Markdown } from '../../shared/Markdown.tsx';
import { useConfirm } from '../../shared/useConfirm.ts';
import { useStickToBottom } from '../../shared/useStickToBottom.ts';
import { FolderChip, FolderPanel } from './FolderPanel.tsx';
import { SandboxChip } from './SandboxChip.tsx';
import { AccountMenu } from './AccountMenu.tsx';
import { KeyDialog } from './KeyDialog.tsx';
import { ModelDialog } from './ModelDialog.tsx';
import { SettingsScreen } from './SettingsScreen.tsx';
import { PrivacyScreen } from './PrivacyScreen.tsx';
import { accountApi, keyActions } from './account-client.ts';
import { useAccount } from './use-account.ts';
import { type KeyService, type KeyCard, type SettingsSection } from './account-types.ts';
import { listStore, settingsStore } from '../../state/stores.ts';
import { dataRemovalState } from '../../state/data-removal.ts';
import { SidebarLayout, SidebarToggle } from './SidebarLayout.tsx';
import './studio.css';
import { ApprovalCard } from './ApprovalCard.tsx';
import { ActivityLine } from './ActivityLine.tsx';
import { groupActivity, type ActivityEntry, type ActivityTimelineEntry } from './activity.ts';
import { filterConversations, groupConversations } from './conversation-list.ts';
import { usePaperTheme } from './paper-theme.ts';
import { STARTER_IDEAS } from '../../setup/flow.ts';
import { setupGate, useSetupGate } from '../../setup/gate.ts';
import { needsProvider, NO_PROVIDER_TEXT, SetupBanners } from '../../setup/Banners.tsx';
import type { SetupState } from '../../setup/contract.ts';
import './account.css';

export function Studio() {
  const list = useConversationList();
  const [selected, select] = useSelectedId();
  const current = list.conversations.find((c) => c.id === selected);
  const newConversation = async () => {
    select((await actions.create()).id);
    setScreen(null);
  };
  const unauthorized = useUnauthorized();
  // Settings (with today's spending) are fetched, not pushed: refetch when any cost changes.
  const settings = useSettings(list.conversations.reduce((sum, c) => sum + (c.spentUsd ?? 0), 0));
  const { theme, chooseTheme } = usePaperTheme();
  const account = useAccount(
    settings,
    list.conversations.map((c) => `${c.id}:${c.status}:${c.spentUsd ?? 0}`).join('|'),
  );
  const [screen, setScreen] = useState<
    { kind: 'settings'; section: SettingsSection; request: number } | { kind: 'privacy' } | null
  >(null);
  const [keyService, setKeyService] = useState<KeyService | null>(null);
  const [modelConversation, setModelConversation] = useState<{ id: string; model: string } | null>(
    null,
  );
  const returnFocus = useRef<HTMLElement | null>(null);
  const privacyReturn = useRef<typeof screen>(null);
  const openSettings = (section: SettingsSection) => {
    returnFocus.current = document.activeElement as HTMLElement | null;
    setScreen((previous) => ({
      kind: 'settings',
      section,
      request: previous?.kind === 'settings' ? previous.request + 1 : 0,
    }));
    void account.refresh();
    void account.readModels();
  };
  const closeScreen = () => {
    setScreen(null);
    setModelConversation(null);
    requestAnimationFrame(() => {
      if (returnFocus.current?.isConnected) returnFocus.current.focus();
      else document.querySelector<HTMLButtonElement>('.st-sidebar-toggle')?.focus();
    });
  };
  const openPrivacy = () => {
    returnFocus.current = document.activeElement as HTMLElement | null;
    privacyReturn.current = screen;
    setScreen({ kind: 'privacy' });
  };
  const onSettingsShortcut = useEffectEvent(openSettings);
  useEffect(
    () =>
      setupGate.registerOpenSettings((section) => {
        onSettingsShortcut(
          section === 'ai-service' ? 'ai' : section === 'web-search' ? 'web' : 'computer',
        );
      }),
    [],
  );
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key === ',') {
        event.preventDefault();
        if (!keyService) onSettingsShortcut('ai');
      } else if (event.key === 'Escape' && screen && !keyService) {
        event.preventDefault();
        closeScreen();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [screen, keyService]);
  const [query, setQuery] = useState('');
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const groups = groupConversations(filterConversations(list.conversations, query), now);
  const agentName = settings?.agentName ?? 'Alex';
  const setupStatus = useSetupGate().status;
  // After setup: open the first conversation, with the starter idea if one was picked (step 8).
  useEffect(() => {
    const starter = setupGate.takeStarter();
    if (!starter) return;
    void actions.create().then((c) => {
      select(c.id);
      if (starter.text && !needsProvider(setupGate.get().status))
        conversationStore(c.id).send(starter.text);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (unauthorized)
    return (
      <div className="ui-studio" data-theme={theme}>
        <div className="st-welcome st-locked">
          <h2>Annex is running</h2>
          <p>
            To open it, run <code>bun run open</code> in Terminal, in Annex&rsquo;s folder.
          </p>
        </div>
      </div>
    );

  return (
    <SidebarLayout
      theme={theme}
      sidebar={(closeOverlay) => (
        <>
          <div className="st-brand">
            <span className="st-logo" aria-hidden>
              {agentName.charAt(0)}
            </span>
            Annex
          </div>
          <button
            type="button"
            className="st-new"
            onClick={() => {
              closeOverlay();
              void newConversation();
            }}
          >
            + New conversation
          </button>
          <label className="st-search">
            <span aria-hidden>⌕</span>
            <input
              type="search"
              aria-label="Search conversations"
              placeholder="Search conversations"
              aria-keyshortcuts="Meta+K Control+K"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setQuery('');
              }}
            />
            <kbd aria-hidden>⌘K</kbd>
          </label>
          <nav className="st-list" aria-label="Conversations">
            {groups.map((group) => (
              <section key={group.label} aria-label={group.label}>
                <h2 className="st-list-group">{group.label}</h2>
                {group.conversations.map((c) => (
                  <ListRow
                    key={c.id}
                    c={c}
                    active={c.id === selected}
                    onOpen={() => {
                      select(c.id);
                      setScreen(null);
                      closeOverlay();
                    }}
                  />
                ))}
              </section>
            ))}
            {list.ready && groups.length === 0 && (
              <p className="st-empty-list">
                {query ? 'No matching conversations.' : 'No conversations yet.'}
              </p>
            )}
          </nav>
          <div className="st-sidebar-footer">
            <AccountMenu
              name={settings?.yourName ?? ''}
              openrouter={account.openrouter}
              tinyfish={account.tinyfish}
              settings={settings}
              modelName={
                account.models.find((model) => model.id === settings?.defaultModel)?.label ??
                settings?.defaultModel ??
                'Not connected'
              }
              version={settings?.version ?? '…'}
              theme={theme}
              onTheme={chooseTheme}
              onKey={setKeyService}
              onSettings={(section) => {
                closeOverlay();
                openSettings(section);
              }}
              onPrivacy={() => {
                closeOverlay();
                openPrivacy();
              }}
            />
          </div>
          {!list.online && list.ready && <div className="st-offline">Reconnecting…</div>}
        </>
      )}
    >
      <main className="st-main">
        {screen?.kind === 'privacy' ? (
          <PrivacyScreen
            onDone={() => {
              if (privacyReturn.current) setScreen(privacyReturn.current);
              else closeScreen();
            }}
          />
        ) : screen?.kind === 'settings' ? (
          <>
            {account.error && (
              <div className="st-banner" role="status">
                {account.error}
              </div>
            )}
            <SettingsScreen
              key={screen.request}
              section={screen.section}
              {...(modelConversation
                ? {
                    modelSelection: {
                      selected: modelConversation.model,
                      onSelect: (id: string) =>
                        actions.setModel(modelConversation.id, id).then(() => {
                          setModelConversation(null);
                          closeScreen();
                        }),
                    },
                  }
                : {})}
              settings={settings}
              userName={settings?.yourName ?? ''}
              models={account.models.map((model) => ({
                id: model.id,
                label: model.label,
                tested: model.tested,
                priceHint: model.priceHint
                  ? `About ${money(model.priceHint.perAnswerUsd)} per answer · about ${model.priceHint.answersPerFiveUsd} answers for $5`
                  : 'Price unavailable',
              }))}
              openrouter={account.openrouter}
              tinyfish={account.tinyfish}
              version={settings?.version ?? '…'}
              locks={Object.fromEntries(
                settings?.setByEnvironment.map((field) => [field, true]) ?? [],
              )}
              computer={{
                state: account.setup?.sandbox.state ?? 'Checking…',
                diskBytes:
                  account.setup?.sandbox.totals.diskUsedGb == null
                    ? undefined
                    : account.setup.sandbox.totals.diskUsedGb * 1_000_000_000,
              }}
              theme={theme}
              onTheme={chooseTheme}
              onSave={async (change) => {
                await accountApi.update(change);
                await account.refresh();
              }}
              onKey={setKeyService}
              onRemove={async (service) => {
                await accountApi.remove(service);
                await settingsStore.refresh();
                await account.refresh();
              }}
              onTest={async (service) => {
                const result = await keyActions.test(service);
                await account.refresh();
                return result;
              }}
              onPrivacy={openPrivacy}
              onDone={closeScreen}
              onRemoveAll={async () => {
                await accountApi.removeAll();
                listStore.stop();
                dataRemovalState.complete();
              }}
            />
          </>
        ) : current ? (
          <Chat
            key={current.id}
            c={current}
            settings={settings}
            models={account.models}
            setupStatus={setupStatus}
            provider={account.openrouter}
            onKey={() => setKeyService('openrouter')}
            onDeleted={() => select(null)}
            onModels={() => {
              setModelConversation({ id: current.id, model: current.model });
              void account.readModels();
            }}
          />
        ) : (
          <Welcome
            agentName={agentName}
            setupStatus={setupStatus}
            real={account.openrouter.status === 'connected'}

            onNew={() => void newConversation()}
          />
        )}
        {modelConversation && !screen && (
          <ModelDialog
            selected={modelConversation.model}
            models={account.models
              .filter((m) =>
                [
                  settings?.defaultModel,
                  modelConversation.model,
                  ...list.conversations.map((c) => c.model).slice(0, 3),
                ].includes(m.id),
              )
              .slice(0, 5)}
            onSelect={(id) => actions.setModel(modelConversation.id, id)}
            onMore={() => openSettings('ai')}
            onClose={() => setModelConversation(null)}
          />
        )}
        {keyService && (
          <KeyDialog
            key={keyService}
            service={keyService}
            card={keyService === 'openrouter' ? account.openrouter : account.tinyfish}
            actions={keyActions}
            onClose={() => setKeyService(null)}
            onSaved={() => {
              void account.refresh();
              void settingsStore.refresh();
            }}
          />
        )}
      </main>
    </SidebarLayout>
  );
}

function ListRow({
  c,
  active,
  onOpen,
}: {
  c: ConversationSummary;
  active: boolean;
  onOpen: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const del = useConfirm(() => void actions.remove(c.id));
  return (
    <div className={`st-row ${active ? 'is-active' : ''}`}>
      {renaming ? (
        <EditableTitle
          id={c.id}
          title={c.title}
          editing
          className="st-row-rename"
          onDone={() => setRenaming(false)}
        />
      ) : (
        <button
          type="button"
          className="st-row-main"
          onClick={onOpen}
          onDoubleClick={() => setRenaming(true)}
          aria-current={active}
        >
          <span className="st-row-title">
            <StatusDot status={c.status} />
            {c.needsApproval && (
              <span className="st-needs-you" title="Needs you">
                <span className="visually-hidden">Needs you</span>
              </span>
            )}
            {c.title}
          </span>
          <span className="st-row-preview">{c.preview ?? 'No messages yet'}</span>
          <span className="st-row-time">{relativeTime(c.lastActiveAt)}</span>
        </button>
      )}
      <div className="st-row-tools">
        <button type="button" title="Rename" onClick={() => setRenaming(true)}>
          ✎
        </button>
        <button
          type="button"
          title="Delete"
          className={del.armed ? 'is-armed' : ''}
          onClick={del.press}
        >
          {del.armed ? 'Delete?' : '🗑'}
        </button>
      </div>
    </div>
  );
}

function StatusDot({ status }: { status: ConversationSummary['status'] }) {
  if (status === 'idle') return null;
  return (
    <span
      className={`st-dot st-dot-${status}`}
      title={status === 'working' ? 'Working' : "Can't open"}
    >
      <span className="visually-hidden">{status === 'working' ? 'Working: ' : "Can't open: "}</span>
    </span>
  );
}

function Welcome({
  onNew,
  real,
  agentName,
  setupStatus,
}: {
  onNew: () => void;
  real: boolean;
  agentName: string;
  setupStatus: SetupState | undefined;
}) {
  return (
    <div className="st-welcome-shell">
      <header className="st-header">
        <SidebarToggle />
      </header>
      <SetupBanners status={setupStatus} agentName={agentName} />
      <div className="st-welcome">
        <h1>What should {agentName} work on?</h1>
        <p>
          {real
            ? 'Start a conversation. Answers come from your chosen OpenRouter model, on private hosts only.'
            : 'Connect an AI service to start chatting: use the account menu at the bottom left.'}
        </p>
        <button type="button" className="st-primary" onClick={onNew}>
          Start a conversation
        </button>
      </div>
    </div>
  );
}

function Chat({
  c,
  settings,
  setupStatus,
  onDeleted,
  models,
  provider,
  onKey,
  onModels,
}: {
  c: ConversationSummary;
  settings: AppSettings | undefined;
  setupStatus: SetupState | undefined;
  onDeleted: () => void;
  models: readonly ModelInfo[];
  provider: KeyCard;
  onKey: () => void;
  onModels: () => void;
}) {
  const noProvider = !setupStatus || needsProvider(setupStatus);
  const { state, entries, send, stop, retry, discard } = useConversation(c.id);
  const scrollRef = useStickToBottom<HTMLDivElement>(entries);
  const del = useConfirm(() => {
    void actions.remove(c.id);
    onDeleted();
  });
  const failure = failureText(state.live);
  const running = state.live.running;
  const modelUnavailable = Boolean(settings && !settings.models.includes(c.model));
  const agentName = settings?.agentName ?? 'Alex';
  const modelName = models.find((model) => model.id === c.model)?.label ?? c.model;
  const grouped = groupActivity(entries);
  const status = state.approvals.length
    ? `${agentName} is waiting for your approval`
    : state.live.steps.some((step) => step.status === 'running')
      ? `${agentName} is working in its computer…`
      : running
        ? `${agentName} is writing…`
        : '';

  return (
    <div className="st-chat">
      <header className="st-header">
        <SidebarToggle />
        <EditableTitle id={c.id} title={c.title} className="st-title" />
        <div className="st-header-tools">
          {c.folder && <FolderChip folder={c.folder} />}
          <SandboxChip
            id={c.id}
            sandbox={state.sandbox}
            stepRunning={state.live.steps.some((step) => step.status === 'running')}
          />
          {settings && (
            <span
              className="st-spend"
              title={`Spending limits: ${money(settings.budget.conversationCapUsd)} per conversation, ${money(settings.budget.dailyCapUsd)} per day`}
            >
              {money(c.spentUsd ?? 0)} of {money(settings.budget.conversationCapUsd)}
            </span>
          )}
          {/* Only when there's a choice: with the real model, it's the one offered (Q1). */}
          {(settings?.models.length ?? 0) > 1 && (
            <button
              type="button"
              className="st-ghost"
              aria-label={`Model: ${modelName}`}
              aria-haspopup="dialog"
              disabled={running}
              title={running ? 'Change the model after this answer' : 'Choose a model'}
              onClick={onModels}
            >
              {modelName} <span aria-hidden>⌄</span>
            </button>
          )}
          <HeaderMenu>
            <button
              type="button"
              className={`st-ghost ${del.armed ? 'is-armed' : ''}`}
              onClick={del.press}
            >
              {del.armed ? 'Click again to delete' : 'Delete'}
            </button>
          </HeaderMenu>
        </div>
      </header>
      <SetupBanners
        status={setupStatus}
        agentName={agentName}
        provider={provider}
        onKey={provider.last4 ? onKey : undefined}
      />
      <FolderPanel c={c} running={running} lastCheckpoint={state.lastCheckpoint} />
      {modelUnavailable && settings && (
        <div className="st-banner" role="status">
          This conversation’s model is no longer available.{' '}
          <button
            className="st-ghost"
            disabled={running}
            onClick={() => void actions.setModel(c.id, settings.defaultModel)}
          >
            Use the default model
          </button>
        </div>
      )}

      {state.connection === 'reconnecting' && (
        <div className="st-banner">Reconnecting… your conversation is safe.</div>
      )}
      {state.connection === 'outdated' && (
        <div className="st-banner">
          Annex was updated. <button onClick={() => window.location.reload()}>Reload</button>
        </div>
      )}
      <div className="st-scroll" ref={scrollRef}>
        <div className="st-log" role="log" aria-live="polite">
          {state.hasEarlier && (
            <p className="st-note">Older messages aren't shown in this preview.</p>
          )}
          {state.connection !== 'connecting' && entries.length === 0 && (
            <div className="st-suggest">
              <p>Try one of these:</p>
              {STARTER_IDEAS.map((s) => (
                <button key={s} type="button" disabled={noProvider} onClick={() => send(s)}>
                  {s}
                </button>
              ))}
            </div>
          )}
          {grouped.map((e, index) =>
            e.kind === 'activity' ? (
              <ActivityLine
                key={e.key}
                steps={e.steps}
                agentName={agentName}
                answerRunning={
                  running &&
                  !grouped
                    .slice(index + 1)
                    .some((entry) => entry.kind === 'message' && entry.message.role === 'user')
                }
              />
            ) : (
              <Entry
                key={e.key}
                e={e}
                agentName={agentName}
                modelName={modelName}
                onRetry={retry}
                onDiscard={discard}
              />
            ),
          )}
          {failure && <div className="st-failure">{failure}</div>}
          {state.live.retry && <div className="st-note">The model call failed; trying again…</div>}
        </div>
      </div>
      <div className="st-composer-wrap">
        <div className="st-status" aria-live="polite" aria-atomic="true">
          {status && (
            <>
              <span className="st-dot st-dot-working" aria-hidden />
              {status}
            </>
          )}
        </div>
        <Composer
          running={running}
          disabled={noProvider}
          {...(noProvider ? { placeholder: NO_PROVIDER_TEXT } : {})}

          onSend={(t) => send(t)}
          onStop={() => void stop()}
          autoFocus
          className="st-composer"
        />
        <p className="st-hint">Enter to send · Shift+Enter for a new line · Esc to stop</p>
      </div>
    </div>
  );
}

function Entry({
  e,
  onRetry,
  onDiscard,
  agentName,
  modelName,
}: {
  /** Steps never reach here: groupActivity folds them all into activity lines. */
  e: Exclude<ActivityTimelineEntry, ActivityEntry>;
  agentName: string;
  modelName: string;
  onRetry: (id: string) => void;
  onDiscard: (id: string) => void;
}) {
  switch (e.kind) {
    case 'approval':
      return <ApprovalCard approval={e.approval} agentName={agentName} />;
    case 'message': {
      // e.g. "Instructions updated: folder Receipts added".
      if (e.message.role === 'note') return <p className="st-note">{e.message.text}</p>;
      const followUp = e.message.role === 'user' ? approvalFollowUp(e.message.text) : null;
      if (followUp)
        return (
          <div className="st-user">
            <span className={`st-tag ${followUp.decision === 'declined' ? 'st-tag-error' : ''}`}>
              {followUp.decision === 'approved'
                ? 'You approved this step once'
                : `You declined this step${followUp.note ? `: ${followUp.note}` : ''}`}
            </span>
          </div>
        );
      return e.message.role === 'user' ? (
        <div className="st-user">
          <div className="st-bubble">{e.message.text}</div>
        </div>
      ) : (
        <div className="st-agent">
          <div className="st-agent-body">
            {e.message.text && <Markdown text={e.message.text} modelName={modelName} />}
            {e.message.status === 'stopped' && <span className="st-tag">Stopped early</span>}
            {e.message.status === 'error' && (
              <span className="st-tag st-tag-error">{e.message.error ?? 'Failed'}</span>
            )}
          </div>
        </div>
      );
    }
    case 'live':
      return (
        <div className="st-agent is-live" aria-busy>
          <div className="st-agent-body">
            {e.text ? (
              <Markdown text={e.text} live />
            ) : (
              <span className="st-thinking">Thinking…</span>
            )}
            <span className="st-caret" aria-hidden />
          </div>
        </div>
      );
    case 'queued':
      return (
        <div className="st-user is-waiting">
          <div className="st-bubble">{e.text}</div>
          <span className="st-meta">Waiting for the current answer</span>
        </div>
      );
    case 'pending':
      return (
        <div className={`st-user ${e.pending.state === 'failed' ? 'is-failed' : 'is-sending'}`}>
          <div className="st-bubble">{e.pending.content}</div>
          {e.pending.state === 'sending' ? (
            <span className="st-meta">Sending…</span>
          ) : (
            <span className="st-meta">
              Not sent: {e.pending.error}{' '}
              <button type="button" onClick={() => onRetry(e.pending.requestId)}>
                Retry
              </button>{' '}
              <button type="button" onClick={() => onDiscard(e.pending.requestId)}>
                Discard
              </button>
            </span>
          )}
        </div>
      );
  }
}

/** The header's ⋯ menu: closes on Esc (focus back on ⋯) and on a click anywhere outside it. */
function HeaderMenu({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) ref.current.open = false;
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);
  return (
    <details
      ref={ref}
      className="st-header-menu"
      onToggle={(event) => setOpen(event.currentTarget.open)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !event.currentTarget.open) return;
        // Esc here only closes the menu; it must not also reach the sidebar overlay.
        event.stopPropagation();
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }}
    >
      <summary aria-label="Conversation actions">⋯</summary>
      <div className="st-menu-popover">{children}</div>
    </details>
  );
}
