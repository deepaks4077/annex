import { useEffect, useId, useRef, useState } from 'react';

/** Explicit confirmation for the copy of Annex currently serving this page. */
export function RemoveDataDialog({
  onClose,
  onRemove,
}: {
  onClose: () => void;
  onRemove: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const id = useId();
  useEffect(() => {
    const element = dialog.current;
    const restore = document.activeElement as HTMLElement | null;
    element?.showModal();
    element?.querySelector('input')?.focus();
    return () => {
      element?.close();
      restore?.focus();
    };
  }, []);
  const remove = async () => {
    if (confirmation !== 'delete' || busy) return;
    setBusy(true);
    setError(false);
    try {
      await onRemove();
    } catch {
      setError(true);
      setBusy(false);
    }
  };
  return (
    <dialog
      ref={dialog}
      className="st-key-dialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description`}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <h2 id={`${id}-title`}>Remove all Annex data?</h2>
      <p id={`${id}-description`}>
        Deletes every conversation, Alex’s computers, folder copies, and the keys Annex saved. Your
        own folders aren’t touched. This can’t be undone.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void remove();
        }}
      >
        <label htmlFor={`${id}-confirm`}>Type delete to confirm</label>
        <input
          id={`${id}-confirm`}
          value={confirmation}
          onChange={(event) => setConfirmation(event.target.value)}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
        />
        {error && <p role="alert">Couldn’t finish removing the data. Try again.</p>}
        <div className="st-dialog-buttons">
          <button type="button" className="st-ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="st-primary st-remove-data"
            disabled={busy || confirmation !== 'delete'}
          >
            {busy ? 'Removing…' : 'Remove all data'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
