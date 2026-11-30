import { useId, useState } from 'react';
import type { Step } from '@alexagent/protocol';
import {
  activitySummary,
  stepFailed,
  stepTarget,
  syncActivityState,
  toggleActivity,
  toolPresentation,
  type ActivityStep,
} from './activity.ts';
import { Icon, type IconName } from './Icon.tsx';

/** The Inset look draws each tool's icon (activity.ts names it with a character) as a line icon. */
const TOOL_ICONS: Record<string, IconName> = {
  '⇩': 'download',
  '🔍': 'globe',
  '✎': 'pencil',
  '📄': 'file',
  '›_': 'terminal',
};
function ToolIcon({ tool }: { tool: string }) {
  return <Icon name={TOOL_ICONS[toolPresentation(tool).icon] ?? 'terminal'} />;
}

/** CSS contract: st-activity with is-open/is-live; summary, icons, label,
 * failed, chevron and steps suffixes. Rows retain st-step classes, adding details. */
export function ActivityLine({
  steps,
  agentName,
  answerRunning = false,
}: {
  steps: readonly ActivityStep[];
  agentName: string;
  answerRunning?: boolean;
}) {
  const [state, setState] = useState(() => syncActivityState(null, steps, answerRunning));
  const current = syncActivityState(state, steps, answerRunning);
  // Adjust on prop transitions so a finished answer closes immediately, without an effect flash.
  if (current !== state) setState(current);
  const id = useId();
  const summary = activitySummary(steps, agentName);
  return (
    <div
      className={`st-activity${current.open ? ' is-open' : ''}${current.busy ? ' is-live' : ''}`}
      aria-busy={current.busy}
    >
      <button
        type="button"
        className="st-activity-summary"
        aria-expanded={current.open}
        aria-controls={id}
        aria-disabled={current.busy}
        onClick={() => setState(toggleActivity(current))}
      >
        <span className="st-activity-icons" aria-hidden="true">
          {steps.slice(0, MAX_ICONS).map((step) => (
            <span key={step.toolCallId} className="st-activity-icon">
              <ToolIcon tool={step.tool} />
            </span>
          ))}
        </span>
        <span className="st-activity-label">{summary.label}</span>
        {summary.failed > 0 && (
          <span className="st-activity-failed"> · {summary.failed} failed</span>
        )}
        {current.busy && <span className="st-spin" aria-hidden="true" />}
        <span className="st-activity-chevron" aria-hidden="true">
          <Icon name="chev" />
        </span>
      </button>
      <div id={id} className="st-activity-steps" hidden={!current.open}>
        {steps.map((step) => (
          <StepCard key={step.toolCallId} step={step} agentName={agentName} />
        ))}
      </div>
    </div>
  );
}

/** One small tile per step, as in the mock-up; a long run of steps stops adding tiles. */
const MAX_ICONS = 6;
/** Commands longer than this (in characters) may be cut off in the one-line row. */
const LONG_COMMAND = 60;

const STEP_STATUS: Record<Step['status'], string> = {
  running: 'Running…',
  ok: 'Done',
  failed: 'Failed',
  'timed-out': 'Stopped: took too long',
  stopped: 'Stopped',
  interrupted: 'Cut off by a restart (not run again)',
  blocked: 'Not run',
  capacity: 'Too many busy workers',
  error: "Couldn't run",
};

/** Commands, notices and output are React text children, never interpreted as HTML or Markdown. */
export function StepCard({ step, agentName = 'Alex' }: { step: ActivityStep; agentName?: string }) {
  const running = step.status === 'running';
  const bad = stepFailed(step);
  const [expanded, setExpanded] = useState(running || bad);
  const id = useId();
  const tool = toolPresentation(step.tool);
  return (
    <div
      className={`st-step${running ? ' is-live' : ''}${bad ? ' is-failed' : ''}`}
      aria-busy={running}
    >
      <button
        type="button"
        className="st-step-head"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="st-step-mark" aria-hidden="true">
          {running ? (
            <span className="st-spin" />
          ) : step.status === 'ok' ? (
            <Icon name="check" />
          ) : bad ? (
            <Icon name="x" />
          ) : (
            <Icon name="info" />
          )}
        </span>
        <span className="st-step-tool-icon" aria-hidden="true">
          <ToolIcon tool={step.tool} />
        </span>
        <span className="st-step-tool" title={step.tool}>
          {running ? tool.doing : tool.done}
        </span>{' '}
        <code className="st-step-command">{stepTarget(step)}</code>
        {step.status === 'ok' ? (
          <span className="visually-hidden">{STEP_STATUS.ok}</span>
        ) : (
          <span className={`st-tag${bad ? ' st-tag-error' : ''}`}>{STEP_STATUS[step.status]}</span>
        )}
        <span className="st-step-chevron" aria-hidden="true">
          <Icon name="chevDown" />
        </span>
      </button>
      {step.notice && <p className="st-step-notice">{step.notice}</p>}
      <div id={id} className="st-step-details" hidden={!expanded}>
        {/* The row shows one line; a long or multi-line command is shown whole here. */}
        {(step.command.includes('\n') || step.command.length > LONG_COMMAND) && (
          <pre className="st-step-full">{step.command}</pre>
        )}
        {step.output && <pre className="st-step-output">{step.output}</pre>}
        <div className="st-step-foot">
          {step.exitCode !== null && (
            <span className="st-step-exit">exit code {step.exitCode}</span>
          )}
          {step.truncated && <span className="st-step-exit">output cut to 32 KB</span>}
        </div>
        {/* the path from the step's details; opening it isn't offered (TO-Q7). */}
        {step.fullOutputPath && (
          <p className="st-step-saved">
            Full output saved in {agentName}'s computer:{' '}
            <code className="st-step-saved-path">{step.fullOutputPath}</code>
          </p>
        )}
      </div>
    </div>
  );
}
