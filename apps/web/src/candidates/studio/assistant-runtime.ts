import type { AppendMessage, CreateAttachment, ThreadMessageLike } from '@assistant-ui/react';
import type { MacEntry } from '@alexagent/protocol';
import type { TimelineEntry } from '../../state/conversation-state.ts';
import type { ActivityEntry } from './activity.ts';

export type RuntimeEntry = TimelineEntry | (ActivityEntry & { answerRunning?: boolean });

/** A projection only: the existing SSE store owns IDs, pending sends, commits and tool execution. */
export function convertEntry(entry: RuntimeEntry): ThreadMessageLike {
  const base = { id: entry.key, metadata: { custom: { entry } } };
  if (entry.kind === 'activity') {
    const running = entry.answerRunning || entry.steps.some((step) => step.status === 'running');
    return {
      ...base,
      role: 'assistant',
      status: running ? { type: 'running' } : { type: 'complete', reason: 'stop' },
      content: [
        {
          type: 'tool-call',
          toolCallId: entry.key,
          toolName: 'alexagent_activity',
          args: {},
          artifact: entry,
          ...(running ? {} : { result: entry.steps.map((step) => step.output).join('\n') }),
        },
      ],
    };
  }
  const step =
    entry.kind === 'step' ? entry.step : entry.kind === 'message' ? entry.message.step : null;
  if (entry.kind === 'approval') {
    return {
      ...base,
      role: 'assistant',
      status: { type: 'running' },
      content: [
        {
          type: 'tool-call',
          toolCallId: `approval-${entry.approval.id}`,
          toolName: 'alexagent_approval',
          args: { command: entry.approval.command },
          artifact: entry,
        },
      ],
    };
  }
  if (step) {
    const running = step.status === 'running';
    return {
      ...base,
      role: 'assistant',
      status: running ? { type: 'running' } : { type: 'complete', reason: 'stop' },
      content: [
        {
          type: 'tool-call',
          toolCallId: step.toolCallId,
          toolName: step.tool,
          args: { command: step.command },
          artifact: entry,
          ...(running ? {} : { result: step.output, isError: step.status !== 'ok' }),
        },
      ],
    };
  }
  const text =
    entry.kind === 'message'
      ? entry.message.text
      : entry.kind === 'pending'
        ? entry.pending.content
        : 'text' in entry
          ? (entry.text ?? '')
          : '';
  const assistant =
    entry.kind === 'live' || (entry.kind === 'message' && entry.message.role !== 'user');
  return {
    ...base,
    role: assistant ? 'assistant' : 'user',
    content: [{ type: 'text', text }],
    ...(assistant
      ? {
          status:
            entry.kind === 'live'
              ? { type: 'running' as const }
              : { type: 'complete' as const, reason: 'stop' as const },
        }
      : {}),
  };
}

export function messageText(message: AppendMessage): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

export function shareAttachment(
  id: string,
  entry: Pick<MacEntry, 'kind' | 'name'>,
): CreateAttachment {
  return {
    id,
    type: entry.kind,
    name: entry.name,
    contentType: entry.kind === 'folder' ? 'inode/directory' : 'application/octet-stream',
    content: [],
  };
}
