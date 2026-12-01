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
import type { InputPlacement } from '../harness/index.ts';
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

export type BadMemoryInput = { refused: 'bad_input' } & (
  | { detail?: undefined }
  | {
      detail:
        | 'needs_text'
        | 'needs_memory_id'
        | 'only_change_merges'
        | 'add_memory_id'
        | 'forget_text'
        | 'forget_topics'
        | 'needs_topics'
        | 'invalid_merge_ids'
        | 'invalid_text'
        | 'invalid_topics';
      index: number;
    }
  | {
      detail:
        | 'empty_changes'
        | 'invalid_room_target'
        | 'repeated_target'
        | 'invalid_reason'
        | 'duplicate_adds';
    }
);

/** The durable tool result contains only ids, codes, and numbers. */
export type ProposeResult =
  | { cardId: string }
  | { saved: string }
  | { refused: 'already_saved'; memoryId: string }
  | { refused: 'memory_full' | 'still_too_full'; wouldUse: number; limit: number }
  | BadMemoryInput
  | {
      refused: Exclude<
        RefusalCode,
        'already_saved' | 'memory_full' | 'still_too_full' | 'bad_input'
      >;
    };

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
  hasOpenCards(conversationId: string): boolean;
  recordFollowUpPlacement(
    conversationId: string,
    requestId: string,
    placement: InputPlacement,
  ): void;
  resendFollowUps(): Promise<void>;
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
  sendFollowUp(conversationId: string, requestId: string, text: string): Promise<void>;
  followUpPlacement(conversationId: string, requestId: string): Promise<InputPlacement | undefined>;
  cardsChanged?(conversationId: string): void;
  /** Filled in when the shared secret patterns land. */
  secretPatterns: unknown;
  now(): Date;
  log(message: string, extra?: Record<string, unknown>): void;
};
