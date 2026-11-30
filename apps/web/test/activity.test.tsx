import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Step } from '@alexagent/protocol';
import type { TimelineEntry } from '../src/state/conversation-state.ts';
import { ActivityLine, StepCard } from '../src/candidates/studio/ActivityLine.tsx';
import {
  activitySummary,
  groupActivity,
  syncActivityState,
  toggleActivity,
  stepTarget,
  toolPresentation,
} from '../src/candidates/studio/activity.ts';

const step = (id: string, status: Step['status'] = 'ok'): Step => ({
  toolCallId: id,
  tool: 'bash',
  command: 'echo hello',
  status,
  output: 'hello',
  exitCode: status === 'running' ? null : 0,
  truncated: false,
});
const liveStep = (id: string): TimelineEntry => ({
  kind: 'step',
  key: `s-${id}`,
  step: step(id, 'running'),
});
const savedStep = (id: string): TimelineEntry => ({
  kind: 'message',
  key: `message-${id}`,
  message: {
    id: `message-${id}`,
    role: 'step',
    text: '',
    createdAt: 1,
    status: 'done',
    step: step(id),
  },
});
const message: TimelineEntry = {
  kind: 'message',
  key: 'user',
  message: { id: 'user', role: 'user', text: 'Hi', createdAt: 0, status: 'done' },
};
const approval: TimelineEntry = {
  kind: 'approval',
  key: 'approval',
  approval: {
    id: 'approval',
    conversationId: 'conversation',
    tool: 'bash',
    command: 'ls',
    folder: '/work',
    status: 'pending',
    createdAt: '2026-11-12T00:00:00Z',
  },
};

describe('activity grouping', () => {
  test('groups adjacent committed and live steps without moving messages or mutating input', () => {
    const entries = [message, savedStep('one'), liveStep('two'), message, savedStep('three')];
    const before = structuredClone(entries);
    expect(groupActivity(entries)).toEqual([
      message,
      { kind: 'activity', key: 'activity-one', steps: [step('one'), step('two', 'running')] },
      message,
      { kind: 'activity', key: 'activity-three', steps: [step('three')] },
    ]);
    expect(entries).toEqual(before);
  });
  test('approvals are standalone boundaries, even between steps', () => {
    const grouped = groupActivity([savedStep('one'), approval, liveStep('two')]);
    expect(grouped.map((entry) => entry.kind)).toEqual(['activity', 'approval', 'activity']);
    expect(grouped[1]).toBe(approval);
  });
  test('queued, pending and live text also end a group', () => {
    const boundaries: Exclude<TimelineEntry, { kind: 'step' }>[] = [
      { kind: 'queued', key: 'q', text: 'next' },
      {
        kind: 'pending',
        key: 'p',
        pending: { requestId: 'p', content: 'next', state: 'sending', createdAt: 2 },
      },
      { kind: 'live', key: 'live', text: 'Answer' },
    ];
    for (const boundary of boundaries) {
      expect(
        groupActivity([savedStep('one'), boundary, savedStep('two')]).map((entry) => entry.kind),
      ).toEqual(['activity', boundary.kind, 'activity']);
    }
    expect(groupActivity([])).toEqual([]);
  });
  test('a live step retains its group key when committed', () => {
    expect(groupActivity([liveStep('one')])[0]?.key).toBe(
      groupActivity([savedStep('one')])[0]?.key,
    );
  });
});

describe('activity disclosure state', () => {
  test('opens for a running step and stays open through answer streaming, then closes', () => {
    const running = syncActivityState(null, [step('one', 'running')]);
    expect(running.open).toBe(true);
    expect(toggleActivity(running)).toBe(running);
    const writing = syncActivityState(running, [step('one')], true);
    expect(writing.open).toBe(true);
    const finished = syncActivityState(writing, [step('one')], false);
    expect(finished.open).toBe(false);
    const opened = toggleActivity(finished);
    expect(opened.open).toBe(true);
    expect(syncActivityState(opened, [step('one')])).toBe(opened);
    expect(toggleActivity(opened).open).toBe(false);
  });
  test('idle manual expansion resets after the next running answer', () => {
    const opened = toggleActivity(syncActivityState(null, [step('one')]));
    expect(
      syncActivityState(syncActivityState(opened, [step('one')], true), [step('one')]).open,
    ).toBe(false);
  });
  test.each(['failed', 'timed-out', 'stopped', 'interrupted', 'capacity', 'error'] as const)(
    '%s opens the group and prevents automatic closing when the answer finishes',
    (status) => {
      const steps = [step('one', status)];
      expect(syncActivityState(null, steps).open).toBe(true);
      const finished = syncActivityState(syncActivityState(null, steps, true), steps);
      expect(finished.open).toBe(true);
      // Once idle, the user can still inspect or collapse the failed group.
      const closed = toggleActivity(finished);
      expect(closed.open).toBe(false);
      expect(syncActivityState(closed, steps)).toBe(closed);
    },
  );
});

