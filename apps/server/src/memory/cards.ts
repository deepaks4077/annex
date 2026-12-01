import { createHash } from 'node:crypto';
import type { MemoryCard, MemoryCardItem, MemoryItem, TopicId } from '@alexagent/protocol';
import type { InputPlacement } from '../harness/index.ts';
import type { SqlDatabase } from '../runtime/sqlite.ts';

type CardRow = {
  id: string;
  conversation_id: string;
  tool_call_id: string;
  revision: number;
  kind: MemoryCard['kind'];
  makes_room_for: number | null;
  web_page: number;
  sensitive: number;
  flagged_by_alex: number;
  reason: string | null;
  status: MemoryCard['status'];
};

type CardItemRow = {
  item_id: string;
  kind: MemoryCardItem['kind'];
  memory_id: string | null;
  memory_version: number | null;
  merges: string | null;
  text: string | null;
  topics: string | null;
};

export type CardOutcome = 'accepted' | 'edited' | 'declined';

/** The send path requires UUIDs. Use UUIDv8 with the hash of the card's namespaced key. */
export function decisionRequestId(cardId: string): string {
  const bytes = createHash('sha256')
    .update('memory-card:' + cardId)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes.readUInt8(6) & 0x0f) | 0x80;
  bytes[8] = (bytes.readUInt8(8) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

export type UnsentDecision = {
  id: string;
  conversation_id: string;
  status: 'accepted' | 'declined';
  edited: number;
};

export class CardStore {
  private readonly db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  openCount(conversation: string): number {
    return (
      this.db
        .query<{ count: number }, [string]>(
          "SELECT count(*) AS count FROM memory_cards WHERE conversation_id = ? AND status = 'open'",
        )
        .get(conversation)?.count ?? 0
    );
  }

  list(conversation: string, memories: ReadonlyMap<string, MemoryItem>): MemoryCard[] {
    return this.db
      .query<CardRow, [string]>(
        'SELECT * FROM memory_cards WHERE conversation_id = ? ORDER BY rowid',
      )
      .all(conversation)
      .map((row) => this.read(row, memories));
  }

  get(
    conversation: string,
    id: string,
    memories: ReadonlyMap<string, MemoryItem>,
  ): MemoryCard | undefined {
    const row = this.db
      .query<CardRow, [string, string]>(
        'SELECT * FROM memory_cards WHERE conversation_id = ? AND id = ?',
      )
      .get(conversation, id);
    return row ? this.read(row, memories) : undefined;
  }

  private read(row: CardRow, memories: ReadonlyMap<string, MemoryItem>): MemoryCard {
    const items: MemoryCardItem[] = this.db
      .query<CardItemRow, [string]>(
        'SELECT * FROM memory_card_items WHERE card_id = ? ORDER BY position',
      )
      .all(row.id)
      .map((item) => {
        const memory = item.memory_id === null ? undefined : memories.get(item.memory_id);
        const topics =
          item.topics === null
            ? row.status === 'open'
              ? memory?.topics
              : undefined
            : (JSON.parse(item.topics) as TopicId[]);
        return {
          itemId: item.item_id,
          kind: item.kind,
          ...(item.memory_id === null ? {} : { memoryId: item.memory_id }),
          ...(item.memory_version === null ? {} : { memoryVersion: item.memory_version }),
          ...(item.merges === null
            ? {}
            : { mergedFrom: (JSON.parse(item.merges) as { id: string }[]).map(({ id }) => id) }),
          ...(row.status === 'open' && memory ? { oldText: memory.text } : {}),
          ...(item.text === null ? {} : { text: item.text }),
          ...(topics === undefined ? {} : { topics }),
        };
      });
    const roomItem = row.makes_room_for === null ? undefined : items[row.makes_room_for];
    return {
      id: row.id,
      conversationId: row.conversation_id,
      toolCallId: row.tool_call_id,
      revision: row.revision,
      kind: row.kind,
      ...(roomItem ? { makesRoomFor: roomItem.itemId } : {}),
      webPage: !!row.web_page,
      sensitive: !!row.sensitive,
      flaggedByAlex: !!row.flagged_by_alex,
      ...(row.reason === null ? {} : { reason: row.reason }),
      status: row.status,
      items,
    };
  }

  insert(card: MemoryCard, at: string, inheritedTopics: ReadonlySet<string>): void {
    this.db
      .query(
        `
      INSERT INTO memory_cards (id, conversation_id, revision, kind, makes_room_for, web_page,
                                sensitive, flagged_by_alex, reason, status, tool_call_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
    `,
      )
      .run(
        card.id,
        card.conversationId,
        card.revision,
        card.kind,
        card.makesRoomFor === undefined
          ? null
          : card.items.findIndex((item) => item.itemId === card.makesRoomFor),
        Number(card.webPage),
        Number(card.sensitive),
        Number(card.flaggedByAlex),
        card.reason ?? null,
        card.toolCallId,
        at,
      );
    const insert = this.db.query(`
      INSERT INTO memory_card_items (card_id, position, item_id, kind, memory_id, memory_version,
                                     merges, text, topics)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const [position, item] of card.items.entries())
      insert.run(
        card.id,
        position,
        item.itemId,
        item.kind,
        item.memoryId ?? null,
        item.memoryVersion ?? null,
        mergedVersions(item, card.items),
        item.text ?? null,
        item.topics && !inheritedTopics.has(item.itemId) ? JSON.stringify(item.topics) : null,
      );
  }

  refresh(card: MemoryCard): void {
    this.db
      .query('UPDATE memory_cards SET revision = ?, sensitive = ? WHERE id = ?')
      .run(card.revision, Number(card.sensitive), card.id);
    const update = this.db.query(`
      UPDATE memory_card_items SET memory_version = ?, merges = ?
      WHERE card_id = ? AND item_id = ?
    `);
    for (const item of card.items)
      update.run(
        item.memoryVersion ?? null,
        mergedVersions(item, card.items),
        card.id,
        item.itemId,
      );
  }

  finish(
    card: MemoryCard,
    status: Exclude<MemoryCard['status'], 'open'>,
    at: string,
    edited = false,
  ): MemoryCard {
    const requestId =
      status === 'accepted' || status === 'declined' ? decisionRequestId(card.id) : null;
    this.db
      .query(
        `
      UPDATE memory_cards SET status = ?, revision = revision + 1, reason = NULL, decided_at = ?,
        edited = ?, outcome_noted_request = ?
      WHERE id = ?
    `,
      )
      .run(status, at, Number(edited), requestId, card.id);
    this.db
      .query('UPDATE memory_card_items SET text = NULL, topics = NULL WHERE card_id = ?')
      .run(card.id);
    const { reason: _reason, items, ...rest } = card;
    return {
      ...rest,
      status,
      revision: card.revision + 1,
      items: items.map(({ oldText: _oldText, text: _text, topics: _topics, ...item }) => item),
    };
  }

  unsentDecisions(): UnsentDecision[] {
    return this.db
      .query<UnsentDecision, []>(
        `
        SELECT id, conversation_id, status, edited FROM memory_cards
        WHERE status IN ('accepted', 'declined')
          AND followup_sent_at IS NULL AND followup_withdrawn_at IS NULL
        ORDER BY decided_at, rowid
      `,
      )
      .all();
  }

  recordFollowUpPlacement(
    conversation: string,
    request: string,
    placement: InputPlacement,
    at: string,
  ): void {
    // Memory decision IDs use UUIDv8; the normal composer uses UUIDv4.
    if (request[14] !== '8') return;
    const pending = this.db
      .query<{ id: string }, [string, string]>(
        `
      SELECT id FROM memory_cards
      WHERE conversation_id = ? AND outcome_noted_request = ?
        AND status IN ('accepted', 'declined')
        AND followup_sent_at IS NULL AND followup_withdrawn_at IS NULL
    `,
      )
      .all(conversation, request);
    // A decision's change note can also claim earlier outcomes. Record delivery for its own card only.
    const card = pending.find(({ id }) => decisionRequestId(id) === request);
    if (!card) return;
    if (placement === 'placed') {
      this.db.query('UPDATE memory_cards SET followup_sent_at = ? WHERE id = ?').run(at, card.id);
    } else {
      this.db
        .query(
          `
        UPDATE memory_cards SET followup_withdrawn_at = ?, outcome_noted_request = NULL
        WHERE id = ?
      `,
        )
        .run(at, card.id);
    }
  }

  closeAll(at: string): MemoryCard[] {
    const rows = this.db
      .query<CardRow, []>("SELECT * FROM memory_cards WHERE status = 'open' ORDER BY rowid")
      .all();
    return rows.map((row) => this.finish(this.read(row, new Map()), 'closed', at));
  }

  closeForMemories(ids: readonly string[], at: string, acceptingCard?: string): MemoryCard[] {
    if (!ids.length) return [];
    const rows = this.db
      .query<CardRow, [string, string | null, string | null]>(
        `
        SELECT c.* FROM memory_cards c
        WHERE c.status = 'open' AND EXISTS (
          SELECT 1 FROM memory_card_items i
          WHERE i.card_id = c.id AND i.memory_id IN (SELECT value FROM json_each(?))
        ) AND (? IS NULL OR id <> ?)
        ORDER BY rowid
      `,
      )
      .all(JSON.stringify(ids), acceptingCard ?? null, acceptingCard ?? null);
    return rows.map((row) => this.finish(this.read(row, new Map()), 'gone', at));
  }

  outcomes(conversation: string, request: string, firstAttempt: boolean): CardOutcome[] {
    const rows = this.db
      .query<
        {
          id: string;
          status: 'accepted' | 'declined';
          edited: number;
        },
        [string, string, boolean]
      >(
        `
      SELECT c.id, c.status, c.edited
      FROM memory_cards c
      WHERE c.conversation_id = ? AND c.status IN ('accepted', 'declined') AND (
        c.outcome_noted_request = ? OR (? AND c.outcome_noted_request IS NULL)
      )
      ORDER BY c.decided_at, c.rowid
    `,
      )
      .all(conversation, request, firstAttempt);
    return rows
      .filter(({ id }) => decisionRequestId(id) !== request)
      .map(({ status, edited }) => {
        if (status === 'declined') return status;
        return edited ? 'edited' : 'accepted';
      });
  }

  recordOutcomes(conversation: string, request: string): void {
    this.db
      .query(
        `
      UPDATE memory_cards SET outcome_noted_request = ?
      WHERE conversation_id = ? AND status IN ('accepted', 'declined') AND outcome_noted_request IS NULL
    `,
      )
      .run(request, conversation);
  }
}

function mergedVersions(item: MemoryCardItem, items: MemoryCardItem[]): string | null {
  return item.mergedFrom
    ? JSON.stringify(
        item.mergedFrom.map((id) => ({
          id,
          version: items.find((other) => other.memoryId === id)?.memoryVersion,
        })),
      )
    : null;
}
