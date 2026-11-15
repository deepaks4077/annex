import type { Step } from '@alexagent/protocol';
import type { TimelineEntry } from '../../state/conversation-state.ts';

export type ActivityStep = Step;
export type ActivityEntry = { kind: 'activity'; key: string; steps: ActivityStep[] };
export type ActivityTimelineEntry = Exclude<TimelineEntry, { kind: 'step' }> | ActivityEntry;

/** Fold only adjacent steps; every other entry (especially approvals) is a boundary. */
export function groupActivity(entries: readonly TimelineEntry[]): ActivityTimelineEntry[] {
  const grouped: ActivityTimelineEntry[] = [];
  for (const entry of entries) {
    const step =
      entry.kind === 'step'
        ? entry.step
        : entry.kind === 'message'
          ? entry.message.step
          : undefined;
    if (step) {
      const previous = grouped.at(-1);
      if (previous?.kind === 'activity') previous.steps.push(step);
      // Tool-call identity survives the live step becoming a committed message.
      else grouped.push({ kind: 'activity', key: `activity-${step.toolCallId}`, steps: [step] });
    } else if (entry.kind !== 'step') grouped.push(entry);
  }
  return grouped;
}

/**
 * Whether a step went wrong. "Not run" (blocked) is not a failure: it is what a command
 * waiting for your approval shows, with the approval card right after it.
 */
export function stepFailed(step: Step): boolean {
  return step.status !== 'running' && step.status !== 'ok' && step.status !== 'blocked';
}

export function activitySummary(steps: readonly ActivityStep[], agentName: string) {
  // Step has no timing fields; do not invent durations from message timestamps or render time.
  return {
    label: `${agentName} used its computer ${steps.length} ${steps.length === 1 ? 'time' : 'times'}`,
    failed: steps.filter(stepFailed).length,
  };
}

type ToolPresentation = { icon: string; doing: string; done: string };
const TOOLS: Record<'download' | 'search' | 'write' | 'read' | 'run', ToolPresentation> = {
  download: { icon: '⇩', doing: 'Downloading', done: 'Downloaded' },
  search: { icon: '🔍', doing: 'Searching', done: 'Searched' },
  write: { icon: '✎', doing: 'Writing', done: 'Wrote' },
  read: { icon: '📄', doing: 'Reading', done: 'Read' },
  run: { icon: '›_', doing: 'Running', done: 'Ran' },
};

/** One simple icon and plain verb per tool; unknown tools count as a run. */
export function toolPresentation(tool: string): ToolPresentation {
  const name = tool.toLowerCase();
  if (name.includes('download')) return TOOLS.download;
  if (/search|grep|find/.test(name)) return TOOLS.search;
  if (/write|edit|patch/.test(name)) return TOOLS.write;
  if (/read|view/.test(name)) return TOOLS.read;
  return TOOLS.run;
}

/**
 * What a step acted on, for the row after its verb. The server words file steps as
 * "<tool> <path>" (stepSummary), so "Wrote write a.txt" drops the repeated tool name.
 * Commands of run-type tools are always shown whole.
 */
export function stepTarget(step: Pick<Step, 'tool' | 'command'>): string {
  const prefix = `${step.tool} `;
  return toolPresentation(step.tool) !== TOOLS.run && step.command.startsWith(prefix)
    ? step.command.slice(prefix.length)
    : step.command;
}

export type ActivityState = { open: boolean; busy: boolean; failures: number };

/** Pure transition model shared by the component and tests; idle toggles last until activity changes. */
export function syncActivityState(
  previous: ActivityState | null,
  steps: readonly Step[],
  answerRunning = false,
): ActivityState {
  const busy = answerRunning || steps.some((step) => step.status === 'running');
  const failures = steps.filter(stepFailed).length;
  if (previous?.busy === busy && previous.failures === failures) return previous;
  return {
    busy,
    failures,
    open: busy || failures > 0 || (previous?.busy ? false : (previous?.open ?? false)),
  };
}

export function toggleActivity(state: ActivityState): ActivityState {
  return state.busy ? state : { ...state, open: !state.open };
}
