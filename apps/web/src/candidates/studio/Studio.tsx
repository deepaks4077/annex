/**
 * Studio. Two columns (Q1a): conversation list on the left, chat on the right.
 * Calm and familiar; your messages in bubbles, the agent's answers as plain text.
 */
import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from 'react';
import { type ModelInfo, type AppSettings, type ConversationSummary } from '@alexagent/protocol';
import { failureText } from '../../state/conversation-state.ts';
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
import { EditableTitle } from '../../shared/EditableTitle.tsx';
import { relativeTime } from '../../shared/format.ts';
import { useConfirm } from '../../shared/useConfirm.ts';
import { SandboxChip } from './SandboxChip.tsx';
import { SharedPanel, useSharedListing } from './SharedPanel.tsx';
import { ShareIcon } from './ShareIcon.tsx';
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
import { StudioThread } from './StudioThread.tsx';
import { filterConversations, groupConversations } from './conversation-list.ts';
import { usePaperTheme } from './paper-theme.ts';
import { setupGate, useSetupGate } from '../../setup/gate.ts';
import { needsProvider, SetupBanners } from '../../setup/Banners.tsx';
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
        void conversationStore(c.id).send(starter.text);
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
  const [sharedOpen, setSharedOpen] = useState(false);
  const sharedId = useId();
  const sharedButton = useRef<HTMLButtonElement>(null);
  const shared = useSharedListing(c.id, sharedOpen, state);
  const closeShared = () => {
    setSharedOpen(false);
    sharedButton.current?.focus();
  };
  const del = useConfirm(() => {
    void actions.remove(c.id);
    onDeleted();
  });
  const failure = failureText(state.live);
  const running = state.live.running;
  const modelUnavailable = Boolean(settings && !settings.models.includes(c.model));
  const agentName = settings?.agentName ?? 'Alex';
  const modelName = models.find((model) => model.id === c.model)?.label ?? c.model;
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
          <button
            ref={sharedButton}
            type="button"
            className="st-ghost st-shared-trigger"
            aria-expanded={sharedOpen}
            aria-controls={sharedOpen ? sharedId : undefined}
            onClick={() => setSharedOpen(!sharedOpen)}
          >
            <ShareIcon kind="folder" />
            Shared
            {sharedOpen && shared.listing?.entries.length
              ? ` · ${shared.listing.entries.length}`
              : ''}
          </button>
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
      <div className="st-chat-body">
        <StudioThread
          state={state}
          entries={entries}
          send={send}
          stop={stop}
          retry={retry}
          discard={discard}
          failure={failure}
          agentName={agentName}
          modelName={modelName}
          status={status}
          noProvider={noProvider}
        />
        {sharedOpen && (
          <SharedPanel
            id={sharedId}
            conversationId={c.id}
            agentName={agentName}
            asleep={state.sandbox?.state === 'paused' || state.sandbox?.state === 'stopped'}
            onClose={closeShared}
            {...shared}
          />
        )}
      </div>
    </div>
  );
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
