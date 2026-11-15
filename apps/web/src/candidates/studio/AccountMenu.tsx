import { versionLabel } from '../../version.ts';
import { useEffect, useId, useRef, useState } from 'react';
import type { AppSettings } from '@alexagent/protocol';
import { money } from '../../shared/format.ts';
import {
  accountInitials,
  connectionText,
  keyError,
  maskedKey,
  menuFocusIndex,
  type KeyCard,
  type KeyService,
  type SettingsSection,
} from './account-types.ts';
import type { PaperTheme } from './paper-theme.ts';

export type AccountMenuProps = {
  name: string;
  openrouter: KeyCard;
  tinyfish: KeyCard;
  settings: AppSettings | undefined;
  modelName: string;
  version: string;
  theme: PaperTheme;
  onTheme: (theme: PaperTheme) => void;
  onKey: (service: KeyService) => void;
  onSettings: (section: SettingsSection) => void;
  onPrivacy: () => void;
};
export function AccountMenu(props: AccountMenuProps) {
  const [open, setOpen] = useState(false);
  const row = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const focusLast = useRef(false);
  const id = useId();
  const close = (restore = true) => {
    setOpen(false);
    if (restore) row.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const items = menu.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)');
    items?.[focusLast.current ? items.length - 1 : 0]?.focus();
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return (
    <div className="st-account" ref={root}>
      <button
        type="button"
        ref={row}
        className="st-account-row"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          focusLast.current = false;
          setOpen(!open);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            focusLast.current = event.key === 'ArrowUp';
            setOpen(true);
          }
        }}
      >
        <span className="st-account-avatar" aria-hidden>
          {props.name.trim() ? (
            accountInitials(props.name)
          ) : (
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none">
              <circle cx="12" cy="8" r="3" stroke="currentColor" />
              <path d="M5 21v-3a7 7 0 0 1 14 0v3" stroke="currentColor" />
            </svg>
          )}
        </span>
        <span className="st-account-identity">
          <strong>{props.name.trim() || 'You'}</strong>
          <small className={props.openrouter.status === 'connected' ? '' : 'st-account-warning'}>
            <i
              className={`st-account-dot ${props.openrouter.status === 'connected' ? '' : 'is-warning'}`}
            />
            {connectionText(props.openrouter)}
          </small>
        </span>
        <span className="st-account-chevron" aria-hidden>
          ⌃
        </span>
      </button>
      {open && (
        <div
          ref={menu}
          id={id}
          className="st-account-menu"
          role="menu"
          aria-label="Account"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              close();
              return;
            }
            if (event.key === 'Tab') {
              close(false);
              return;
            }
            const items = Array.from(
              menu.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ??
                [],
            );
            const next = menuFocusIndex(
              event.key,
              items.indexOf(document.activeElement as HTMLElement),
              items.length,
            );
            if (next !== undefined) {
              event.preventDefault();
              items[next]?.focus();
            }
          }}
        >
          <AccountMenuContent
            {...props}
            onKey={(service) => {
              close();
              props.onKey(service);
            }}
            onSettings={(section) => {
              close();
              props.onSettings(section);
            }}
            onPrivacy={() => {
              close();
              props.onPrivacy();
            }}
          />
        </div>
      )}
    </div>
  );
}

/** Kept presentational so connection and accessibility states can be checked without a browser. */
export function AccountMenuContent(props: AccountMenuProps) {
  const budget = props.settings?.budget;
  return (
    <>
      <div className="st-account-group">
        <span className="st-account-caption">AI service</span>
        <div className="st-account-service">
          <strong>OpenRouter</strong>
          <span
            className={
              props.openrouter.status === 'connected' ? 'st-account-success' : 'st-account-warning'
            }
          >
            {props.openrouter.status === 'connected'
              ? 'Connected'
              : props.openrouter.status === 'key-refused'
                ? 'Key refused'
                : props.openrouter.status === 'no-credit'
                  ? 'No credit left'
                  : 'Not connected'}
            {props.openrouter.last4 ? ` · key ${maskedKey(props.openrouter.last4)}` : ''}
          </span>
        </div>
        {props.openrouter.problem && (
          <p className="st-account-warning">{keyError(props.openrouter.problem, 'openrouter')}</p>
        )}
        {props.openrouter.setByEnvironment && (
          <p className="st-account-muted">Set when Annex was started · read-only</p>
        )}
        <button
          role="menuitem"
          tabIndex={-1}
          disabled={props.openrouter.setByEnvironment}
          onClick={() => props.onKey('openrouter')}
        >
          {props.openrouter.last4 ? 'Change OpenRouter key…' : 'Add OpenRouter key…'}
          <span aria-hidden>›</span>
        </button>
        <button role="menuitem" tabIndex={-1} onClick={() => props.onSettings('ai')}>
          Model: {props.modelName}
          <span aria-hidden>›</span>
        </button>
        <button role="menuitem" tabIndex={-1} onClick={() => props.onSettings('ai')}>
          More settings<span aria-hidden>›</span>
        </button>
      </div>
      <div className="st-account-group">
        <span className="st-account-caption">Web search · TinyFish</span>
        <p className="st-account-muted">
          {props.tinyfish.status === 'connected' && props.settings?.webSearch
            ? `On · key ${maskedKey(props.tinyfish.last4)}`
            : props.tinyfish.problem
              ? keyError(props.tinyfish.problem, 'tinyfish')
              : props.tinyfish.last4
                ? 'Off · web search is turned off'
                : 'Off: no TinyFish key, so Alex can’t search the web'}
        </p>
        <button
          role="menuitem"
          tabIndex={-1}
          disabled={props.tinyfish.setByEnvironment}
          onClick={() => props.onKey('tinyfish')}
        >
          {props.tinyfish.last4 ? 'Change TinyFish key…' : 'Add TinyFish key…'}
          <span aria-hidden>›</span>
        </button>
      </div>
      <div className="st-account-group">
        <button role="menuitem" tabIndex={-1} onClick={() => props.onSettings('spending')}>
          <span>
            Today’s spending{' '}
            <strong>
              {budget ? `${money(budget.todayUsd)} of ${money(budget.dailyCapUsd)}` : 'Loading…'}
            </strong>
          </span>
          <span>Limits ›</span>
        </button>
        {budget && (
          <meter
            className="st-account-meter"
            min={0}
            max={Math.max(budget.dailyCapUsd, 0.01)}
            value={budget.todayUsd}
            aria-label="Today's spending"
          />
        )}
      </div>
      <div className="st-account-group">
        <button role="menuitem" tabIndex={-1} onClick={() => props.onSettings('ai')}>
          Settings…<kbd>⌘,</kbd>
        </button>
        <div className="st-account-appearance" role="group" aria-label="Appearance">
          <span>Appearance</span>
          {(['system', 'light', 'dark'] as const).map((theme) => (
            <button
              key={theme}
              role="menuitemradio"
              tabIndex={-1}
              aria-checked={props.theme === theme}
              onClick={() => props.onTheme(theme)}
            >
              {theme.charAt(0).toUpperCase() + theme.slice(1)}
            </button>
          ))}
        </div>
        <button role="menuitem" tabIndex={-1} onClick={props.onPrivacy}>
          Privacy<span aria-hidden>›</span>
        </button>
      </div>
      <p className="st-account-version">{versionLabel(props.version)}</p>
    </>
  );
}
