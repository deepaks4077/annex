import type { MessageShare, SendMessageRequest, SendMessageResponse } from '@alexagent/protocol';
import type { SqlDatabase } from '../runtime/sqlite.ts';

export function migrateShares(db: SqlDatabase): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS shares (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('folder', 'file')),
      real_path TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'done')),
      created_at TEXT NOT NULL,
      position INTEGER NOT NULL,
      guest_identity TEXT,
      present INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS shares_request ON shares (conversation_id, request_id, position);
    CREATE INDEX IF NOT EXISTS shares_recent ON shares (status, created_at DESC);
    CREATE TABLE IF NOT EXISTS send_requests (
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      submission_id TEXT,
      content TEXT,
      mode TEXT,
      PRIMARY KEY (conversation_id, request_id)
    );
  `);
}

export type ShareRow = {
  id: string;
  conversation_id: string;
  request_id: string;
  name: string;
  kind: MessageShare['kind'];
  real_path: string;
  status: 'pending' | 'done';
  created_at: string;
  position: number;
  guest_identity: string | null;
};

export type SendRequestRow = {
  submission_id: string | null;
  content: string | null;
  mode: SendMessageRequest['mode'] | null;
};

export class Shares {
  private readonly db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  request(id: string, requestId: string): SendRequestRow | null {
    return this.db
      .query<SendRequestRow, [string, string]>(
        'SELECT submission_id, content, mode FROM send_requests WHERE conversation_id = ? AND request_id = ?',
      )
      .get(id, requestId);
  }

  recordSubmission(id: string, requestId: string, result: SendMessageResponse): void {
    this.db
      .query(
        `
        INSERT INTO send_requests (conversation_id, request_id, submission_id)
        VALUES (?, ?, ?)
        ON CONFLICT(conversation_id, request_id) DO UPDATE
        SET submission_id = excluded.submission_id, content = NULL, mode = NULL
      `,
      )
      .run(id, requestId, result.submissionId);
  }

  insertPending(rows: readonly ShareRow[]): void {
    const insert = this.db.query(`
      INSERT INTO shares (id, conversation_id, request_id, name, kind, real_path, status, created_at, position)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `);
    this.db.transaction(() => {
      for (const row of rows)
        insert.run(
          row.id,
          row.conversation_id,
          row.request_id,
          row.name,
          row.kind,
          row.real_path,
          row.created_at,
          row.position,
        );
    })();
  }

  candidate(row: ShareRow, name: string, identity: string): void {
    this.db
      .query('UPDATE shares SET name = ?, guest_identity = ? WHERE id = ?')
      .run(name, identity, row.id);
    row.name = name;
    row.guest_identity = identity;
  }

  complete(id: string, requestId: string, msg?: SendMessageRequest): void {
    this.db.transaction(() => {
      this.db
        .query(
          "UPDATE shares SET status = 'done', guest_identity = NULL WHERE conversation_id = ? AND request_id = ?",
        )
        .run(id, requestId);
      // If Annex stops before Pi accepts the message, a retry can submit this same message.
      if (msg)
        this.db
          .query(
            'INSERT INTO send_requests (conversation_id, request_id, content, mode) VALUES (?, ?, ?, ?)',
          )
          .run(id, requestId, msg.content, msg.mode ?? null);
    })();
  }

  rows(id: string, requestId: string): ShareRow[] {
    return this.db
      .query<ShareRow, [string, string]>(
        'SELECT * FROM shares WHERE conversation_id = ? AND request_id = ? ORDER BY position',
      )
      .all(id, requestId);
  }

  messageShares(id: string, requestId: string): MessageShare[] {
    return this.rows(id, requestId)
      .filter((row) => row.status === 'done')
      .map(({ name, kind }) => ({ name, kind }));
  }

  pending(id?: string): ShareRow[] {
    return id === undefined
      ? this.db.query<ShareRow, []>("SELECT * FROM shares WHERE status = 'pending'").all()
      : this.db
          .query<ShareRow, [string]>(
            "SELECT * FROM shares WHERE conversation_id = ? AND status = 'pending'",
          )
          .all(id);
  }

  removePending(row: ShareRow): void {
    this.db.query("DELETE FROM shares WHERE id = ? AND status = 'pending'").run(row.id);
  }

  recent(): { path: string; sharedAt: string }[] {
    return this.db
      .query<{ path: string; sharedAt: string }, []>(
        `
      SELECT s.real_path AS path, s.created_at AS sharedAt
      FROM shares s JOIN conversations c ON c.id = s.conversation_id
      WHERE s.status = 'done' AND c.deleted_at IS NULL
      ORDER BY s.created_at DESC, s.rowid DESC
    `,
      )
      .all();
  }
}
