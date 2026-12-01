/**
 * Studio. Two columns (Q1a): conversation list on the left, chat on the right.
 * Calm and familiar; your messages in bubbles, the agent's answers as plain text.
 */
import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from 'react';
import { type ModelInfo, type AppSettings, type ConversationSummary } from '@alexagent/protocol';
import { failureText, isMemoryStep } from '../../state/conversation-state.ts';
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
import { SandboxChip, SandboxNotice } from './SandboxChip.tsx';
import { SharedPanel, useSharedListing } from './SharedPanel.tsx';
import { AccountMenu } from './AccountMenu.tsx';
import { KeyDialog } from './KeyDialog.tsx';
import { ModelDialog } from './ModelDialog.tsx';
import { SettingsScreen } from './SettingsScreen.tsx';
import { PrivacyScreen } from './PrivacyScreen.tsx';
import { accountApi, keyActions } from './account-client.ts';
import { useAccount } from './use-account.ts';
import { useMemory } from './use-memory.ts';
import { type KeyService, type KeyCard, type SettingsSection } from './account-types.ts';
import { listStore, settingsStore } from '../../state/stores.ts';
import { dataRemovalState } from '../../state/data-removal.ts';
import { SidebarLayout, SidebarToggle, useSidebarExpanded } from './SidebarLayout.tsx';
import './studio.css';
import { StudioThread } from './StudioThread.tsx';
import {
  conversationGroup,
  filterConversations,
  groupConversations,
  type ConversationGroupLabel,
} from './conversation-list.ts';
import { usePaperTheme, useResolvedTheme, type PaperTheme } from './paper-theme.ts';
import { AnnexMark, Icon } from './Icon.tsx';
import { setupGate, useSetupGate } from '../../setup/gate.ts';
import { needsProvider, SetupBanners } from '../../setup/Banners.tsx';
import type { SetupState } from '../../setup/contract.ts';
import './account.css';

function ReloadNotice({ className = 'st-banner' }: { className?: string }) {
  return (
    <div className={className}>
      Annex was updated.{' '}
      <button className="st-ghost st-sm" onClick={() => window.location.reload()}>
        Reload
      </button>
    </div>
  );
}

