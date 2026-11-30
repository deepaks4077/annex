import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  MacAccessDenied,
  MacEntry,
  MacListing,
  MacPrivacyFolder,
  MacSearch,
} from '@alexagent/protocol';
import { ApiFailure } from '../../api.ts';
import { relativeTime } from '../../shared/format.ts';
import { macAccessDenied, macFiles } from '../../state/mac-files.ts';
import { ShareIcon } from './ShareIcon.tsx';

export const SHARE_LABEL = 'Share a folder or file';

type Location = { path: string | null; privacy?: MacPrivacyFolder | undefined };
type Request =
  { kind: 'browse'; location: Location } | { kind: 'search'; query: string; pastedPath: boolean };
type Page =
  | { kind: 'listing'; listing: MacListing; recent: MacEntry[] }
  | { kind: 'results'; result: MacSearch }
  | { kind: 'waiting'; folder: MacPrivacyFolder | undefined }
  | { kind: 'denied'; denial: MacAccessDenied }
  | { kind: 'error'; message: string };

async function loadPage(request: Request, signal: AbortSignal): Promise<Page> {
  if (request.kind === 'search') {
    return { kind: 'results', result: await macFiles.search(request.query, signal) };
  }
  const { path } = request.location;
  const [listing, recent] = await Promise.all([
    macFiles.list(path, signal),
    path === null ? macFiles.recent(signal) : null,
  ]);
  return { kind: 'listing', listing, recent: recent?.entries ?? [] };
}

