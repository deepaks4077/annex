import { useState } from 'react';
import type { ConversationSummary, Folder } from '@alexagent/protocol';
import { api } from '../../api.ts';
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function FolderChip({ folder }: { folder: Folder }) {
  return (
    <span className="st-chip" title={folder.path}>
      📁 {folder.path.split('/').filter(Boolean).at(-1)} · copy
    </span>
  );
}

export function FolderPanel({ c, running }: { c: ConversationSummary; running: boolean }) {
  const folder = c.folder;
  if (!folder) return <GrantForm id={c.id} running={running} />;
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
      </div>
    </section>
  );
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
      <p className="st-folder-hint">The agent’s changes stay in its own copy.</p>
      {error && <p className="st-folder-error">{error}</p>}
    </form>
  );
}
