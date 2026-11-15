import { useState } from 'react';
import { MAX_TITLE_LENGTH } from '@alexagent/protocol';
import { actions } from '../state/hooks.ts';

type Props = {
  id: string;
  title: string;
  className?: string;
  editing?: boolean;
  onDone?: () => void;
};

/** Click (or double-click, per candidate) to rename; Enter saves, Escape cancels. */
export function EditableTitle({ id, title, className, editing: forced, onDone }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const active = forced ?? editing;
  const finish = (save: boolean) => {
    if (save && draft.trim() && draft.trim() !== title) void actions.rename(id, draft);
    setEditing(false);
    onDone?.();
  };
  if (!active) {
    return (
      <button
        type="button"
        className={`title-button ${className ?? ''}`}
        title="Rename"
        onClick={() => {
          setDraft(title);
          setEditing(true);
        }}
      >
        {title}
      </button>
    );
  }
  return (
    <input
      className={`title-input ${className ?? ''}`}
      aria-label="Conversation name"
      value={draft}
      maxLength={MAX_TITLE_LENGTH}
      autoFocus
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(true);
        if (e.key === 'Escape') finish(false);
      }}
    />
  );
}
