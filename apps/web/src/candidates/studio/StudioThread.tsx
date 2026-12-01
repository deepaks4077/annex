import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  AssistantRuntimeProvider,
  AttachmentPrimitive,
  ComposerPrimitive,
  MessageNotSentError,
  MessagePrimitive,
  ThreadPrimitive,
  useAui,
  useAuiState,
  useExternalStoreRuntime,
  type AppendMessage,
  type TextMessagePartProps,
  type ToolCallMessagePartProps,
} from '@assistant-ui/react';
import {
  MAX_MESSAGE_LENGTH,
  MAX_MESSAGE_SHARES,
  type AppSettings,
  type MacEntry,
  type MemoryLine,
  type SendMessageRequest,
} from '@alexagent/protocol';
import {
  approvalFollowUp,
  type ConversationState,
  type TimelineEntry,
} from '../../state/conversation-state.ts';
import { conversationStore, settingsStore } from '../../state/stores.ts';
import { Markdown } from '../../shared/Markdown.tsx';
import { STARTER_IDEAS } from '../../setup/flow.ts';
import { NO_PROVIDER_TEXT } from '../../setup/Banners.tsx';
import { ApprovalCard } from './ApprovalCard.tsx';
import { AutomaticMemoryLine } from './AutomaticMemoryLine.tsx';
import { MemoryCard, type CardDrafts } from './MemoryCard.tsx';
import { useMemory, type MemoryPageState } from './use-memory.ts';
import { ActivityLine } from './ActivityLine.tsx';
import { SHARE_LABEL, ShareDialog } from './ShareDialog.tsx';
import { Icon, type IconName } from './Icon.tsx';
import { groupActivity } from './activity.ts';
import {
  convertEntry,
  messageText,
  shareAttachment,
  type RuntimeEntry,
} from './assistant-runtime.ts';
import './share.css';

type Props = {
  state: ConversationState;
  entries: TimelineEntry[];
  send: (
    text: string,
    mode?: SendMessageRequest['mode'],
    shares?: SendMessageRequest['shares'],
  ) => Promise<void>;
  stop: () => Promise<void>;
  retry: (id: string) => void;
  discard: (id: string) => void;
  failure: string | null;
  agentName: string;
  modelName: string;
  status: string;
  settings: AppSettings | undefined;
  onOpenMemory: () => void;
  /** An approval is waiting: the status line turns ember. */
  waiting?: boolean;
  /** No AI service is set up yet (AM-6): nothing can be sent. */
  noProvider: boolean;
};
const SendActions = createContext<Pick<Props, 'retry' | 'discard'>>({ retry() {}, discard() {} });
const Presentation = createContext({ agentName: 'Alex', modelName: '' });
const MemoryPresentation = createContext<{
  available: boolean;
  enabled: boolean;
  catalog: MemoryPageState;
  drafts: CardDrafts;
  onOpenMemory: () => void;
  refreshSnapshot: (line: MemoryLine) => void;
} | null>(null);

