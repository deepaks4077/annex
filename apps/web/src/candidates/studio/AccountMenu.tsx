import { versionLabel } from '../../version.ts';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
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
import { Icon, type IconName } from './Icon.tsx';

export type AccountMenuProps = {
  name: string;
  openrouter: KeyCard;
  tinyfish: KeyCard;
  settings: AppSettings | undefined;
  memoryCount?: number | undefined;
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
        <Avatar name={props.name} />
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
          <Icon name="chevUp" />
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

/**
 * One row of the menu: an icon, a line of text with an optional second line, and a hint on the
 * right. `label` (when given) is the row's spoken name, and the second line its description.
 */
function MenuItem({
  icon,
  label,
  sub,
  subClass,
  aside,
  disabled,
  onClick,
  children,
}: {
  icon: IconName;
  label?: string;
  sub?: ReactNode;
  subClass?: string | undefined;
  aside?: ReactNode;
  disabled?: boolean | undefined;
  onClick: () => void;
  children: ReactNode;
}) {
  const subId = useId();
  return (
    <button
      role="menuitem"
      tabIndex={-1}
      className="st-menu-item"
      aria-label={label}
      aria-describedby={label && sub ? subId : undefined}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} />
      <span className="st-menu-text">
        {children}
        {sub && (
          <small id={subId} className={subClass}>
            {sub}
          </small>
        )}
      </span>
      {aside ?? (
        <span className="st-menu-aside" aria-hidden>
          <Icon name="chev" size={14} />
        </span>
      )}
    </button>
  );
}

/** Your initials, or a person outline when you haven't given a name. */
function Avatar({ name }: { name: string }) {
  return (
    <span className="st-account-avatar" aria-hidden>
      {name.trim() ? (
        accountInitials(name)
      ) : (
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none">
          <circle cx="12" cy="8" r="3" stroke="currentColor" />
          <path d="M5 21v-3a7 7 0 0 1 14 0v3" stroke="currentColor" />
        </svg>
      )}
    </span>
  );
}

const ok = (good: boolean) => (
  <i className={`st-account-dot ${good ? '' : 'is-warning'}`} aria-hidden />
);

/** Kept presentational so connection and accessibility states can be checked without a browser. */
export function AccountMenuContent(props: AccountMenuProps) {
  const budget = props.settings?.budget;
  const connected = props.openrouter.status === 'connected';
  const searching = props.tinyfish.status === 'connected' && props.settings?.webSearch === true;
  const name = props.name.trim();
  return (
    <>
      <div className="st-menu-head">
        <Avatar name={name} />
        <span>
          <strong>{name || 'You'}</strong>
          <small>Annex on this Mac</small>
        </span>
      </div>
      <div className="st-account-group">
        <span className="st-account-caption">AI service</span>
        <MenuItem
          icon="sparkle"
          label={props.openrouter.last4 ? 'Change OpenRouter key…' : 'Add OpenRouter key…'}
          sub={
            <>
              {ok(connected)}
              {connected
                ? 'Connected'
                : props.openrouter.status === 'key-refused'
                  ? 'Key refused'
                  : props.openrouter.status === 'no-credit'
                    ? 'No credit left'
                    : 'Not connected'}
              {props.openrouter.last4 ? ` · key ${maskedKey(props.openrouter.last4)}` : ''}
            </>
          }
          subClass={connected ? undefined : 'st-account-warning'}
          aside={
            <span className="st-menu-aside" aria-hidden>
              {props.openrouter.last4 ? 'Change…' : 'Add…'}
            </span>
          }
          disabled={props.openrouter.setByEnvironment}
          onClick={() => props.onKey('openrouter')}
        >
          OpenRouter
        </MenuItem>
        {props.openrouter.problem && (
          <p className="st-account-warning">{keyError(props.openrouter.problem, 'openrouter')}</p>
        )}
        {props.openrouter.setByEnvironment && (
          <p className="st-account-muted">Set when Annex was started · read-only</p>
        )}
        <MenuItem icon="cpu" sub={props.modelName} onClick={() => props.onSettings('ai')}>
          Model
        </MenuItem>
        <span className="st-account-caption">Web search</span>
        <MenuItem
          icon="globe"
          label={props.tinyfish.last4 ? 'Change TinyFish key…' : 'Add TinyFish key…'}
          sub={
            <>
              {props.tinyfish.last4 && ok(searching)}
              {searching
                ? `On · key ${maskedKey(props.tinyfish.last4)}`
                : props.tinyfish.problem
                  ? keyError(props.tinyfish.problem, 'tinyfish')
                  : props.tinyfish.last4
                    ? 'Off · web search is turned off'
                    : 'Off: no TinyFish key, so Alex can’t search the web'}
            </>
          }
          aside={
            <span className="st-menu-aside" aria-hidden>
              {props.tinyfish.last4 ? 'Change…' : 'Add…'}
            </span>
          }
          disabled={props.tinyfish.setByEnvironment}
          onClick={() => props.onKey('tinyfish')}
        >
          TinyFish
        </MenuItem>
      </div>
      <div className="st-account-group">
        <MenuItem
          icon="coin"
          sub={
            budget && (
              <meter
                className="st-account-meter"
                min={0}
                max={Math.max(budget.dailyCapUsd, 0.01)}
                value={budget.todayUsd}
                aria-label="Today's spending"
              />
            )
          }
          aside={
            <span className="st-menu-aside" aria-hidden>
              Limits
            </span>
          }
          onClick={() => props.onSettings('spending')}
        >
          Today: {budget ? `${money(budget.todayUsd)} of ${money(budget.dailyCapUsd)}` : 'Loading…'}
        </MenuItem>
        <MenuItem icon="sparkle" onClick={() => props.onSettings('memory')}>
          {props.memoryCount === undefined
            ? 'Memory'
            : `Memory: ${props.memoryCount} ${props.memoryCount === 1 ? 'thing' : 'things'}`}
        </MenuItem>
      </div>
      <div className="st-account-group">
        <MenuItem
          icon="sliders"
          aside={<kbd className="st-menu-aside">⌘,</kbd>}
          onClick={() => props.onSettings('ai')}
        >
          Settings…
        </MenuItem>
        <div className="st-account-appearance" role="group" aria-label="Appearance">
          <span>Appearance</span>
          <span className="st-seg">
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
          </span>
        </div>
        <MenuItem
          icon="shield"
          sub="What stays on your Mac, and what’s sent"
          aside={false}
          onClick={props.onPrivacy}
        >
          Privacy
        </MenuItem>
      </div>
      <p className="st-account-version">{versionLabel(props.version)}</p>
    </>
  );
}
