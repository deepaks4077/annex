/**
 * Studio's sandbox status (sandboxing Done 6): a small chip saying what the
 * conversation's sandbox is doing.
 * Reset computer (G5) has a one-line confirmation saying
 * what is lost; offered by itself when the computer isn't responding. Never resets without a click.
 */
import { useEffect, useRef, useState } from 'react';
import type { SandboxView } from '@alexagent/protocol';
import { api } from '../../api.ts';

const LABELS: Partial<Record<SandboxView['state'], string>> = {
  starting: 'Sandbox starting…',
  running: 'Sandbox running',
  pausing: 'Pausing…',
  paused: 'Sandbox paused',
  resuming: 'Waking up…',
  stopping: 'Stopping…',
  stopped: 'Sandbox stopped',
  broken: 'Sandbox needs a fresh start',
};

const HINTS: Partial<Record<SandboxView['state'], string>> = {
  running: 'The agent’s computer is on.',
  paused: 'Saved as it was. It wakes up when the agent needs it.',
  stopped: 'Off. Its files are kept; it starts again when the agent needs it.',
  broken: 'Something went wrong. Its files are kept; it starts fresh next time.',
};

/** Where Reset can be offered: a computer exists and isn't between states. */
const RESETTABLE = new Set<SandboxView['state']>(['running', 'paused', 'stopped', 'broken']);

export function SandboxChip({
  id,
  sandbox,
  stepRunning = false,
}: {
  id: string;
  sandbox: SandboxView | null;
  /** A step is running: Reset waits until it ends (stop it first). */
  stepRunning?: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [resetting, setResetting] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Focus the safe choice when the confirmation opens, so Esc and the keyboard work at once.
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
  }, [confirming]);
  const label = sandbox ? LABELS[sandbox.state] : undefined;
  if (!sandbox) return null;
  if (!label)
    return sandbox.notice ? (
      <span className="st-chip-notice" role="status">
        {sandbox.notice}
      </span>
    ) : null;
  const title = [
    HINTS[sandbox.state],
    sandbox.pendingRestart ? 'A change you made applies at its next fresh start.' : undefined,
    sandbox.notice,
  ]
    .filter(Boolean)
    .join(' ');
  const reset = async () => {
    setResetting(true);
    setError(null);
    try {
      await api.resetSandbox(id);
      setConfirming(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setResetting(false);
    }
  };
  const canReset = RESETTABLE.has(sandbox.state) && !resetting;
  return (
    <span className="st-sandbox" aria-live="polite">
      <span
        className={`st-chip st-chip-${sandbox.unresponsive ? 'broken' : sandbox.state}`}
        title={title || undefined}
      >
        {sandbox.unresponsive ? 'Computer not responding' : resetting ? 'Resetting…' : label}
        {sandbox.pendingRestart && <span className="st-chip-extra"> · will restart fresh</span>}
      </span>
      {canReset && !confirming && (
        <button
          type="button"
          className="st-ghost"
          disabled={stepRunning}
          title={
            stepRunning
              ? 'A step is running. Stop it first, then reset.'
              : 'Give the agent a fresh computer.'
          }
          onClick={() => {
            setError(null);
            setConfirming(true);
          }}
        >
          Reset computer
        </button>
      )}
      {confirming && (
        <span
          className="st-reset-confirm"
          role="group"
          aria-label="Reset computer"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !resetting) setConfirming(false);
          }}
        >
          <span>
            Reset Alex’s computer? Its files and anything it installed will be lost. This also
            empties Shared. Download anything you want to keep first.
          </span>
          <button
            type="button"
            className="st-ghost is-armed"
            disabled={stepRunning || resetting}
            onClick={() => void reset()}
          >
            {resetting ? 'Resetting…' : 'Reset'}
          </button>
          <button
            ref={cancelRef}
            type="button"
            className="st-ghost"
            disabled={resetting}
            onClick={() => setConfirming(false)}
          >
            Cancel
          </button>
        </span>
      )}
      {error && <span className="st-tag-error"> {error}</span>}
      {sandbox.unresponsive && !confirming && (
        <span className="st-chip-notice">
          The agent&rsquo;s computer isn&rsquo;t responding. Reset computer gives it a fresh one and
          empties Shared.
        </span>
      )}
      {sandbox.notice && !sandbox.unresponsive && (
        <span className="st-chip-notice">{sandbox.notice}</span>
      )}
    </span>
  );
}
