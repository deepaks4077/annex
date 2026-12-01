import type { MemoryLine } from '@alexagent/protocol';
import type { SqlDatabase } from '../runtime/sqlite.ts';
import type { StoredMemory } from './store.ts';

export type AutoLine = Extract<MemoryLine, { kind: 'auto' }>;
type UndoRow = {
  id: string;
  conversation_id: string;
  kind: AutoLine['action'];
  memory_id: string;
  before: string | null;
  after_version: number | null;
  after_revision: number;
  expires_at: string;
};
type AutomaticWrite = {
  id: string;
  conversation: string;
  toolCallId: string;
  action: AutoLine['action'];
  memoryId: string;
  before: StoredMemory | undefined;
  afterVersion: number | undefined;
  revision: number;
  at: string;
  expiresAt: string;
};
type AutoLineRow = {
  id: string;
  conversation_id: string;
  tool_call_id: string;
  action: AutoLine['action'];
  memory_id: string;
  state: AutoLine['state'];
  undo_until: string | null;
  text: string | null;
  before: string | null;
};

const AUTO_LINE_SELECT = `
  SELECT l.id, l.conversation_id, l.tool_call_id, l.action, l.memory_id, l.state,
         u.expires_at AS undo_until, m.text, u.before
  FROM memory_lines l
  LEFT JOIN memories m ON m.id = l.memory_id
  LEFT JOIN memory_undo u ON u.id = l.id AND u.expires_at > ?
`;

export class UndoStore {
  private readonly db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  insert({
    id,
    conversation,
    toolCallId,
    action,
    memoryId,
    before,
    afterVersion,
    revision,
    at,
    expiresAt,
  }: AutomaticWrite): void {
    this.db
      .query(
        `
      INSERT INTO memory_undo
        (id, conversation_id, kind, memory_id, before, after_version, after_revision, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        id,
        conversation,
        action,
        memoryId,
        before ? JSON.stringify(before) : null,
        afterVersion ?? null,
        revision,
        expiresAt,
      );
    this.db
      .query(
        `
      INSERT INTO memory_lines (id, conversation_id, kind, action, tool_call_id, memory_id, state, at)
      VALUES (?, ?, 'auto', ?, ?, ?, 'saved', ?)
    `,
      )
      .run(id, conversation, action, toolCallId, memoryId, at);
  }

  get(id: string): UndoRow | undefined {
    return (
      this.db.query<UndoRow, [string]>('SELECT * FROM memory_undo WHERE id = ?').get(id) ??
      undefined
    );
  }

  remove(id: string, state: 'undone' | 'expired'): void {
    this.db.query('UPDATE memory_lines SET state = ? WHERE id = ?').run(state, id);
    this.db.query('DELETE FROM memory_undo WHERE id = ?').run(id);
  }

  expireMemory(id: string): void {
    this.db
      .query(
        `
      UPDATE memory_lines SET state = 'expired' WHERE id IN (
        SELECT id FROM memory_undo WHERE memory_id = ?
      )
    `,
      )
      .run(id);
    this.db.query('DELETE FROM memory_undo WHERE memory_id = ?').run(id);
  }

  expireAll(): string[] {
    const lines = this.db
      .query<{ id: string }, []>(
        "UPDATE memory_lines SET state = 'expired' WHERE id IN (SELECT id FROM memory_undo) RETURNING id",
      )
      .all();
    this.db.query('DELETE FROM memory_undo').run();
    return lines.map(({ id }) => id);
  }

  expireDue(now: string): string[] {
    const ids = this.db
      .query<{ id: string }, [string]>(
        'SELECT id FROM memory_undo WHERE expires_at <= ? ORDER BY expires_at',
      )
      .all(now);
    for (const { id } of ids) this.remove(id, 'expired');
    return ids.map(({ id }) => id);
  }

  undoneAdds(conversation: string, request: string, firstAttempt: boolean): string[] {
    return this.db
      .query<{ memory_id: string }, [string, string, boolean]>(
        `
      SELECT memory_id FROM memory_lines
      WHERE conversation_id = ? AND action = 'add' AND state = 'undone'
        AND (outcome_noted_request = ? OR (? AND outcome_noted_request IS NULL))
      ORDER BY rowid
    `,
      )
      .all(conversation, request, firstAttempt)
      .map(({ memory_id }) => memory_id);
  }

  recordOutcomes(conversation: string, request: string): void {
    this.db
      .query(
        `
      UPDATE memory_lines SET outcome_noted_request = ?
      WHERE conversation_id = ? AND action = 'add' AND state = 'undone'
        AND outcome_noted_request IS NULL
    `,
      )
      .run(request, conversation);
  }

  conversationLines(conversation: string, now: string): AutoLine[] {
    return this.db
      .query<AutoLineRow, [string, string]>(
        `${AUTO_LINE_SELECT} WHERE l.conversation_id = ? AND l.kind = 'auto' ORDER BY l.rowid`,
      )
      .all(now, conversation)
      .map(readLine);
  }

  linesForMemories(
    ids: readonly string[],
    now: string,
  ): { conversation: string; line: AutoLine }[] {
    if (!ids.length) return [];
    return this.db
      .query<AutoLineRow, [string, string]>(
        `${AUTO_LINE_SELECT}
      WHERE l.kind = 'auto' AND l.memory_id IN (SELECT value FROM json_each(?))
      ORDER BY l.rowid`,
      )
      .all(now, JSON.stringify(ids))
      .map((row) => ({
        conversation: row.conversation_id,
        line: readLine(row),
      }));
  }

  linesById(ids: readonly string[], now: string): { conversation: string; line: AutoLine }[] {
    if (!ids.length) return [];
    return this.db
      .query<AutoLineRow, [string, string]>(
        `${AUTO_LINE_SELECT} WHERE l.id IN (SELECT value FROM json_each(?)) ORDER BY l.rowid`,
      )
      .all(now, JSON.stringify(ids))
      .map((row) => ({
        conversation: row.conversation_id,
        line: readLine(row),
      }));
  }
}

function readLine(row: AutoLineRow): AutoLine {
  const text =
    row.text ??
    (row.action === 'forget' && row.before !== null
      ? (JSON.parse(row.before) as StoredMemory).text
      : undefined);
  const hasUndo = row.state === 'saved' && row.undo_until !== null;
  return {
    kind: 'auto',
    action: row.action,
    id: row.id,
    toolCallId: row.tool_call_id,
    memoryId: row.memory_id,
    state: row.state === 'saved' && !hasUndo ? 'expired' : row.state,
    ...(hasUndo ? { undoId: row.id, undoUntil: row.undo_until ?? undefined } : {}),
    ...(text === undefined ? {} : { text }),
  };
}
