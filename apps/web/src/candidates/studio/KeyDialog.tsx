import { useEffect, useId, useRef, useState } from 'react';
import {
  keyError,
  maskedKey,
  serviceName,
  type KeyActions,
  type KeyCard,
  type KeyService,
  type KeyTestResult,
} from './account-types.ts';
import { money } from '../../shared/format.ts';
import { SaveKeyRequest } from '@alexagent/protocol';

/** A native modal traps focus; the password lives only in its input and short-lived request. */
export function KeyDialog({
  service,
  card,
  actions,
  onClose,
  onSaved,
}: {
  service: KeyService;
  card: KeyCard;
  actions: KeyActions;
  onClose: () => void;
  onSaved: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const testedKey = useRef('');
  const saving = useRef(false);
  const generation = useRef({ value: 0, active: true });
  const [hasKey, setHasKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<KeyTestResult>();
  const [saveError, setSaveError] = useState(false);
  const id = useId();
  useEffect(() => {
    const element = dialog.current;
    const lifecycle = generation.current;
    lifecycle.active = true;
    const field = input.current;
    const restore = document.activeElement as HTMLElement | null;
    element?.showModal();
    field?.focus();
    return () => {
      lifecycle.active = false;
      lifecycle.value++;
      testedKey.current = '';
      if (field) field.value = '';
      element?.close();
      restore?.focus();
    };
  }, []);
  const test = async () => {
    const key = input.current?.value.trim() ?? '';
    if (!key || busy || card.setByEnvironment) return;
    if (!SaveKeyRequest.safeParse({ key }).success) {
      setResult({ ok: false, code: 'key_refused' });
      return;
    }
    const request = ++generation.current.value;
    testedKey.current = '';
    setBusy(true);
    setResult(undefined);
    setSaveError(false);
    try {
      const next = await actions.test(service, key);
      if (!generation.current.active || generation.current.value !== request) return;
      if (next.ok && input.current?.value.trim() === key) testedKey.current = key;
      setResult(next);
    } catch {
      if (generation.current.active && generation.current.value === request)
        setResult({ ok: false, code: 'network' });
    } finally {
      if (generation.current.active && generation.current.value === request) setBusy(false);
    }
  };
  const save = async () => {
    const key = input.current?.value.trim() ?? '';
    if (!key || busy || card.setByEnvironment || !result?.ok || testedKey.current !== key) return;
    saving.current = true;
    setBusy(true);
    setSaveError(false);
    try {
      await actions.save(service, key);
      testedKey.current = '';
      if (input.current) input.current.value = '';
      if (!generation.current.active) return;
      onSaved();
      onClose();
    } catch {
      saving.current = false;
      if (!generation.current.active) return;
      setSaveError(true);
      setBusy(false);
    }
  };
  const name = serviceName(service);
  return (
    <dialog
      ref={dialog}
      className="st-key-dialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-privacy`}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!saving.current) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <h2 id={`${id}-title`}>
        {card.last4 ? 'Change' : 'Add'} {name} key
      </h2>
      {card.last4 && <p className="st-account-muted">Current key {maskedKey(card.last4)}</p>}
      {card.setByEnvironment && (
        <p className="st-account-muted">Set when Annex was started · read-only</p>
      )}
      <p>
        <a
          href={
            service === 'openrouter' ? 'https://openrouter.ai/settings/keys' : 'https://tinyfish.ai'
          }
          target="_blank"
          rel="noreferrer"
        >
          Get {service === 'openrouter' ? 'an' : 'a'} {name} key ↗
        </a>
      </p>
      <p className="st-account-muted">Sign in → Keys → Create key, then copy it.</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void test();
        }}
      >
        <label htmlFor={`${id}-key`}>Paste your {name} key</label>
        <div className="st-account-actions">
          <input
            ref={input}
            id={`${id}-key`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            disabled={busy || card.setByEnvironment}
            placeholder="Paste your key"
            onChange={(event) => {
              testedKey.current = '';
              setResult(undefined);
              setSaveError(false);
              setHasKey(Boolean(event.target.value.trim()));
            }}
          />
          <button
            type="submit"
            className="st-ghost"
            disabled={busy || card.setByEnvironment || !hasKey}
          >
            {busy ? 'Working…' : 'Test'}
          </button>
        </div>
        <p id={`${id}-privacy`} className="st-account-muted">
          Your key is kept in your Mac’s Keychain. It’s never shown again in full.
        </p>
        {result && (
          <p role="status" className={result.ok ? 'st-account-success' : 'st-account-warning'}>
            {result.ok
              ? `Connected.${result.creditUsd === undefined ? '' : ` This key has ${money(result.creditUsd)} left of its limit.`}`
              : keyError(result.code, service)}
          </p>
        )}
        {saveError && <p role="alert">Couldn’t save your key in the Keychain. Try Save again.</p>}
        <div className="st-dialog-buttons">
          <button type="button" className="st-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="st-primary"
            disabled={busy || card.setByEnvironment || !result?.ok}
            onClick={() => void save()}
          >
            Save
          </button>
        </div>
      </form>
    </dialog>
  );
}
