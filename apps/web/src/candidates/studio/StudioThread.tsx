import { createContext, useContext, useMemo, useRef } from 'react';
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useAui,
  useAuiState,
  useExternalStoreRuntime,
  type AppendMessage,
  type TextMessagePartProps,
  type ToolCallMessagePartProps,
} from '@assistant-ui/react';
import { MAX_MESSAGE_LENGTH } from '@alexagent/protocol';
import {
  approvalFollowUp,
  type ConversationState,
  type TimelineEntry,
} from '../../state/conversation-state.ts';
import { Markdown } from '../../shared/Markdown.tsx';
import { STARTER_IDEAS } from '../../setup/flow.ts';
import { NO_PROVIDER_TEXT } from '../../setup/Banners.tsx';
import { ApprovalCard } from './ApprovalCard.tsx';
import { ActivityLine } from './ActivityLine.tsx';
import { groupActivity } from './activity.ts';
import { convertEntry, messageText, type RuntimeEntry } from './assistant-runtime.ts';

type Props = {
  state: ConversationState;
  entries: TimelineEntry[];
  send: (text: string, mode?: 'queue' | 'steer') => void;
  stop: () => Promise<void>;
  retry: (id: string) => void;
  discard: (id: string) => void;
  failure: string | null;
  agentName: string;
  modelName: string;
  status: string;
  /** No AI service is set up yet (AM-6): nothing can be sent. */
  noProvider: boolean;
};
const SendActions = createContext<Pick<Props, 'retry' | 'discard'>>({ retry() {}, discard() {} });
const Presentation = createContext({ agentName: 'Alex', modelName: '' });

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
  noProvider,
}: Props) {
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
  const queue = useMemo(() => {
    // Sent as the old message box sent it: no mode, which the server takes as "queue" (CH-3).
    const append = (message: AppendMessage, mode?: 'steer') => {
      const text = messageText(message);
      if (text) send(text, mode);
    };
    // Queue ownership stays on the server. These items already appear in our SSE timeline;
    // do not install a local queue that could dispatch them a second time after a reload.
    const unsupported = () => {
      throw new Error('Queue editing is not supported by AlexAgent.');
    };
    return {
      items: [],
      steerItems: [],
      enqueue: (m: AppendMessage) => append(m),
      steer: (m: AppendMessage) => append(m, 'steer'),
      move: unsupported,
      edit: unsupported,
      remove: unsupported,
    };
  }, [send]);
  const runtime = useExternalStoreRuntime({
    messages: grouped,
    convertMessage: convertEntry,
    isRunning: state.live.running,
    // Like the old message box: only a missing AI service stops sending.
    isDisabled: noProvider,
    onNew: (message) => {
      const text = messageText(message);
      if (text && !noProvider) send(text);
      return Promise.resolve();
    },
    onCancel: stop,
    queue,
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
                  <div className="st-suggest">
                    <p>Try one of these:</p>
                    {STARTER_IDEAS.map((s) => (
                      <button key={s} type="button" disabled={noProvider} onClick={() => send(s)}>
                        {s}
                      </button>
                    ))}
                  </div>
                )}
                <ThreadPrimitive.Messages>{() => <StudioMessage />}</ThreadPrimitive.Messages>
                {failure && <div className="st-failure">{failure}</div>}
                {state.live.retry && (
                  <div className="st-note">The model call failed; trying again…</div>
                )}
              </div>
            </ThreadPrimitive.Viewport>
            <StudioComposer status={status} noProvider={noProvider} />
          </ThreadPrimitive.Root>
        </SendActions.Provider>
      </Presentation.Provider>
    </AssistantRuntimeProvider>
  );
}

function useEntry(): RuntimeEntry | undefined {
  return useAuiState((s) => s.message.metadata.custom.entry) as RuntimeEntry | undefined;
}
const PARTS = { Text: StudioText, tools: { Fallback: StudioTool } };

function StudioMessage() {
  const entry = useEntry();
  const role = useAuiState((s) => s.message.role);
  const { retry, discard } = useContext(SendActions);
  const tool =
    entry?.kind === 'step' ||
    entry?.kind === 'activity' ||
    entry?.kind === 'approval' ||
    (entry?.kind === 'message' && !!entry.message.step);
  const note = entry?.kind === 'message' && entry.message.role === 'note';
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
      {tool || note || user ? (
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
          {entry.pending.state === 'sending' ? (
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
  if (entry.kind === 'message' && entry.message.role === 'note') return <>{text}</>;
  if (entry.kind === 'live')
    return text ? <Markdown text={text} live /> : <span className="st-thinking">Thinking…</span>;
  if (entry.kind === 'message' && entry.message.role === 'assistant')
    return text ? <Markdown text={text} modelName={modelName} /> : null;
  const followUp = entry.kind === 'message' ? approvalFollowUp(text) : null;
  return followUp ? (
    <span className={`st-tag ${followUp.decision === 'declined' ? 'st-tag-error' : ''}`}>
      {followUp.decision === 'approved'
        ? 'You approved this step once'
        : `You declined this step${followUp.note ? `: ${followUp.note}` : ''}`}
    </span>
  ) : (
    <div className="st-bubble">{text}</div>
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

function StudioComposer({ status, noProvider }: { status: string; noProvider: boolean }) {
  const aui = useAui();
  const running = useAuiState((s) => s.thread.isRunning);
  const box = useRef<HTMLTextAreaElement>(null);
  const submit = () => {
    if (noProvider || !aui.composer.getState().text.trim()) return;
    // A queued message, never a steer (CH-3): the server keeps the queue.
    aui.composer.send({ steer: false });
    box.current?.focus();
  };
  return (
    <div className="st-composer-wrap">
      <div className="st-status" aria-live="polite" aria-atomic="true">
        {status && (
          <>
            <span className="st-dot st-dot-working" aria-hidden />
            {status}
          </>
        )}
      </div>
      <ComposerPrimitive.Root
        className="composer st-composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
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
        <div className="composer-actions">
          {running && (
            <>
              <ComposerPrimitive.Cancel className="btn-stop" title="Stop (Esc)">
                Stop
              </ComposerPrimitive.Cancel>
            </>
          )}
          {!running && (
            <ComposerPrimitive.Send
              className="btn-send"
              aria-label="Send"
              onClick={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <span aria-hidden>↑</span>
            </ComposerPrimitive.Send>
          )}
        </div>
      </ComposerPrimitive.Root>
      <p className="st-hint">Enter to send · Shift+Enter for a new line · Esc to stop</p>
    </div>
  );
}