function ListReloadNoticeWhenSidebarClosed() {
  return useSidebarExpanded() ? null : <ReloadNotice />;
}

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
  const resolvedTheme = useResolvedTheme(theme);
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
  const memory = useMemory(
    !unauthorized && (screen?.kind === 'settings' || modelConversation !== null),
    list.memory,
    settings,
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
  // Row times ("5 min ago") are relative: redraw now and then so they stay true.
  const [, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const groups = groupConversations(filterConversations(list.conversations, query));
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
            <AnnexMark />
            <span className="st-brand-name">Annex</span>
            <button
              type="button"
              className="st-icon-btn st-new"
              aria-label="New conversation"
              title="New conversation"
              onClick={() => {
                closeOverlay();
                void newConversation();
              }}
            >
              <Icon name="pencil" />
            </button>
          </div>
          <label className="st-search">
            <Icon name="search" />
            <input
              type="search"
              aria-label="Search conversations"
              placeholder="Search"
              aria-keyshortcuts="Meta+K Control+K"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setQuery('');
              }}
            />
            <kbd aria-hidden>⌘K</kbd>
          </label>
          <nav className="st-side-nav" aria-label="Places">
            <button
              type="button"
              className="st-side-link"
              aria-current={screen ? undefined : 'page'}
              onClick={() => {
                closeOverlay();
                if (screen) closeScreen();
              }}
            >
              <Icon name="chat" />
              <span>Conversations</span>
            </button>
            <button
              type="button"
              className="st-side-link"
              aria-current={screen?.kind === 'settings' ? 'page' : undefined}
              aria-keyshortcuts="Meta+Comma Control+Comma"
              onClick={() => {
                closeOverlay();
                openSettings('ai');
              }}
            >
              <Icon name="sliders" />
              <span>Settings</span>
              <kbd aria-hidden>⌘,</kbd>
            </button>
          </nav>
          <nav className="st-list" aria-label="Conversations">
            {groups.map((group) => (
              <section
                key={group.label}
                aria-label={group.label}
                className={`st-group-${GROUP_CLASS[group.label]}`}
              >
                <h2 className="st-list-group">
                  {group.label}
                  {group.label !== 'Recent' && (
                    <span className="st-count">
                      <span className="visually-hidden">: </span>
                      {group.conversations.length}
                    </span>
                  )}
                </h2>
                {group.conversations.map((c) => (
                  <ListRow
                    key={c.id}
                    c={c}
                    active={c.id === selected && !screen}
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
              memoryCount={list.memory?.count}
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
          {list.outdated ? (
            <ReloadNotice className="st-offline" />
          ) : !list.online && list.ready ? (
            <div className="st-offline">Reconnecting…</div>
          ) : null}
        </>
      )}
    >
      <main className="st-main">
        {list.outdated && <ListReloadNoticeWhenSidebarClosed />}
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
              memory={memory}
              userName={settings?.yourName ?? ''}
              models={account.models.map((model) => ({
                id: model.id,
                label: model.label,
                tested: model.tested,
                contextWindow: model.contextWindow,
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
            listOutdated={list.outdated}
            theme={resolvedTheme}
            onTheme={chooseTheme}
            onNew={() => void newConversation()}
            settings={settings}
            models={account.models}
            setupStatus={setupStatus}
            provider={account.openrouter}
            onKey={() => setKeyService('openrouter')}
            onDeleted={() => select(null)}
            onOpenMemory={() => openSettings('memory')}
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
            memory={memory}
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

const GROUP_CLASS: Record<ConversationGroupLabel, string> = {
  'Needs you': 'needs',
  Working: 'working',
  Recent: 'recent',
};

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
  const group = conversationGroup(c);
  // Needs you and Working rows add a one-line preview; Recent rows are title and time.
  const state =
    group === 'Needs you'
      ? 'is-needs'
      : group === 'Working'
        ? 'is-working'
        : c.status === 'cant-open'
          ? 'is-cant-open'
          : 'is-idle';
  return (
    <div className={`st-row ${state} ${active ? 'is-active' : ''}`}>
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
          <span className="st-row-top">
            <span className="st-row-ind" aria-hidden />
            <span className="st-row-title">
              <RowState c={c} />
              {c.title}
            </span>
            <span className="st-row-time">{relativeTime(c.lastActiveAt)}</span>
          </span>
          {(group !== 'Recent' || c.needsMemoryDecision) && (
            <span className="st-row-preview">
              {c.needsMemoryDecision ? 'Waiting for you' : (c.preview ?? 'No messages yet')}
            </span>
          )}
        </button>
      )}
      <div className="st-row-tools">
        <button type="button" title="Rename" aria-label="Rename" onClick={() => setRenaming(true)}>
          <Icon name="pencil" />
        </button>
        <button
          type="button"
          title="Delete"
          aria-label={del.armed ? undefined : 'Delete'}
          className={del.armed ? 'is-armed' : ''}
          onClick={del.press}
        >
          {del.armed ? 'Delete?' : <Icon name="trash" />}
        </button>
      </div>
    </div>
  );
}

/** What the row's dot means, for screen readers (the dot itself is decorative). */
function RowState({ c }: { c: ConversationSummary }) {
  const text = c.needsApproval
    ? 'Needs you: '
    : c.status === 'working'
      ? 'Working: '
      : c.status === 'cant-open'
        ? "Can't open: "
        : '';
  return text ? <span className="visually-hidden">{text}</span> : null;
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
        <div className="st-empty-mark" aria-hidden>
          {agentName.charAt(0)}
        </div>
        <h1>What should {agentName} work on?</h1>
        <p>
          {real
            ? 'Start a conversation. Answers come from your chosen OpenRouter model, on private hosts only.'
            : 'Connect an AI service to start chatting: use the account menu at the bottom left.'}
        </p>
        <button type="button" className="st-primary" onClick={onNew}>
          <Icon name="pencil" />
          Start a conversation
        </button>
      </div>
    </div>
  );
}

function Chat({
  c,
  listOutdated,
  theme,
  onTheme,
  onNew,
  settings,
  setupStatus,
  onDeleted,
  models,
  provider,
  onKey,
  onModels,
  onOpenMemory,
}: {
  c: ConversationSummary;
  listOutdated: boolean;
  theme: 'light' | 'dark';
  onTheme: (theme: PaperTheme) => void;
  onNew: () => void;
  settings: AppSettings | undefined;
  setupStatus: SetupState | undefined;
  onDeleted: () => void;
  models: readonly ModelInfo[];
  provider: KeyCard;
  onKey: () => void;
  onModels: () => void;
  onOpenMemory: () => void;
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
  const waiting = state.approvals.length > 0;
  const stepRunning = state.live.steps.some(
    (step) => step.status === 'running' && !isMemoryStep(step),
  );
  const status = state.approvals.length
    ? `${agentName} is waiting for your approval`
    : stepRunning
      ? `${agentName} is working in its computer…`
      : running
        ? `${agentName} is writing…`
        : '';

  return (
    <div className="st-chat">
      <header className="st-header">
        <SidebarToggle />
        <div className="st-head-text">
          <EditableTitle id={c.id} title={c.title} className="st-title" />
          <div className="st-head-meta">
            <SandboxChip
              id={c.id}
              agentName={agentName}
              sandbox={state.sandbox}
              stepRunning={stepRunning}
            />
            {settings && (
              <span
                className="st-meta-chip st-spend"
                title={`Spending limits: ${money(settings.budget.conversationCapUsd)} per conversation, ${money(settings.budget.dailyCapUsd)} per day`}
              >
                {money(c.spentUsd ?? 0)} <span>of {money(settings.budget.conversationCapUsd)}</span>
              </span>
            )}
            {waiting && (
              <span className="st-meta-chip st-meta-needs">
                <span className="st-dot st-dot-needs" aria-hidden />
                Needs you
              </span>
            )}
          </div>
        </div>
        <div className="st-head-actions">
          <button
            ref={sharedButton}
            type="button"
            className="st-ghost st-sm st-shared-trigger"
            aria-expanded={sharedOpen}
            aria-controls={sharedOpen ? sharedId : undefined}
            title={`Files in ${agentName}’s computer`}
            onClick={() => setSharedOpen(!sharedOpen)}
          >
            <Icon name="tray" />
            Shared
            {sharedOpen && shared.listing?.entries.length ? (
              <span className="st-count">{shared.listing.entries.length}</span>
            ) : null}
          </button>
          {/* Only when there's a choice: with the real model, it's the one offered (Q1). */}
          {(settings?.models.length ?? 0) > 1 && (
            <button
              type="button"
              className="st-ghost st-sm"
              aria-label={`Model: ${modelName}`}
              aria-haspopup="dialog"
              disabled={running}
              title={running ? 'Change the model after this answer' : 'Choose a model'}
              onClick={onModels}
            >
              {modelName} <Icon name="chevDown" size={14} />
            </button>
          )}
          <ThemeButton theme={theme} onTheme={onTheme} />
          <button type="button" className="st-ghost st-sm st-hide-narrow" onClick={onNew}>
            <Icon name="pencil" />
            New conversation
          </button>
          <HeaderMenu>
            <button
              type="button"
              className={`st-quiet st-sm ${del.armed ? 'st-danger' : ''}`}
              onClick={del.press}
            >
              <Icon name="trash" />
              {del.armed ? 'Click again to delete' : 'Delete'}
            </button>
          </HeaderMenu>
        </div>
      </header>
      <SandboxNotice sandbox={state.sandbox} />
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
            className="st-ghost st-sm"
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
      {state.connection === 'outdated' && !listOutdated && <ReloadNotice />}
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
          settings={settings}
          onOpenMemory={onOpenMemory}
          waiting={waiting}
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
      <summary className="st-icon-btn" aria-label="Conversation actions">
        <Icon name="dots" />
      </summary>
      <div className="st-menu-popover">{children}</div>
    </details>
  );
}

/** The header's light/dark button: switches away from what you see now. */
function ThemeButton({
  theme,
  onTheme,
}: {
  theme: 'light' | 'dark';
  onTheme: (theme: PaperTheme) => void;
}) {
  const label = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
  return (
    <button
      type="button"
      className="st-icon-btn"
      aria-label={label}
      title={label}
      onClick={() => onTheme(theme === 'dark' ? 'light' : 'dark')}
    >
      <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
    </button>
  );
}
