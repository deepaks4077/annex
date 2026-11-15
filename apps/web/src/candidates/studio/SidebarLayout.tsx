import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { SIDEBAR_DEFAULT_PX, SIDEBAR_MIN_PX, sidebarSize } from './sidebar-size.ts';
import { isConversationSearchShortcut } from './conversation-list.ts';
import type { PaperTheme } from './paper-theme.ts';

const STORAGE_KEY = 'alexagent.studio.sidebar';
const STEP_PX = 16;

type Preference = { width: number; collapsed: boolean };
function loadPreference(): Preference {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (saved && typeof saved === 'object' && 'width' in saved && 'collapsed' in saved) {
      if (
        typeof saved.width === 'number' &&
        Number.isFinite(saved.width) &&
        typeof saved.collapsed === 'boolean'
      )
        return { width: saved.width, collapsed: saved.collapsed };
    }
  } catch {
    // Storage can be disabled, full, or contain an old value.
  }
  return { width: SIDEBAR_DEFAULT_PX, collapsed: false };
}

const SidebarContext = createContext<{
  expanded: boolean;
  id: string;
  toggle: () => void;
} | null>(null);

export function SidebarToggle() {
  const sidebar = useContext(SidebarContext);
  if (!sidebar) return null;
  const label = sidebar.expanded ? 'Hide conversations' : 'Show conversations';
  return (
    <button
      id={`${sidebar.id}-toggle`}
      type="button"
      className="st-sidebar-toggle st-ghost"
      aria-label={label}
      aria-expanded={sidebar.expanded}
      aria-controls={sidebar.id}
      aria-keyshortcuts="Meta+Backslash Control+Backslash"
      title={`${label} (⌘\\ / Ctrl+\\)`}
      onClick={sidebar.toggle}
    >
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
        <rect x="1.5" y="2.5" width="15" height="13" rx="2" stroke="currentColor" />
        <path d="M6.5 3v12" stroke="currentColor" />
      </svg>
      <span>{label}</span>
    </button>
  );
}

export function SidebarLayout({
  sidebar,
  children,
  theme,
}: {
  sidebar: (closeOverlay: () => void) => ReactNode;
  children: ReactNode;
  theme: PaperTheme;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const id = useId();
  const [preference, setPreference] = useState(loadPreference);
  const [appWidth, setAppWidth] = useState(window.innerWidth);
  const [overlay, setOverlay] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [searchRequest, setSearchRequest] = useState(0);
  const drag = useRef<{ pointerId: number; offset: number } | null>(null);
  const size = sidebarSize(preference.width, appWidth);
  const expanded = size.narrow ? overlay : !preference.collapsed;

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => {
      // Browser surfaces can briefly hide the app while resizing their viewport.
      const width = root.getBoundingClientRect().width || window.innerWidth;
      setAppWidth(width);
      setOverlay(false);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(preference));
    } catch {
      // The controls still work without persistence.
    }
  }, [preference]);

  const closeOverlay = useCallback(() => setOverlay(false), []);
  const toggle = useCallback(() => {
    document.getElementById(`${id}-toggle`)?.focus();
    if (size.narrow) setOverlay((open) => !open);
    else setPreference((saved) => ({ ...saved, collapsed: !saved.collapsed }));
  }, [size.narrow, id]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (isConversationSearchShortcut(event)) {
        event.preventDefault();
        if (size.narrow) setOverlay(true);
        else setPreference((saved) => ({ ...saved, collapsed: false }));
        setSearchRequest((request) => request + 1);
      } else if ((event.metaKey || event.ctrlKey) && !event.altKey && event.code === 'Backslash') {
        event.preventDefault();
        if (!event.repeat) toggle();
      } else if (event.key === 'Escape' && overlay) {
        event.preventDefault();
        closeOverlay();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggle, overlay, closeOverlay, size.narrow]);

  useEffect(() => {
    if (!searchRequest || !expanded) return;
    // Run after the overlay's initial-focus effect when the shortcut opens a narrow sidebar.
    const frame = requestAnimationFrame(() =>
      rootRef.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [searchRequest, expanded]);

  useEffect(() => {
    if (!overlay) return;
    panelRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    return () => document.getElementById(`${id}-toggle`)?.focus();
  }, [overlay, id]);

  const resize = (width: number) => {
    setPreference((saved) => ({ ...saved, width: sidebarSize(width, appWidth).width }));
  };
  const onSeparatorKey = (event: KeyboardEvent) => {
    const widths: Record<string, number> = {
      ArrowLeft: size.width - STEP_PX,
      ArrowRight: size.width + STEP_PX,
      Home: SIDEBAR_MIN_PX,
      End: size.max,
    };
    const width = widths[event.key];
    if (width !== undefined) {
      event.preventDefault();
      resize(width);
    }
  };
  const trapFocus = (event: KeyboardEvent<HTMLElement>) => {
    if (!overlay || event.key !== 'Tab') return;
    const buttons = Array.from(
      panelRef.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), [tabindex="0"]',
      ) ?? [],
    ).filter((element) => element.getClientRects().length > 0);
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };

  return (
    <SidebarContext.Provider value={{ expanded, id, toggle }}>
      <div
        ref={rootRef}
        data-theme={theme}
        className={`ui-studio st-layout ${expanded && !size.narrow ? 'st-sidebar-open' : ''} ${overlay ? 'st-sidebar-overlay' : ''} ${dragging ? 'st-resizing' : ''}`}
        style={
          {
            '--sidebar-width': `${size.width}px`,
            '--sidebar-overlay-width': `${Math.min(Math.max(SIDEBAR_MIN_PX, preference.width), appWidth)}px`,
          } as CSSProperties
        }
      >
        {overlay && (
          <button
            className="st-sidebar-backdrop"
            type="button"
            aria-label="Hide conversations"
            tabIndex={-1}
            onClick={closeOverlay}
          />
        )}
        {expanded && (
          <aside
            id={id}
            ref={panelRef}
            className="st-sidebar"
            role={overlay ? 'dialog' : undefined}
            aria-modal={overlay ? true : undefined}
            aria-label="Conversations"
            onKeyDown={trapFocus}
          >
            {overlay && (
              <button className="st-overlay-close st-ghost" type="button" onClick={closeOverlay}>
                Hide conversations
              </button>
            )}
            {sidebar(closeOverlay)}
          </aside>
        )}
        {expanded && !size.narrow && (
          <div
            className="st-sidebar-resizer"
            role="separator"
            tabIndex={0}
            aria-label="Conversation sidebar width"
            aria-orientation="vertical"
            aria-controls={id}
            aria-valuemin={SIDEBAR_MIN_PX}
            aria-valuemax={size.max}
            aria-valuenow={size.width}
            aria-valuetext={`${Math.round(size.width)} pixels`}
            title="Drag to resize. Double-click to reset."
            onKeyDown={onSeparatorKey}
            onDoubleClick={() => resize(SIDEBAR_DEFAULT_PX)}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.currentTarget.focus();
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { pointerId: event.pointerId, offset: event.clientX - size.width };
              setDragging(true);
            }}
            onPointerMove={(event) => {
              if (drag.current?.pointerId === event.pointerId)
                resize(event.clientX - drag.current.offset);
            }}
            onPointerUp={(event) => {
              event.currentTarget.releasePointerCapture(event.pointerId);
            }}
            onLostPointerCapture={() => {
              drag.current = null;
              setDragging(false);
            }}
          />
        )}
        <div className="st-content" inert={overlay}>
          {children}
        </div>
      </div>
    </SidebarContext.Provider>
  );
}
