import type {
  CardDecisionRequest,
  DecideResult,
  MemoryCard,
  MemoryLine,
  MemoryView,
  ModelId,
  PersonChange,
  PersonChangeResult,
  RefusalCode,
  Topic,
  TopicId,
  UndoResult,
} from '@alexagent/protocol';
import type { AllowedCall } from '../approvals/gate.ts';
import type { SqlDatabase } from '../runtime/sqlite.ts';

export type MemoryWriteInput = {
  changes: {
    kind: 'add' | 'change' | 'forget';
    text?: string;
    memoryId?: string;
    topics?: TopicId[];
    merges?: string[];
  }[];
  makesRoomFor?: number;
  askFirst?: boolean;
  reason?: string;
};

/** The durable tool result contains only ids and codes. */
export type ProposeResult =
  | { cardId: string }
  | { saved: string }
  | { refused: 'already_saved'; memoryId: string }
  | { refused: 'memory_full' | 'still_too_full'; wouldUse: number; limit: number }
  | { refused: Exclude<RefusalCode, 'already_saved' | 'memory_full' | 'still_too_full'> };

export type MemoryToolPort = {
  propose(ticket: AllowedCall, input: MemoryWriteInput): ProposeResult;
};

export type MemoryPersonApi = {
  decide(conversationId: string, cardId: string, decision: CardDecisionRequest): DecideResult;
  undo(undoId: string): UndoResult;
  apply(change: PersonChange): PersonChangeResult;
  forgetAll(confirm: 'forget'): void;
  view(): MemoryView;
  topics(): Topic[];
  usage(): { tokens: number; limitTokens: number };
  conversationState(conversationId: string): { cards: MemoryCard[]; lines: MemoryLine[] };
  subscribe(
    conversationId: string,
    listener: (event: { card: MemoryCard } | { line: MemoryLine }) => void,
  ): () => void;
  onChange(listener: (view: MemoryView) => void): () => void;
};

export type MemoryAdmin = {
  forgetConversation(conversationId: string): void;
  sweep(now: Date): void;
};

export type MemoryDeps = {
  db: SqlDatabase;
  /** Filled in with MemoryLimits when the launch settings land. */
  limits: unknown;
  settings(): { enabled: boolean; askFirst: boolean };
  windowOf(model: ModelId): number | undefined;
  defaultModel(): ModelId;
  modelOf(conversationId: string): ModelId | undefined;
  titleOf(conversationId: string): string | undefined;
  isLive(conversationId: string): boolean;
  /** Filled in when the shared secret patterns land. */
  secretPatterns: unknown;
  now(): Date;
  log(message: string, extra?: Record<string, unknown>): void;
};
