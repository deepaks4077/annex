import { useEffect, useState } from 'react';
import type { MemoryLine } from '@alexagent/protocol';
import { Icon } from './Icon.tsx';
import { OpenMemory } from './MemoryCard.tsx';
import { memoryApi } from './memory-client.ts';

type AutoLine = Extract<MemoryLine, { kind: 'auto' }>;

const ACTION_TEXT = {
  add: 'Saved to memory',
  change: 'Changed in memory',
  forget: 'Forgot',
};

export function AutomaticMemoryLine({
  line,
  available,
  onRefresh,
  onOpenMemory,
}: {
  line: AutoLine;
  available: boolean;
  onRefresh: () => void;
  onOpenMemory: () => void;
}) {
  const [attempt, setAttempt] = useState<{ id: string; pending: boolean; failed?: boolean }>();
  const [now, setNow] = useState(() => Date.now());
  const until = Date.parse(line.undoUntil ?? '');
  useEffect(() => {
    if (!Number.isFinite(until) || line.state !== 'saved') return;
    const current = Date.now();
    const tick = () => setNow(Date.now());
    const timer = setTimeout(tick, Math.max(0, until - current));
    return () => clearTimeout(timer);
  }, [line.state, until]);
  const undoId = line.undoId;
  const canUndo =
    available &&
    line.state === 'saved' &&
    !!line.text &&
    !!undoId &&
    until > now &&
    attempt?.id !== undoId;
  const undo = async () => {
    if (!canUndo || Date.now() >= until) return;
    setAttempt({ id: undoId, pending: true });
    try {
      const result = await memoryApi.undo(undoId);
      setAttempt({ id: undoId, pending: false, failed: 'refused' in result });
    } catch {
      setAttempt({ id: undoId, pending: false, failed: true });
    } finally {
      onRefresh();
    }
  };
  // A forgotten item's temporary text expires in the UI even if its event has not arrived yet.
  const showText =
    available &&
    !attempt?.pending &&
    (line.action !== 'forget' || (line.state === 'saved' && until > now));
  const text = showText ? line.text : undefined;
  const action = ACTION_TEXT[line.action];
  const label =
    !available || attempt?.pending
      ? 'Checking automatic memory save…'
      : line.state === 'undone'
        ? 'Memory save undone'
        : text
          ? `${action}: “${text}”`
          : 'Saved to memory · since forgotten';
  return (
    <p className="st-decided st-chat-memory-line">
      <Icon name="sparkle" />
      <span>{label}</span>
      {canUndo && (
        <>
          <span aria-hidden>·</span>
          <button type="button" className="st-memory-link" onClick={() => void undo()}>
            Undo
          </button>
        </>
      )}
      {available && text && line.state !== 'undone' && line.action !== 'forget' && (
        <>
          <span aria-hidden>·</span>
          <OpenMemory label="Edit" onClick={onOpenMemory} />
        </>
      )}
      {available && attempt?.failed && line.state !== 'undone' && (
        <span role="status">Undo is no longer available.</span>
      )}
    </p>
  );
}
