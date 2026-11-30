import { useEffect, useId, useRef, useState } from 'react';
import type { ModelInfo } from '@alexagent/protocol';
import { money } from '../../shared/format.ts';
import { memoryModelWarning } from './memory-client.ts';
import type { MemoryLoad } from './use-memory.ts';
import './memory.css';

/** Default and recently used models; the full searchable catalog lives in Settings (step 4). */
export function ModelDialog({
  models,
  selected,
  memory,
  onSelect,
  onMore,
  onClose,
}: {
  models: readonly ModelInfo[];
  selected: string;
  memory?: MemoryLoad;
  onSelect: (id: string) => Promise<void>;
  onMore: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const id = useId();
  const checkingMemory = !!memory && !memory.view && !memory.error;
  useEffect(() => {
    const element = dialog.current;
    const restore = document.activeElement as HTMLElement | null;
    element?.showModal();
    element?.querySelector<HTMLInputElement>('input:checked')?.focus();
    return () => {
      element?.close();
      restore?.focus();
    };
  }, []);
  const choose = async (model: string) => {
    setBusy(true);
    setError(false);
    try {
      await onSelect(model);
      onClose();
    } catch {
      setBusy(false);
      setError(true);
    }
  };
  return (
    <dialog
      ref={dialog}
      className="st-key-dialog st-model-dialog"
      aria-labelledby={`${id}-title`}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <h2 id={`${id}-title`}>Model for this conversation</h2>
      <p className="st-account-muted">Changing models keeps this conversation’s spending.</p>
      {checkingMemory && (
        <p className="st-account-muted" role="status">
          Checking which memories fit…
        </p>
      )}
      {memory?.error && (
        <p className="st-account-muted" role="status">
          Couldn’t check which memories fit.
        </p>
      )}
      <div className="st-settings-models" role="group" aria-label="Models">
        {models.map((model) => {
          const warning = memoryModelWarning(memory?.view, model);
          return (
            <label key={model.id} className="st-settings-model">
              <input
                type="radio"
                name={`${id}-model`}
                checked={model.id === selected}
                disabled={busy || checkingMemory}
                onChange={() => void choose(model.id)}
              />
              <span>
                <strong>{model.label}</strong>
                <small>{model.tested ? 'Tested with Alex' : 'Not yet tested with Alex'}</small>
                {model.priceHint && (
                  <small>About {money(model.priceHint.perAnswerUsd)} per answer</small>
                )}
                {warning && <small className="st-memory-warning">{warning}</small>}
              </span>
            </label>
          );
        })}
      </div>
      <button type="button" className="st-ghost" disabled={busy} onClick={onMore}>
        More models…
      </button>
      {error && (
        <p role="alert">That model isn’t available right now. Pick another model or try again.</p>
      )}
      <div className="st-dialog-buttons">
        <button type="button" className="st-ghost" disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </div>
    </dialog>
  );
}
