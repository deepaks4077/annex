import type { MemoryItem, MemoryView, TopicId } from '@alexagent/protocol';
import type { LineCounts, SeenSet } from '../harness/memory-port.ts';
import type { SqlDatabase } from '../runtime/sqlite.ts';
import {
  hadMemoryOff,
  hasShownMemory,
  noteVersions,
  type SeenHistory,
  type SeenRecord,
} from './seen.ts';
import type { ProposeResult } from './types.ts';

type MemoryRow = {
  id: string;
  text: string;
  version: number;
  source_by: 'person' | 'card' | 'alex';
  source_conversation_id: string | null;
  edited_by_person: number;
  created_at: string;
  updated_at: string;
  topic_id: string | null;
};

export type StoredMemory = Omit<MemoryRow, 'topic_id'> & {
  source_card_id: string | null;
  approved_at: string | null;
  last_revision: number;
  topics: readonly TopicId[];
};

export type SaveSource =
  | { by: 'alex'; conversation: string }
  | { by: 'card'; conversation: string; card: string; edited: boolean };

export type ChangedLine = { kind: 'changed'; id: string; requestId: string } & LineCounts;

export class MemoryStore {
  private readonly db: SqlDatabase;
  private readonly titleOf: (conversationId: string) => string | undefined;

  constructor(db: SqlDatabase, titleOf: (conversationId: string) => string | undefined) {
    this.db = db;
    this.titleOf = titleOf;
  }

