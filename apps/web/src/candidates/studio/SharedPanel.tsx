import { useEffect, useId, useRef, useState } from 'react';
import type { SharedEntry, SharedListing } from '@alexagent/protocol';
import { api } from '../../api.ts';
import { formatSize } from '../../shared/format.ts';
import type { ConversationState } from '../../state/conversation-state.ts';
import { Icon } from './Icon.tsx';

const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
const modified = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

export function useSharedListing(id: string, open: boolean, state: ConversationState) {
  const [listing, setListing] = useState<SharedListing>();
  const [error, setError] = useState<string | null>(null);
  const { items, queued, sandbox, connection } = state;
  const queuedIds = queued.map(({ id }) => id).join(',');
  useEffect(() => {
    if (!open) return;
    const request = new AbortController();
    void api.shared(id, request.signal).then(
      (value) => {
        if (request.signal.aborted) return;
        setListing(value);
        setError(null);
      },
      (reason: unknown) => {
        if (request.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : 'Couldn’t load Shared.');
      },
    );
    return () => request.abort();
    // Saved messages, queued messages and computer state changes can all affect the snapshot.
  }, [id, open, items, queuedIds, sandbox, connection]);
  return { listing, error };
}

export function SharedPanel({
  id,
  conversationId,
  agentName,
  asleep,
  listing,
  error,
  onClose,
}: {
  id: string;
  conversationId: string;
  agentName: string;
  asleep: boolean;
  listing: SharedListing | undefined;
  error: string | null;
  onClose: () => void;
}) {
  const heading = useId();
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => close.current?.focus(), []);
  return (
    <aside
      className="st-shared-panel"
      id={id}
      aria-labelledby={heading}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        onClose();
      }}
    >
      <header>
        <h2 id={heading}>Shared</h2>
        <button
          ref={close}
          type="button"
          className="st-share-close st-icon-btn"
          aria-label="Close Shared"
          onClick={onClose}
        >
          <Icon name="x" />
        </button>
      </header>
      <div className="st-shared-content">
        <p>
          Copies inside {agentName}’s computer, in <code>~/shared</code>. Your files on your Mac
          stay as they are.
        </p>
        {listing?.clearsAt != null && (
          <p className="st-shared-clears">
            <Icon name="info" />
            <span>
              {agentName}’s computer will be cleared on{' '}
              <strong>
                <time dateTime={new Date(listing.clearsAt).toISOString()}>
                  {date.format(listing.clearsAt)}
                </time>
              </strong>
              , 3 days after you last used this conversation. Download anything you want to keep.
            </span>
          </p>
        )}
        {asleep && <p>{agentName}’s computer is asleep. Downloading wakes it up.</p>}
        {error && (
          <p className="st-send-error" role="alert">
            {error}
          </p>
        )}
        {!listing && !error && <p role="status">Loading Shared…</p>}
        {listing &&
          (listing.entries.length ? (
            <>
              <SharedGroup
                title="You shared"
                entries={listing.entries.filter((entry) => entry.from === 'you')}
                conversationId={conversationId}
              />
              <SharedGroup
                title={`From ${agentName}`}
                entries={listing.entries.filter((entry) => entry.from === 'alex')}
                conversationId={conversationId}
              />
            </>
          ) : (
            <p className="st-shared-empty">
              Nothing shared yet. Use the paperclip button in the message box to share a folder or
              file.
            </p>
          ))}
        {listing?.entries.some((entry) => entry.from === 'you') && (
          <footer>
            {agentName} can also change the copies you shared. Download one to get {agentName}’s
            version.
          </footer>
        )}
      </div>
    </aside>
  );
}

function SharedGroup({
  title,
  entries,
  conversationId,
}: {
  title: string;
  entries: SharedEntry[];
  conversationId: string;
}) {
  const heading = useId();
  return (
    <section aria-labelledby={heading}>
      <h3 id={heading}>
        {title} <span className="st-count">{entries.length || ''}</span>
      </h3>
      {entries.length === 0 ? (
        <p className="st-shared-empty">No files here yet.</p>
      ) : (
        <ul>
          {entries.map((entry) => (
            <li key={entry.name}>
              <span className="st-shared-icon" aria-hidden="true">
                <Icon name={entry.kind === 'folder' ? 'folder' : 'file'} />
              </span>
              <div className="st-shared-item">
                <div>{entry.name}</div>
                <div className="st-shared-meta">
                  {entry.realPath && (
                    <span className="st-shared-path" title={entry.realPath}>
                      from {entry.realPath}
                    </span>
                  )}
                  {formatSize(entry.size)} ·{' '}
                  <time dateTime={entry.modified}>{modified.format(new Date(entry.modified))}</time>
                </div>
              </div>
              <a
                className="st-ghost st-sm"
                href={api.sharedDownload(conversationId, entry.name)}
                aria-label={`Download ${entry.name}${entry.kind === 'folder' ? ' as .zip' : ''}`}
              >
                {entry.kind === 'folder' ? 'Download .zip' : 'Download'}
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
