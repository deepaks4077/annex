import type { SqlDatabase } from '../runtime/sqlite.ts';

/** Install the memory tables in app.sqlite. */
export function migrateMemory(db: SqlDatabase): void {
  db.transaction(() => {
    db.run(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        source_by TEXT NOT NULL,
        source_conversation_id TEXT,
        source_card_id TEXT,
        edited_by_person INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        approved_at TEXT,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        last_revision INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_topics (
        memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        topic_id TEXT NOT NULL REFERENCES topics(id),
        position INTEGER NOT NULL,
        PRIMARY KEY (memory_id, topic_id)
      );
      CREATE TABLE IF NOT EXISTS memory_meta (
        revision INTEGER NOT NULL
      );
      INSERT INTO memory_meta (revision)
      SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM memory_meta);
      CREATE TABLE IF NOT EXISTS memory_tool_results (
        conversation_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        result TEXT NOT NULL,
        PRIMARY KEY (conversation_id, tool_call_id)
      );
      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        sort INTEGER NOT NULL,
        sensitive INTEGER NOT NULL DEFAULT 0,
        reserved INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS memory_cards (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        kind TEXT NOT NULL,
        makes_room_for INTEGER,
        web_page INTEGER NOT NULL,
        sensitive INTEGER NOT NULL,
        flagged_by_alex INTEGER NOT NULL,
        reason TEXT,
        status TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        outcome_noted_request TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE TABLE IF NOT EXISTS memory_card_items (
        card_id TEXT NOT NULL REFERENCES memory_cards(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        memory_id TEXT,
        memory_version INTEGER,
        merges TEXT,
        text TEXT,
        topics TEXT,
        PRIMARY KEY (card_id, position)
      );
      CREATE TABLE IF NOT EXISTS memory_undo (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        before TEXT,
        after_version INTEGER,
        after_revision INTEGER NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversation_memory (
        conversation_id TEXT PRIMARY KEY,
        outside_since TEXT
      );
      CREATE TABLE IF NOT EXISTS memory_seen (
        conversation_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        seen TEXT NOT NULL,
        at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS memory_lines (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        request_id TEXT,
        tool_call_id TEXT,
        memory_id TEXT,
        state TEXT,
        added INTEGER, changed INTEGER, forgotten INTEGER,
        at TEXT NOT NULL,
        UNIQUE (conversation_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS memory_known (
        conversation_id TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        PRIMARY KEY (conversation_id, memory_id)
      );
      CREATE INDEX IF NOT EXISTS memory_cards_conversation_status ON memory_cards (conversation_id, status);
      CREATE INDEX IF NOT EXISTS memory_undo_expires ON memory_undo (expires_at);
      CREATE INDEX IF NOT EXISTS memory_lines_conversation ON memory_lines (conversation_id);
    `);
    // Wave 2 records which operation an automatic line describes, even after Undo expires.
    const hasAction = db
      .query("SELECT 1 FROM pragma_table_info('memory_lines') WHERE name = 'action'")
      .get();
    if (!hasAction) db.run('ALTER TABLE memory_lines ADD COLUMN action TEXT');
    const hasLineOutcome = db
      .query("SELECT 1 FROM pragma_table_info('memory_lines') WHERE name = 'outcome_noted_request'")
      .get();
    if (!hasLineOutcome) db.run('ALTER TABLE memory_lines ADD COLUMN outcome_noted_request TEXT');
    const hasEdited = db
      .query("SELECT 1 FROM pragma_table_info('memory_cards') WHERE name = 'edited'")
      .get();
    if (!hasEdited) db.run('ALTER TABLE memory_cards ADD COLUMN edited INTEGER NOT NULL DEFAULT 0');
    const hasFollowUp = db
      .query("SELECT 1 FROM pragma_table_info('memory_cards') WHERE name = 'followup_sent_at'")
      .get();
    if (!hasFollowUp) {
      db.run('ALTER TABLE memory_cards ADD COLUMN followup_sent_at TEXT');
      // Before MEM-4, decisions reached Alex with the next typed message. Keep that behavior
      // for those decisions and avoid waking old conversations on upgrade.
      db.run(`
        UPDATE memory_cards SET followup_sent_at = decided_at
        WHERE status IN ('accepted', 'declined')
      `);
    }
    const hasWithdrawal = db
      .query("SELECT 1 FROM pragma_table_info('memory_cards') WHERE name = 'followup_withdrawn_at'")
      .get();
    if (!hasWithdrawal) db.run('ALTER TABLE memory_cards ADD COLUMN followup_withdrawn_at TEXT');
  }).immediate();
}