describe('activity rendering', () => {
  test('singular and plural use the configured agent name, with no invented duration', () => {
    expect(activitySummary([step('one')], 'Robin').label).toBe('Robin used its computer 1 time');
    const html = renderToStaticMarkup(
      <ActivityLine steps={[step('one'), step('two')]} agentName="Robin" />,
    );
    expect(html).toContain('Robin used its computer 2 times');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('duration');
    expect(html).not.toContain('style=');
  });
  test('running and failed cards render open with accessible row controls and failure count', () => {
    for (const status of ['running', 'failed'] as const) {
      const html = renderToStaticMarkup(
        <ActivityLine steps={[step('one', status)]} agentName="Alex" />,
      );
      expect(html).toContain('st-activity is-open');
      expect(html).toContain('aria-expanded="true"');
      expect(html).toContain('aria-controls=');
      if (status === 'failed') expect(html).toContain('1 failed');
    }
    expect(
      renderToStaticMarkup(<ActivityLine steps={[step('one')]} agentName="Alex" answerRunning />),
    ).toContain('st-activity is-open is-live');
  });
  test('commands, notices and output remain literal, retaining exit and truncation semantics', () => {
    const untrusted = '<script>alert(1)</script> **literal**';
    const html = renderToStaticMarkup(
      <StepCard
        step={{
          ...step('one', 'failed'),
          command: untrusted,
          output: untrusted,
          notice: untrusted,
          exitCode: 7,
          truncated: true,
        }}
      />,
    );
    expect(html.match(/&lt;script&gt;/g)?.length).toBe(3);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<strong>');
    expect(html).toContain('exit code 7');
    expect(html).toContain('output cut to 32 KB');
    expect(html).toContain('st-tag-error');
    expect(html).toContain('Failed');
  });
  test('empty output and unknown exit code produce no invented content', () => {
    const html = renderToStaticMarkup(
      <StepCard step={{ ...step('one', 'running'), output: '' }} />,
    );
    expect(html).toContain('Running…');
    expect(html).not.toContain('st-step-output');
    expect(html).not.toContain('exit code');
    expect(html).not.toContain('output cut');
  });
  test.each([
    ['read_file', '📄'],
    ['bash', '›_'],
    ['write_file', '✎'],
    ['search', '🔍'],
    ['download', '⇩'],
    ['unknown_tool', '›_'],
  ])('tool %s has icon %s', (tool, icon) => {
    expect(toolPresentation(tool).icon).toBe(icon);
  });
});

describe('activity rows match the mock-up', () => {
  test('one icon tile per step, capped so a long run stays one line', () => {
    const tiles = (count: number) =>
      renderToStaticMarkup(
        <ActivityLine
          steps={Array.from({ length: count }, (_, index) => step(`s${String(index)}`))}
          agentName="Alex"
        />,
      ).match(/class="st-activity-icon"/g)?.length;
    expect(tiles(2)).toBe(2);
    expect(tiles(9)).toBe(6);
  });
  test('a finished step shows a check and a past-tense verb; others keep their status tag', () => {
    const done = renderToStaticMarkup(<StepCard step={step('one')} />);
    expect(done).toContain('st-icon-check');
    expect(done).toContain('Ran');
    expect(done).toContain('<span class="visually-hidden">Done</span>');
    expect(done).not.toContain('st-tag');
    const running = renderToStaticMarkup(<StepCard step={step('one', 'running')} />);
    expect(running).toContain('Running<');
    expect(running).toContain('class="st-tag">Running…');
    expect(running).not.toContain('st-icon-check');
  });
  test('a multi-line or long command is also shown whole, as text, in the opened row', () => {
    const script = 'python3 -c "\nprint(1)\n<b>x</b>"';
    const long = renderToStaticMarkup(<StepCard step={{ ...step('one'), command: script }} />);
    expect(long).toContain('<pre class="st-step-full">python3 -c &quot;\nprint(1)\n&lt;b&gt;x');
    const short = renderToStaticMarkup(<StepCard step={step('one')} />);
    expect(short).not.toContain('st-step-full');
  });
  test('a step waiting for approval ("Not run") is not counted or coloured as a failure', () => {
    const blocked = step('one', 'blocked');
    expect(activitySummary([blocked], 'Alex').failed).toBe(0);
    expect(syncActivityState(null, [blocked]).open).toBe(false);
    const html = renderToStaticMarkup(<StepCard step={blocked} />);
    expect(html).toContain('class="st-tag">Not run');
    expect(html).not.toContain('st-tag-error');
  });
  test('file steps show their path after the verb; run commands are shown whole', () => {
    expect(stepTarget({ tool: 'write', command: 'write /work/a.txt' })).toBe('/work/a.txt');
    expect(stepTarget({ tool: 'read', command: 'read notes.txt (pages 1-2)' })).toBe(
      'notes.txt (pages 1-2)',
    );
    expect(stepTarget({ tool: 'web_search', command: 'latest python' })).toBe('latest python');
    expect(stepTarget({ tool: 'bash', command: 'bash run.sh' })).toBe('bash run.sh');
    expect(stepTarget({ tool: 'mystery', command: 'mystery x' })).toBe('mystery x');
  });
});
