import type { AppendMessage, ThreadMessageLike } from '@assistant-ui/react';
import type { MacEntry } from '@alexagent/protocol';
import type { TimelineEntry } from '../../state/conversation-state.ts';
import type { ActivityEntry } from './activity.ts';

export type RuntimeEntry = TimelineEntry | (ActivityEntry & { answerRunning?: boolean });

/** A projection only: the existing SSE store owns IDs, pending sends, commits and tool execution. */
export function convertEntry(entry: RuntimeEntry): ThreadMessageLike {
  const base = { id: entry.key, metadata: { custom: { entry } } };
  if (entry.kind === 'memoryCard' || entry.kind === 'memoryAuto') {
    return {
      ...base,
      role: 'assistant',
      content: [],
      status: { type: 'complete', reason: 'stop' },
    };
  }
  if (entry.kind === 'memory') {
    const { added, changed, forgotten } = entry.line;
    const counts = [
      added && `${added} new`,
      changed && `${changed} changed`,
      forgotten && `${forgotten} forgotten`,
    ]
      .filter(Boolean)
      .join(', ');
    return {
      ...base,
      role: 'assistant',
      content: [{ type: 'text', text: `Memory changed since you last wrote here: ${counts}` }],
      status: { type: 'complete', reason: 'stop' },
    };
  }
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
  const shares =
    entry.kind === 'message'
      ? entry.message.shares
      : entry.kind === 'queued'
        ? entry.shares
        : undefined;
  if (!assistant) {
    return {
      ...base,
      role: 'user',
      content: text ? [{ type: 'text', text }] : [],
      ...(shares?.length
        ? {
            attachments: shares.map((share, index) =>
              shareAttachment(`${entry.key}-share-${index}`, share),
            ),
          }
        : {}),
    };
  }
  return {
    ...base,
    role: 'assistant',
    content: [{ type: 'text', text }],
    status: entry.kind === 'live' ? { type: 'running' } : { type: 'complete', reason: 'stop' },
  };
}

export function messageText(message: AppendMessage): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

export function shareAttachment(id: string, entry: Pick<MacEntry, 'kind' | 'name'>) {
  return {
    id,
    type: entry.kind,
    name: entry.name,
    contentType: entry.kind === 'folder' ? 'inode/directory' : 'application/octet-stream',
    content: [],
    status: { type: 'complete' as const },
  };
}