export function ShareDialog({
  onShare,
  onClose,
}: {
  onShare: (entry: MacEntry) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const [location, setLocation] = useState<Location>({ path: null });
  const [input, setInput] = useState('');
  const [selection, setSelection] = useState<MacEntry>();
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<{ request: Request; attempt: number; page: Page }>();
  const query = input.trim();
  const request = useMemo<Request>(
    () =>
      query
        ? { kind: 'search', query, pastedPath: /^(?:\/|~(?:\/|$))/.test(query) }
        : { kind: 'browse', location },
    [query, location],
  );

  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    element?.showModal();
    search.current?.focus();
    return () => {
      element?.close();
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const show = (page: Page) => {
      if (!signal.aborted) setResponse({ request, attempt, page });
    };
    const waiting =
      request.kind === 'browse'
        ? window.setTimeout(() => show({ kind: 'waiting', folder: request.location.privacy }), 1000)
        : undefined;
    const load = async () => {
      try {
        show(await loadPage(request, signal));
      } catch (error) {
        const denial = macAccessDenied(error);
        show(
          denial
            ? { kind: 'denied', denial }
            : {
                kind: 'error',
                message:
                  error instanceof ApiFailure && error.code === 'forbidden'
                    ? error.message
                    : 'Annex couldn’t look up files on your Mac.',
              },
        );
      } finally {
        window.clearTimeout(waiting);
      }
    };
    let debounce: number | undefined;
    if (request.kind === 'search' && !request.pastedPath) {
      debounce = window.setTimeout(() => void load(), 180);
    } else {
      void load();
    }
    return () => {
      controller.abort();
      window.clearTimeout(waiting);
      window.clearTimeout(debounce);
    };
  }, [request, attempt]);

  const page = response?.request === request && response.attempt === attempt ? response.page : null;
  const pastedPath = request.kind === 'search' && request.pastedPath;
  const selected =
    selection ??
    (pastedPath && page?.kind === 'results'
      ? page.result.entries.find((entry) => entry.canShare)
      : undefined);
  const go = (next: Location) => {
    setSelection(undefined);
    setInput('');
    setLocation(next);
    search.current?.focus();
  };
  const retry = () => {
    setSelection(undefined);
    setAttempt((n) => n + 1);
    search.current?.focus();
  };
  const rows = (entries: MacEntry[], showPath: boolean) => (
    <ul className="st-share-rows">
      {entries.map((entry) => (
        <ShareRow
          key={entry.path}
          entry={entry}
          selected={entry.path === selected?.path}
          showPath={showPath}
          pastedPath={pastedPath}
          onSelect={() => setSelection(entry)}
          onOpen={() => go({ path: entry.path, privacy: entry.privacy })}
        />
      ))}
    </ul>
  );
  const listing = page?.kind === 'listing' ? page.listing : undefined;
  const denied =
    page?.kind === 'denied' ? [page.denial] : page?.kind === 'results' ? page.result.denied : [];

  return (
    <dialog
      ref={dialog}
      className="st-share-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="st-share-heading">
        <span className="st-share-heading-icon">
          <ShareIcon kind="share" />
        </span>
        <div>
          <h2 id={titleId}>{SHARE_LABEL}</h2>
          <p>
            Alex gets its own copy, in <code>~/shared</code>. Your original is never changed.
          </p>
        </div>
        <button
          type="button"
          className="st-share-close"
          aria-label="Close Share window"
          onClick={onClose}
        >
          ✕
        </button>
      </header>
      <div className="st-share-search">
        <ShareIcon kind="search" />
        <input
          ref={search}
          type="search"
          aria-label="Search, or paste a path"
          placeholder="Search, or paste a path…"
          value={input}
          onChange={(event) => {
            setSelection(undefined);
            setInput(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
        />
      </div>
      {listing?.path && <ShareBreadcrumbs listing={listing} onGo={go} />}
      <div className="st-share-list">
        {page === null && (
          <p className="st-share-status" role="status">
            Looking on your Mac…
          </p>
        )}
        {page?.kind === 'waiting' && (
          <div className="st-share-status" role="status">
            <p>
              <span className="st-share-spinner" aria-hidden="true" />
              Waiting for your Mac…{' '}
              {page.folder ? (
                <>
                  It’s asking whether Annex may see your <strong>{page.folder}</strong> folder.
                  Click <strong>Allow</strong> in your Mac’s message.
                </>
              ) : (
                <>
                  Your Mac may be asking whether Annex can see your files. If you see a message from
                  your Mac, click <strong>Allow</strong>.
                </>
              )}
            </p>
            <p>Your Mac names the app you started Annex from (for example Herdr or Terminal).</p>
          </div>
        )}
        {page?.kind === 'listing' && (
          <>
            {page.recent.length > 0 && (
              <>
                <h3>Shared before</h3>
                {rows(page.recent, true)}
              </>
            )}
            {page.listing.path === null && <h3>On your Mac</h3>}
            {rows(page.listing.entries, page.listing.path === null || page.listing.display === '~')}
            {page.listing.entries.length === 0 && (
              <p className="st-share-status">This folder is empty.</p>
            )}
          </>
        )}
        {page?.kind === 'results' && (
          <>
            {rows(page.result.entries, true)}
            {page.result.entries.length === 0 && denied.length === 0 && (
              <p className="st-share-status" role="status">
                {pastedPath ? 'No shareable item at that path.' : 'No matches found.'}
              </p>
            )}
            {pastedPath && (
              <p className="st-share-status">
                Tip: In Finder, select an item and press ⌥⌘C to copy its path, then paste it here.
              </p>
            )}
            {page.result.partial && (
              <p className="st-share-status" role="status">
                Showing the matches found so far. Try a more specific search.
              </p>
            )}
          </>
        )}
        {denied.map((denial) => (
          <div key={denial.path} className="st-share-notice" role="alert">
            <strong>Your Mac didn’t let Annex see {denial.folder}.</strong>
            <p>
              Open <strong>System Settings → Privacy &amp; Security → Files &amp; Folders</strong>,
              find the app you started Annex from (for example Herdr or Terminal), and turn on
              access
              {denial.privacy ? (
                <>
                  {' '}
                  for <strong>{privacySetting(denial.privacy)}</strong>
                </>
              ) : (
                ' to the folder'
              )}
              . Then come back and try again.
            </p>
          </div>
        ))}
        {page?.kind === 'error' && (
          <p className="st-share-notice" role="alert">
            {page.message}
          </p>
        )}
        {(denied.length > 0 || page?.kind === 'error') && (
          <button type="button" className="st-ghost st-share-retry" onClick={retry}>
            Try again
          </button>
        )}
      </div>
      {listing?.path && listing.display === '~' && (
        <p className="st-share-home-note">
          Your whole home folder can’t be shared. Choose a folder inside instead.
        </p>
      )}
      <footer className="st-share-footer">
        <span>Folders and single files. Share more by opening this again.</span>
        <button type="button" className="st-ghost" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="st-primary"
          disabled={!selected?.canShare}
          onClick={() => {
            if (selected?.canShare) onShare(selected);
          }}
        >
          {selected?.kind === 'file' ? 'Share file' : 'Share folder'}
        </button>
      </footer>
    </dialog>
  );
}

function privacySetting(folder: MacPrivacyFolder): string {
  return folder === 'iCloud Drive' ? folder : `${folder} Folder`;
}

function ShareBreadcrumbs({
  listing,
  onGo,
}: {
  listing: MacListing;
  onGo: (location: Location) => void;
}) {
  const parts = listing.display.split('/');
  const home = parts[0] === '~';
  return (
    <nav className="st-share-breadcrumbs" aria-label="Current folder">
      <button
        type="button"
        className="st-ghost"
        aria-label="Back"
        onClick={() => onGo({ path: listing.parent })}
      >
        ‹
      </button>
      {home ? (
        parts.map((part, index) => {
          const label = index === 0 ? 'Home' : part;
          const path = parts.slice(0, index + 1).join('/');
          return (
            <Fragment key={path}>
              {index > 0 && <span aria-hidden="true">›</span>}
              {index === parts.length - 1 ? (
                <strong aria-current="location">{label}</strong>
              ) : (
                <button type="button" onClick={() => onGo({ path })}>
                  {label}
                </button>
              )}
            </Fragment>
          );
        })
      ) : (
        <strong aria-current="location">{listing.display}</strong>
      )}
    </nav>
  );
}

function ShareRow({
  entry,
  selected,
  showPath,
  pastedPath,
  onSelect,
  onOpen,
}: {
  entry: MacEntry;
  selected: boolean;
  showPath: boolean;
  pastedPath: boolean;
  onSelect: () => void;
  onOpen: () => void;
}) {
  const description = [
    showPath ? entry.display : '',
    entry.sharedAt ? `shared ${relativeTime(entry.sharedAt)}` : '',
    !showPath && entry.size !== undefined ? formatSize(entry.size) : '',
    !showPath && entry.modified
      ? new Date(entry.modified).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <li className="st-share-row" data-selected={selected} data-refused={!entry.canShare}>
      <button
        type="button"
        className="st-share-select"
        disabled={!entry.canShare}
        aria-pressed={selected}
        onClick={onSelect}
      >
        <ShareIcon kind={entry.canShare ? entry.kind : 'lock'} />
        <span className="st-share-row-text">
          <span>
            {pastedPath && entry.kind === 'folder' ? (
              <>
                Go to <strong>{entry.name}</strong>
              </>
            ) : (
              entry.name
            )}
          </span>
          {entry.canShare && description && <small>{description}</small>}
          {!entry.canShare && (
            <small>Can’t be shared{entry.refused ? `: ${entry.refused}` : ''}</small>
          )}
        </span>
        {selected && (
          <span className="st-share-tick" aria-hidden="true">
            ✓
          </span>
        )}
      </button>
      {entry.canBrowse && (
        <button
          type="button"
          className="st-share-open"
          aria-label={`Open ${entry.name}`}
          onClick={onOpen}
        >
          ›
        </button>
      )}
    </li>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const unit = bytes >= 1e9 ? 'GB' : bytes >= 1e6 ? 'MB' : 'KB';
  const size = bytes / (unit === 'GB' ? 1e9 : unit === 'MB' ? 1e6 : 1e3);
  return `${size.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}