export function StudioThread({
  state,
  entries,
  send,
  stop,
  retry,
  discard,
  failure,
  agentName,
  modelName,
  status,
  settings,
  onOpenMemory,
  waiting = false,
  noProvider,
}: Props) {
  const [sharePaths] = useState(() => new Map<string, string>());
  const sendingShares = useRef(false);
  const [shareStatus, setShareStatus] = useState<'sending' | 'starting' | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [drafts] = useState<CardDrafts>(() => new Map());
  const hasOpenCard = state.memoryCards.some(({ status }) => status === 'open');
  const catalog = useMemory(hasOpenCard, undefined, settings);
  useEffect(() => {
    if (!hasOpenCard) return;
    const refresh = () => void settingsStore.refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [hasOpenCard]);
  const grouped = useMemo(() => {
    const groups = groupActivity(entries);
    return groups.map((entry, index) =>
      entry.kind === 'activity'
        ? {
            ...entry,
            answerRunning:
              state.live.running &&
              !groups
                .slice(index + 1)
                .some((later) => later.kind === 'message' && later.message.role === 'user'),
          }
        : entry,
    );
  }, [entries, state.live.running]);
  const onNew = async (message: AppendMessage) => {
    const text = messageText(message);
    const mode = message.steer ? 'steer' : undefined;
    const attachments = message.attachments ?? [];
    if (noProvider || sendingShares.current) throw new MessageNotSentError();
    setSendError(null);
    if (!attachments.length) {
      if (text) await send(text, mode);
      return;
    }
    sendingShares.current = true;
    setShareStatus('sending');
    const timer =
      state.sandbox?.state !== 'running'
        ? setTimeout(() => setShareStatus('starting'), 1000)
        : undefined;
    try {
      const shares = attachments.map(({ id, name }) => {
        const path = sharePaths.get(id);
        if (path === undefined) throw new Error(`Add ${name} again before sending.`);
        return { path };
      });
      await send(text, mode, shares);
      for (const { id } of attachments) sharePaths.delete(id);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Couldn’t send your shares.';
      setSendError(reason);
      // assistant-ui restores the submitted text and chips when admission is refused.
      throw new MessageNotSentError(reason);
    } finally {
      clearTimeout(timer);
      sendingShares.current = false;
      setShareStatus(null);
    }
  };
  const runtime = useExternalStoreRuntime({
    messages: grouped,
    convertMessage: convertEntry,
    isRunning: state.live.running,
    isDisabled: noProvider,
    isSendDisabled: shareStatus !== null,
    // The server queues messages during a run. onNew's rejection can return a refused draft.
    onNew,
    onCancel: stop,
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Presentation.Provider value={{ agentName, modelName }}>
        <SendActions.Provider value={{ retry, discard }}>
          <ThreadPrimitive.Root className="st-thread">
            <ThreadPrimitive.Viewport className="st-scroll" scrollToBottomOnRunStart={false}>
              <div className="st-log" role="log" aria-live="polite">
                {state.hasEarlier && (
                  <p className="st-note">Older messages aren't shown in this preview.</p>
                )}
                {state.connection !== 'connecting' && entries.length === 0 && (
                  <StarterIdeas
                    agentName={agentName}
                    disabled={noProvider || shareStatus !== null}
                    send={send}
                  />
                )}
                <MemoryPresentation.Provider
                  value={{
                    available: state.connection === 'live' && !state.memoryUnavailable,
                    enabled: settings?.memory.enabled ?? catalog.view?.enabled ?? true,
                    catalog,
                    drafts,
                    onOpenMemory,
                    refreshSnapshot: (line) => {
                      if (state.conversation)
                        conversationStore(state.conversation.id).refreshSnapshot(line);
                    },
                  }}
                >
                  <ThreadPrimitive.Messages>{() => <StudioMessage />}</ThreadPrimitive.Messages>
                </MemoryPresentation.Provider>
                {state.live.summarizing && (
                  <div className="st-note st-summarizing" role="status">
                    {state.live.summarizing.waiting
                      ? `Summarizing older messages before ${agentName} continues…`
                      : `Summarizing older messages so ${agentName} can keep going…`}
                  </div>
                )}
                {failure && <div className="st-failure">{failure}</div>}
                {state.live.retry && (
                  <div className="st-note">The model call failed; trying again…</div>
                )}
              </div>
            </ThreadPrimitive.Viewport>
            <StudioComposer
              status={
                shareStatus === 'starting' && state.sandbox?.state !== 'running'
                  ? `Starting ${agentName}’s computer…`
                  : shareStatus
                    ? 'Sharing…'
                    : status
              }
              waiting={waiting && !shareStatus}
              noProvider={noProvider}
              sharePaths={sharePaths}
              sendingShares={shareStatus !== null}
              sendError={sendError}
            />
          </ThreadPrimitive.Root>
        </SendActions.Provider>
      </Presentation.Provider>
    </AssistantRuntimeProvider>
  );
}

const IDEA_ICONS: Record<string, IconName> = {
  'Summarise a PDF': 'file',
  'Plan a weekend trip': 'plane',
  'Tidy a folder of receipts': 'receipt',
};

/** The empty conversation: the monogram tile, a heading and the starter ideas. */
function StarterIdeas({
  agentName,
  disabled,
  send,
}: {
  agentName: string;
  disabled: boolean;
  send: Props['send'];
}) {
  const hasShares = useAuiState((s) => s.composer.attachments.length > 0);
  return (
    <div className="st-empty">
      <div className="st-empty-mark" aria-hidden>
        {agentName.charAt(0)}
      </div>
      <h2>What can {agentName} help with?</h2>
      <p>Try one of these:</p>
      <div className="st-suggest">
        {STARTER_IDEAS.map((idea) => (
          <button
            key={idea}
            type="button"
            disabled={disabled || hasShares}
            onClick={() => void send(idea)}
          >
            <Icon name={IDEA_ICONS[idea] ?? 'chat'} />
            <span>{idea}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function useEntry(): RuntimeEntry | undefined {
  return useAuiState((s) => s.message.metadata.custom.entry) as RuntimeEntry | undefined;
}
const PARTS = { Text: StudioText, tools: { Fallback: StudioTool } };

function StudioMessage() {
  const entry = useEntry();
  const role = useAuiState((s) => s.message.role);
  const hasShares = useAuiState(
    (s) => s.message.role === 'user' && s.message.attachments.length > 0,
  );
  const { retry, discard } = useContext(SendActions);
  const memory = useContext(MemoryPresentation);
  if (memory && entry?.kind === 'memoryCard') {
    const store = conversationStore(entry.card.conversationId);
    return (
      <MessagePrimitive.Root className="st-tool-message">
        <MemoryCard
          {...memory}
          card={entry.card}
          isCurrentCard={() => store.isCurrentMemoryCard(entry.card)}
          onCard={(card, previous) => store.receiveMemoryCard(card, previous)}
        />
      </MessagePrimitive.Root>
    );
  }
  if (memory && entry?.kind === 'memoryAuto') {
    return (
      <MessagePrimitive.Root className="st-tool-message">
        <AutomaticMemoryLine
          line={entry.line}
          available={memory.available}
          onOpenMemory={memory.onOpenMemory}
          onRefresh={() => memory.refreshSnapshot(entry.line)}
        />
      </MessagePrimitive.Root>
    );
  }
  const tool =
    entry?.kind === 'step' ||
    entry?.kind === 'activity' ||
    entry?.kind === 'approval' ||
    (entry?.kind === 'message' && !!entry.message.step);
  const note =
    entry?.kind === 'memory' || (entry?.kind === 'message' && entry.message.role === 'note');
  const user =
    (!entry && role === 'user') ||
    entry?.kind === 'queued' ||
    entry?.kind === 'pending' ||
    (entry?.kind === 'message' && entry.message.role === 'user');
  const live = entry?.kind === 'live';
  return (
    <MessagePrimitive.Root
      className={
        tool
          ? 'st-tool-message'
          : note
            ? 'st-note'
            : user
              ? `st-user ${entry?.kind === 'queued' ? 'is-waiting' : entry?.kind === 'pending' ? (entry.pending.state === 'failed' ? 'is-failed' : 'is-sending') : ''}`
              : `st-agent ${live ? 'is-live' : ''}`
      }
      aria-busy={live || undefined}
    >
      {hasShares ? (
        <>
          {/* Share chips sit above the bubble. */}
          <ul className="st-share-chips st-sent-shares" aria-label="Shared items">
            <MessagePrimitive.Attachments>
              {({ attachment }) => <ShareChip name={attachment.name} kind={attachment.type} />}
            </MessagePrimitive.Attachments>
          </ul>
          <div className="st-bubble">
            <MessagePrimitive.Parts components={PARTS} />
          </div>
        </>
      ) : tool || note || user ? (
        <MessagePrimitive.Parts components={PARTS} />
      ) : (
        <div className="st-agent-body">
          <MessagePrimitive.Parts components={PARTS} />
          {live && <span className="st-caret" aria-hidden />}
          {entry?.kind === 'message' && entry.message.status === 'stopped' && (
            <span className="st-tag">Stopped early</span>
          )}
          {entry?.kind === 'message' && entry.message.status === 'error' && (
            <span className="st-tag st-tag-error">{entry.message.error ?? 'Failed'}</span>
          )}
        </div>
      )}
      {entry?.kind === 'queued' && <span className="st-meta">Waiting for the current answer</span>}
      {entry?.kind === 'pending' && (
        <span className="st-meta">
          {entry.pending.state !== 'failed' ? (
            'Sending…'
          ) : (
            <>
              Not sent: {entry.pending.error}{' '}
              <button type="button" onClick={() => retry(entry.pending.requestId)}>
                Retry
              </button>{' '}
              <button type="button" onClick={() => discard(entry.pending.requestId)}>
                Discard
              </button>
            </>
          )}
        </span>
      )}
    </MessagePrimitive.Root>
  );
}

function StudioText({ text }: TextMessagePartProps) {
  const entry = useEntry();
  const { modelName } = useContext(Presentation);
  const role = useAuiState((s) => s.message.role);
  const hasShares = useAuiState(
    (s) => s.message.role === 'user' && s.message.attachments.length > 0,
  );
  if (hasShares) return <>{text}</>;
  if (entry?.kind === 'memory') return <>{text}</>;
  if (!entry)
    return role === 'user' ? (
      <div className="st-bubble">{text}</div>
    ) : (
      <Markdown text={text} live />
    );
  // The runtime may append an empty text part after a tool call. Tool-only entries
  // already render their activity/card and must not acquire a blank user bubble.
  if (
    entry.kind === 'activity' ||
    entry.kind === 'approval' ||
    entry.kind === 'step' ||
    (entry.kind === 'message' && entry.message.step)
  )
    return null;
  if (entry.kind === 'message' && entry.message.role === 'note')
    return entry.message.summary === undefined ? (
      <>{text}</>
    ) : (
      <SummaryNote summary={entry.message.summary} />
    );
  if (entry.kind === 'live')
    return text ? <Markdown text={text} live /> : <span className="st-thinking">Thinking…</span>;
  if (entry.kind === 'message' && entry.message.role === 'assistant')
    return text ? <Markdown text={text} modelName={modelName} /> : null;
  const followUp = entry.kind === 'message' ? approvalFollowUp(text) : null;
  return followUp ? (
    <p className={`st-decided ${followUp.decision === 'declined' ? 'is-declined' : ''}`}>
      <Icon name={followUp.decision === 'approved' ? 'check' : 'x'} />
      <span>
        {followUp.decision === 'approved'
          ? 'You approved this step once'
          : `You declined this step${followUp.note ? `: ${followUp.note}` : ''}`}
      </span>
    </p>
  ) : (
    <div className="st-bubble">{text}</div>
  );
}

/**
 * older messages were summarized for the agent. Everything stays on the page; the
 * note opens to show the summary it now works from, as plain text.
 */
function SummaryNote({ summary }: { summary: string }) {
  const { agentName } = useContext(Presentation);
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <button
        type="button"
        className="st-summary-toggle"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        Older messages summarized for {agentName}. You still see everything here.
      </button>
      {open && (
        <div id={id} className="st-summary" role="region" aria-label={`Summary for ${agentName}`}>
          {summary}
        </div>
      )}
    </>
  );
}

function StudioTool({ artifact }: ToolCallMessagePartProps) {
  const entry = artifact as RuntimeEntry | undefined;
  const { agentName } = useContext(Presentation);
  if (entry?.kind === 'approval')
    return <ApprovalCard approval={entry.approval} agentName={agentName} />;
  if (entry?.kind === 'activity')
    return (
      <ActivityLine
        steps={entry.steps}
        agentName={agentName}
        answerRunning={entry.answerRunning ?? false}
      />
    );
  const step =
    entry?.kind === 'step' ? entry.step : entry?.kind === 'message' ? entry.message.step : null;
  return step ? <ActivityLine steps={[step]} agentName={agentName} /> : null;
}

function ShareChip({ name, kind, children }: { name: string; kind: string; children?: ReactNode }) {
  return (
    <li className="st-share-chip">
      <Icon name={kind === 'folder' ? 'folder' : 'file'} />
      <span>{name}</span>
      {kind === 'folder' && <small>folder</small>}
      {children}
    </li>
  );
}

function StudioComposer({
  status,
  waiting,
  noProvider,
  sharePaths,
  sendingShares,
  sendError,
}: {
  status: string;
  waiting: boolean;
  noProvider: boolean;
  sharePaths: Map<string, string>;
  sendingShares: boolean;
  sendError: string | null;
}) {
  const aui = useAui();
  const running = useAuiState((s) => s.thread.isRunning);
  const shareCount = useAuiState((s) => s.composer.attachments.length);
  const [sharing, setSharing] = useState(false);
  const [shareError, setShareError] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const submit = () => {
    const draft = aui.composer.getState();
    if (noProvider || sendingShares || (!draft.attachments.length && !draft.text.trim())) return;
    // A queued message, never a steer (CH-3): the server keeps the queue.
    aui.composer.send({ steer: false });
    box.current?.focus();
  };
  const addShare = (entry: MacEntry) => {
    if (aui.composer.getState().attachments.length >= MAX_MESSAGE_SHARES) return;
    const id = crypto.randomUUID();
    sharePaths.set(id, entry.path);
    setSharing(false);
    void aui.composer.addAttachment(shareAttachment(id, entry)).catch(() => {
      sharePaths.delete(id);
      setShareError(true);
    });
  };
  return (
    <div className="st-composer-wrap">
      <div
        className="st-status"
        data-kind={waiting ? 'waiting' : status ? 'working' : undefined}
        aria-live="polite"
        aria-atomic="true"
      >
        {status && (
          <>
            <span className="st-dot st-dot-working" aria-hidden />
            {status}
          </>
        )}
      </div>
      <ComposerPrimitive.Root
        className="st-composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {shareCount > 0 && (
          <ul className="st-share-chips" aria-label="Draft shares">
            <ComposerPrimitive.Attachments>
              {({ attachment }) => (
                <ShareChip name={attachment.name} kind={attachment.type}>
                  <AttachmentPrimitive.Remove
                    aria-label={`Remove ${attachment.name}`}
                    onClick={() => sharePaths.delete(attachment.id)}
                  >
                    <Icon name="x" size={12} />
                  </AttachmentPrimitive.Remove>
                </ShareChip>
              )}
            </ComposerPrimitive.Attachments>
          </ul>
        )}
        <ComposerPrimitive.Input
          asChild
          submitMode="none"
          cancelOnEscape={false}
          addAttachmentOnPaste={false}
          autoFocus
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
            if (e.key === 'Escape' && running) {
              e.preventDefault();
              aui.thread.cancelRun();
            }
          }}
        >
          <textarea
            ref={box}
            aria-label="Message"
            rows={1}
            readOnly={sendingShares}
            maxLength={MAX_MESSAGE_LENGTH}
            placeholder={
              noProvider
                ? NO_PROVIDER_TEXT
                : running
                  ? 'Agent is working. Your message will wait its turn.'
                  : 'Message the agent'
            }
          />
        </ComposerPrimitive.Input>
        <div className="st-compose-bar">
          <span className="st-compose-hint">
            {running ? 'Esc to stop' : 'Enter to send · Shift+Enter for a new line'}
          </span>
          <button
            type="button"
            className="st-share-trigger st-icon-btn"
            aria-label={SHARE_LABEL}
            aria-haspopup="dialog"
            disabled={noProvider || sendingShares || shareCount >= MAX_MESSAGE_SHARES}
            title={SHARE_LABEL}
            onClick={(event) => {
              event.currentTarget.focus();
              setShareError(false);
              setSharing(true);
            }}
          >
            <Icon name="clip" />
          </button>
          {running ? (
            <ComposerPrimitive.Cancel className="btn-stop" aria-label="Stop" title="Stop (Esc)">
              <Icon name="stop" />
            </ComposerPrimitive.Cancel>
          ) : (
            <ComposerPrimitive.Send
              className="btn-send"
              aria-label="Send"
              title="Send (Enter)"
              disabled={sendingShares}
              onClick={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <Icon name="up" />
            </ComposerPrimitive.Send>
          )}
        </div>
      </ComposerPrimitive.Root>
      {sharing && <ShareDialog onShare={addShare} onClose={() => setSharing(false)} />}
      {shareError && (
        <p className="st-hint" role="alert">
          Couldn’t add that item. Try again.
        </p>
      )}
      {sendError && (
        <p className="st-hint st-send-error" role="alert">
          {sendError}
        </p>
      )}
    </div>
  );
}
