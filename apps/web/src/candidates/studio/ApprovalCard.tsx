import { useEffect, useState, type KeyboardEvent } from 'react';
import { MAX_NOTE_LENGTH, type Approval } from '@alexagent/protocol';
import { actions } from '../../state/hooks.ts';
import { delayApprovalButtons } from './approval-delay.ts';
import { Icon } from './Icon.tsx';

/**
 * Enter never approves (approveOnEnter: never). A browser turns Enter on a focused
 * button into a click, so the card's buttons cancel the key; Space still presses them.
 */
export function blockApprovalEnter(event: Pick<KeyboardEvent, 'key' | 'preventDefault'>) {
  if (event.key === 'Enter') event.preventDefault();
}

/**
 * A request for your OK (AS3): exactly what will run and where, with Approve once
 * and Decline (with an optional note for the agent). It stays until the server says it was decided,
 * so it survives a reload.
 */
export function ApprovalCard({ approval, agentName }: { approval: Approval; agentName: string }) {
  // The thread may reuse one card for another request: a new request starts over, with a new delay.
  return <ApprovalRequest key={approval.id} approval={approval} agentName={agentName} />;
}

function ApprovalRequest({ approval, agentName }: { approval: Approval; agentName: string }) {
  const [ready, setReady] = useState(false);
  useEffect(() => delayApprovalButtons(() => setReady(true)), []);
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decide = async (decision: 'approve' | 'decline') => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      await actions.decide(approval.id, decision, decision === 'decline' ? note.trim() : undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  const noteId = `approval-note-${approval.id}`;
  return (
    <div className="st-approval" role="group" aria-label="Approval request">
      <div className="st-approval-head">
        <span className="st-approval-icon" aria-hidden>
          <Icon name="flag" />
        </span>
        <p className="st-approval-title">{agentName} wants to run a command</p>
      </div>
      <dl className="st-approval-fields">
        <dt>What</dt>
        <dd>
          <pre className="st-approval-command">{approval.command}</pre>
        </dd>
        <dt>Where</dt>
        <dd className="st-approval-where">
          <code>{approval.folder}</code> · {agentName}'s computer
        </dd>
      </dl>
      {declining && (
        <div className="st-approval-note-field">
          <label htmlFor={noteId}>Tell {agentName} why (optional)</label>
          <input
            id={noteId}
            className="st-approval-note"
            type="text"
            placeholder="Optional note for the agent (why not, or what to do instead)"
            maxLength={MAX_NOTE_LENGTH}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void decide('decline');
            }}
            autoFocus
          />
        </div>
      )}
      {/* Decline comes first, so it is the first button you reach with the keyboard. */}
      <div className="st-approval-actions" onKeyDownCapture={blockApprovalEnter}>
        {declining ? (
          <>
            <button
              type="button"
              className="st-quiet"
              disabled={!ready || busy}
              onClick={() => setDeclining(false)}
            >
              Back
            </button>
            <button
              type="button"
              className="st-danger"
              disabled={!ready || busy}
              onClick={() => void decide('decline')}
            >
              Decline
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="st-ghost"
              disabled={!ready || busy}
              onClick={() => setDeclining(true)}
            >
              Decline…
            </button>
            <button
              type="button"
              className="st-primary"
              disabled={!ready || busy}
              onClick={() => void decide('approve')}
            >
              <Icon name="check" />
              Approve once
            </button>
          </>
        )}
      </div>
      {error && <p className="st-approval-error">{error}</p>}
    </div>
  );
}
