/**
 * Studio's folder bar (step 3): give the conversation one folder, press Finish, review
 * what the agent changed in its copy, Apply it to your real folder, and undo an Apply.
 * The agent only ever works on a copy; your folder changes only when you press Apply.
 */
import { useCallback, useEffect, useState } from 'react';
import type { ChangeSet, Checkpoint, ConversationSummary, Folder } from '@alexagent/protocol';
import { api } from '../../api.ts';
import { relativeTime } from '../../shared/format.ts';
import { useConfirm } from '../../shared/useConfirm.ts';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function FolderChip({ folder }: { folder: Folder }) {
  return (
    <span className="st-chip" title={folder.path}>
      📁 {folder.path.split('/').filter(Boolean).at(-1)} · copy
    </span>
  );
}

export function FolderPanel({
  c,
  running,
  lastCheckpoint,
}: {
  c: ConversationSummary;
  running: boolean;
  lastCheckpoint: Checkpoint | null;
}) {
  if (!c.folder) return <GrantForm id={c.id} running={running} />;
  return <FolderBar c={c} running={running} lastCheckpoint={lastCheckpoint} />;
}

function GrantForm({ id, running }: { id: string; running: boolean }) {
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const grant = async () => {
    if (!path.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await api.grantFolder(id, path.trim());
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="st-folder"
      onSubmit={(e) => {
        e.preventDefault();
        void grant();
      }}
    >
      <label className="st-folder-label" htmlFor={`folder-${id}`}>
        Folder to work on
      </label>
      <input
        id={`folder-${id}`}
        className="st-folder-input"
        type="text"
        placeholder="/Users/you/Receipts"
        value={path}
        onChange={(e) => setPath(e.target.value)}
        disabled={busy}
        spellCheck={false}
      />
      <button type="submit" className="st-primary" disabled={busy || running || !path.trim()}>
        Give access
      </button>
      <p className="st-folder-hint">
        The agent gets its own copy. Your folder changes only when you review and press Apply.
      </p>
      {error && <p className="st-folder-error">{error}</p>}
    </form>
  );
}

function FolderBar({
  c,
  running,
  lastCheckpoint,
}: {
  c: ConversationSummary;
  running: boolean;
  lastCheckpoint: Checkpoint | null;
}) {
  const folder = c.folder;
  const [open, setOpen] = useState(Boolean(c.finishedAt));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changes, setChanges] = useState<ChangeSet | null>(null);
  const [points, setPoints] = useState<Checkpoint[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const reload = useCallback(
    () =>
      Promise.all([api.changes(c.id), api.checkpoints(c.id)]).then(
        ([ch, cp]) => {
          setChanges(ch);
          setPoints(cp);
        },
        (e: unknown) => setError(message(e)),
      ),
    [c.id],
  );

  // Reload when the panel opens, after Finish, and whenever a new undo point appears.
  const checkpointId = lastCheckpoint?.id;
  useEffect(() => {
    if (open) void reload();
  }, [open, reload, c.finishedAt, checkpointId]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  const finish = () =>
    act(async () => {
      const r = await api.finish(c.id);
      setOpen(true);
      if (!r.hasChanges) setNotice('The agent made no changes to the copy.');
    });
  const apply = (version: string) =>
    act(async () => {
      const r = await api.apply(c.id, version);
      setNotice(
        r.applied.length
          ? `Applied ${String(r.applied.length)} file${r.applied.length === 1 ? '' : 's'} to your folder. You can undo this below.`
          : 'Nothing to apply.',
      );
    });

  if (!folder) return null;
  const total = changes
    ? changes.added.length + changes.changed.length + changes.deleted.length
    : 0;
  return (
    <section className="st-folder" aria-label="Folder">
      <div className="st-folder-row">
        <span
          className="st-folder-path"
          title={`${folder.path}\nThe agent sees its copy as ${folder.guestPath}`}
        >
          📁 <code>{folder.displayPath ?? folder.path}</code>
          <span className="st-folder-copy"> · agent works on a copy</span>
        </span>
        <div className="st-folder-tools">
          {c.finishedAt ? (
            <span className="st-tag">Finished</span>
          ) : (
            <button
              type="button"
              className="st-ghost"
              disabled={busy || running}
              title={running ? 'Wait for the agent to stop first' : 'Stop the agent and review'}
              onClick={() => void finish()}
            >
              Finish
            </button>
          )}
          <button type="button" className="st-ghost" onClick={() => setOpen(!open)}>
            {open ? 'Hide review' : 'Review changes'}
          </button>
        </div>
      </div>
      {open && (
        <div className="st-review">
          {changes && (
            <>
              <ChangeList title="New files" paths={changes.added} />
              <ChangeList title="Changed" paths={changes.changed} />
              <ChangeList title="Deleted" paths={changes.deleted} />
              {changes.rejected.length > 0 && (
                <div className="st-review-group">
                  <h4>Won't be applied</h4>
                  <ul>
                    {changes.rejected.map((r) => (
                      <li key={r.path}>
                        <code>{r.path}</code> <span className="st-muted">({r.reason})</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {total === 0 ? (
                <p className="st-muted">
                  Nothing to apply: your folder matches the agent's copy
                  {changes.rejected.length > 0 ? ', apart from the files above' : ''}.
                </p>
              ) : (
                <div className="st-approval-actions">
                  <button
                    type="button"
                    className="st-primary"
                    disabled={busy || running}
                    onClick={() => void apply(changes.version)}
                  >
                    Apply {total} change{total === 1 ? '' : 's'} to my folder
                  </button>
                </div>
              )}
            </>
          )}
          {notice && <p className="st-folder-hint">{notice}</p>}
          {points.length > 0 && (
            <div className="st-review-group">
              <h4>Undo</h4>
              <ul className="st-undo">
                {points.map((p) => (
                  <UndoRow
                    key={p.id}
                    p={p}
                    disabled={busy || running}
                    onRestore={() =>
                      void act(async () => {
                        await api.restore(c.id, p.id);
                        setNotice('Your folder is back to how it was at that point.');
                      })
                    }
                  />
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {error && <p className="st-folder-error">{error}</p>}
    </section>
  );
}

function ChangeList({ title, paths }: { title: string; paths: string[] }) {
  if (paths.length === 0) return null;
  return (
    <div className="st-review-group">
      <h4>{title}</h4>
      <ul>
        {paths.map((p) => (
          <li key={p}>
            <code>{p}</code>
          </li>
        ))}
      </ul>
    </div>
  );
}

function UndoRow({
  p,
  disabled,
  onRestore,
}: {
  p: Checkpoint;
  disabled: boolean;
  onRestore: () => void;
}) {
  const confirm = useConfirm(onRestore);
  return (
    <li>
      <span>
        {p.label} <span className="st-muted">· {relativeTime(p.createdAt)}</span>
      </span>
      <button
        type="button"
        className={`st-ghost ${confirm.armed ? 'is-armed' : ''}`}
        disabled={disabled}
        onClick={confirm.press}
      >
        {confirm.armed ? 'Click again to restore' : 'Restore'}
      </button>
    </li>
  );
}