  readView(): MemoryView {
    const revision = this.db
      .query<{ revision: number }, []>('SELECT revision FROM memory_meta')
      .get()?.revision;
    if (revision === undefined) throw new Error('memory_schema_unavailable');
    const rows = this.db
      .query<MemoryRow, []>(
        `
      SELECT m.id, m.text, m.version, m.source_by, m.source_conversation_id, m.edited_by_person,
             m.created_at, m.updated_at, t.topic_id
      FROM memories m LEFT JOIN memory_topics t ON t.memory_id = m.id
      ORDER BY m.created_at, m.id, t.position
    `,
      )
      .all();
    const items = new Map<string, MemoryItem>();
    const titles = new Map<string, string | undefined>();
    for (const row of rows) {
      let item = items.get(row.id);
      if (!item) {
        const conversation = row.source_conversation_id;
        if (conversation && !titles.has(conversation))
          titles.set(conversation, this.titleOf(conversation));
        const title = conversation ? titles.get(conversation) : undefined;
        let source =
          row.source_by === 'person' ? 'added by you' : `from ${title ?? 'a deleted conversation'}`;
        if (row.source_by === 'alex') source = `saved by Alex · ${source}`;
        if (row.edited_by_person) source += ' · edited by you';
        item = {
          id: row.id,
          text: row.text,
          version: row.version,
          topics: [],
          source,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
        items.set(row.id, item);
      }
      if (row.topic_id !== null) item.topics.push(row.topic_id);
    }
    return { revision, items: [...items.values()] };
  }

  nextRevision(): number {
    const row = this.db
      .query<{ revision: number }, []>(
        'UPDATE memory_meta SET revision = revision + 1 RETURNING revision',
      )
      .get();
    if (!row) throw new Error('memory_schema_unavailable');
    return row.revision;
  }

  add(item: MemoryItem, revision: number, source?: SaveSource): void {
    this.restore({
      id: item.id,
      text: item.text,
      source_by: source?.by ?? 'person',
      source_conversation_id: source?.conversation ?? null,
      source_card_id: source?.by === 'card' ? source.card : null,
      edited_by_person: Number(source?.by === 'card' && source.edited),
      created_at: item.createdAt,
      approved_at: source?.by === 'alex' ? null : item.updatedAt,
      updated_at: item.updatedAt,
      version: item.version,
      last_revision: revision,
      topics: item.topics,
    });
  }

  before(item: MemoryItem): StoredMemory {
    const row = this.db
      .query<Omit<StoredMemory, 'topics'>, [string]>('SELECT * FROM memories WHERE id = ?')
      .get(item.id);
    if (!row) throw new Error('memory_row_unavailable');
    return { ...row, topics: item.topics };
  }

  stamp(id: string): { version: number; last_revision: number } | null {
    return this.db
      .query<{ version: number; last_revision: number }, [string]>(
        'SELECT version, last_revision FROM memories WHERE id = ?',
      )
      .get(id);
  }

  restore(row: StoredMemory): void {
    this.db
      .query(
        `
      INSERT INTO memories
        (id, text, source_by, source_conversation_id, source_card_id, edited_by_person,
         created_at, approved_at, updated_at, version, last_revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        text = excluded.text, source_by = excluded.source_by,
        source_conversation_id = excluded.source_conversation_id,
        source_card_id = excluded.source_card_id, edited_by_person = excluded.edited_by_person,
        created_at = excluded.created_at, approved_at = excluded.approved_at,
        updated_at = excluded.updated_at, version = excluded.version,
        last_revision = excluded.last_revision
    `,
      )
      .run(
        row.id,
        row.text,
        row.source_by,
        row.source_conversation_id,
        row.source_card_id,
        row.edited_by_person,
        row.created_at,
        row.approved_at,
        row.updated_at,
        row.version,
        row.last_revision,
      );
    this.replaceTopics(row.id, row.topics);
  }

  change(item: MemoryItem, revision: number): void {
    this.db
      .query(
        `
      UPDATE memories SET
        edited_by_person = CASE WHEN source_by <> 'person' AND text <> ? THEN 1 ELSE edited_by_person END,
        text = ?, updated_at = ?, version = ?, last_revision = ?
      WHERE id = ?
    `,
      )
      .run(item.text, item.text, item.updatedAt, item.version, revision, item.id);
    this.replaceTopics(item.id, item.topics);
  }

  private replaceTopics(id: string, topics: readonly TopicId[]): void {
    this.db.query('DELETE FROM memory_topics WHERE memory_id = ?').run(id);
    const insert = this.db.query(
      'INSERT INTO memory_topics (memory_id, topic_id, position) VALUES (?, ?, ?)',
    );
    topics.forEach((topic, position) => insert.run(id, topic, position));
  }

  forget(id: string): void {
    this.db.query('DELETE FROM memories WHERE id = ?').run(id);
  }

  memoryIds(): string[] {
    return this.db
      .query<{ id: string }, []>('SELECT id FROM memories')
      .all()
      .map(({ id }) => id);
  }

  forgetAll(): boolean {
    return this.db.query('DELETE FROM memories').run().changes > 0;
  }

  hasUsedId(id: string): boolean {
    return !!this.db
      .query(
        `SELECT 1 FROM memories WHERE id = ?
       UNION ALL SELECT 1 FROM memory_known WHERE memory_id = ?
       UNION ALL SELECT 1 FROM memory_lines WHERE memory_id = ?
       LIMIT 1`,
      )
      .get(id, id, id);
  }

  toolResult(conversation: string, call: string): ProposeResult | undefined {
    const row = this.db
      .query<{ result: string }, [string, string]>(
        'SELECT result FROM memory_tool_results WHERE conversation_id = ? AND tool_call_id = ?',
      )
      .get(conversation, call);
    return row ? (JSON.parse(row.result) as ProposeResult) : undefined;
  }

  recordToolResult(conversation: string, call: string, result: ProposeResult): void {
    this.db
      .query(
        `
      INSERT INTO memory_tool_results (conversation_id, tool_call_id, result) VALUES (?, ?, ?)
    `,
      )
      .run(conversation, call, JSON.stringify(result));
  }

  forgetConversation(id: string): void {
    for (const table of [
      'memory_cards',
      'memory_undo',
      'memory_seen',
      'memory_known',
      'memory_lines',
      'memory_tool_results',
      'conversation_memory',
    ])
      this.db.query(`DELETE FROM ${table} WHERE conversation_id = ?`).run(id);
  }

  readSeen(conversation: string, request: string): SeenHistory {
    const rows = this.db
      .query<{ seen: string; request_id: string }, [string, string, string]>(
        `
      SELECT seen, request_id FROM memory_seen
      WHERE conversation_id = ? AND rowid <= COALESCE(
        (SELECT rowid FROM memory_seen WHERE conversation_id = ? AND request_id = ?),
        9223372036854775807
      )
      ORDER BY rowid DESC LIMIT 2
    `,
      )
      .all(conversation, conversation, request);
    const [latest, earlier] = rows;
    if (!latest) return {};
    if (latest.request_id === request) {
      return {
        recorded: parseSeen(latest.seen),
        ...(earlier ? { previous: parseSeen(earlier.seen) } : {}),
      };
    }
    return { previous: parseSeen(latest.seen) };
  }

  readKnown(conversation: string): Record<string, number> {
    return Object.fromEntries(
      this.db
        .query<{ memory_id: string; version: number }, [string]>(
          'SELECT memory_id, version FROM memory_known WHERE conversation_id = ?',
        )
        .all(conversation)
        .map(({ memory_id, version }) => [memory_id, version]),
    );
  }

  recordSeen(conversation: string, request: string, seen: SeenSet, at: string): void {
    const history = this.readSeen(conversation, request);
    const noted =
      seen === 'off'
        ? history.recorded?.noted
        : noteVersions(history, seen, this.readKnown(conversation));
    const showedMemory = hasShownMemory(history.recorded);
    const record: SeenRecord = {
      seen,
      ...(noted ? { noted } : {}),
      ...(showedMemory ? { showedMemory: true } : {}),
      ...(seen !== 'off' && hadMemoryOff(history.recorded) ? { hadOffRequest: true } : {}),
    };
    const persisted = noted || showedMemory ? JSON.stringify(record) : 'off';
    this.db
      .query(
        `
      INSERT INTO memory_seen (conversation_id, request_id, seen, at) VALUES (?, ?, ?, ?)
      ON CONFLICT(conversation_id, request_id) DO UPDATE SET seen = excluded.seen
    `,
      )
      .run(conversation, request, persisted, at);
    // First insertion order tracks person messages even when timestamps collide or a retry comes later.
    this.db
      .query(
        `
      DELETE FROM memory_seen WHERE conversation_id = ? AND rowid IN (
        SELECT rowid FROM memory_seen WHERE conversation_id = ? ORDER BY rowid DESC
        LIMIT -1 OFFSET 2
      )
    `,
      )
      .run(conversation, conversation);
    if (seen === 'off') return;
    for (const [id, version] of Object.entries(seen)) this.recordKnown(conversation, id, version);
  }

  recordKnown(conversation: string, id: string, version: number): void {
    const known = this.db.query(`
      INSERT INTO memory_known (conversation_id, memory_id, version) VALUES (?, ?, ?)
      ON CONFLICT(conversation_id, memory_id) DO UPDATE SET version = excluded.version
      WHERE excluded.version > memory_known.version
    `);
    known.run(conversation, id, version);
  }

  writeLine(conversation: string, line: ChangedLine, at: string): ChangedLine | undefined {
    const { id, requestId, added, changed, forgotten } = line;
    return (
      this.db
        .query<ChangedLine, [string, string, string, number, number, number, string]>(
          `
      INSERT INTO memory_lines (id, conversation_id, kind, request_id, added, changed, forgotten, at)
      VALUES (?, ?, 'changed', ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id, request_id) DO UPDATE SET
        added = excluded.added, changed = excluded.changed, forgotten = excluded.forgotten
      WHERE memory_lines.kind = 'changed' AND (
        memory_lines.added IS NOT excluded.added OR
        memory_lines.changed IS NOT excluded.changed OR
        memory_lines.forgotten IS NOT excluded.forgotten
      )
      RETURNING kind, id, request_id AS requestId, added, changed, forgotten
    `,
        )
        .get(id, conversation, requestId, added, changed, forgotten, at) ?? undefined
    );
  }

  conversationLines(conversation: string): ChangedLine[] {
    return this.db
      .query<ChangedLine, [string]>(
        `
      SELECT kind, id, request_id AS requestId, added, changed, forgotten
      FROM memory_lines WHERE conversation_id = ? AND kind = 'changed' ORDER BY rowid
    `,
      )
      .all(conversation);
  }

  markWebPage(conversation: string, at: string): void {
    this.db
      .query(
        `
      INSERT INTO conversation_memory (conversation_id, outside_since) VALUES (?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET outside_since = excluded.outside_since
      WHERE conversation_memory.outside_since IS NULL
    `,
      )
      .run(conversation, at);
  }

  sawWebPage(conversation: string): boolean {
    return !!this.db
      .query(
        'SELECT 1 FROM conversation_memory WHERE conversation_id = ? AND outside_since IS NOT NULL',
      )
      .get(conversation);
  }
}

function parseSeen(text: string): SeenRecord {
  if (text === 'off') return { seen: 'off' };
  const value: unknown = JSON.parse(text);
  // Accept the original plain version map as well as records with retry bookkeeping.
  return typeof value === 'object' && value !== null && 'seen' in value
    ? (value as SeenRecord)
    : { seen: value as SeenSet };
}
