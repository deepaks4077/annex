/**
 * The contract between the Annex server and the browser app (D4).
 * Both sides import only this package; neither sees the other's internals or Pi Durable's types.
 */
import { z } from 'zod';

/**
 * 5: build step 4 (budget, settings). 6: the `sandbox` event, `snapshot.sandbox`, and the sandbox pause
 * route (build step 5). 8: release (`"<provider>/<model>"` model ids, stored settings, keys, setup).
 */
export const PROTOCOL_VERSION = 8;

// ---------- models ----------

import {
  DEFAULT_OPENROUTER_MODEL,
  ModelId,
  SCRIPTED_MODEL,
  SCRIPTED_SLOW_MODEL,
  type ModelInfo,
} from './release.ts';

/**
 * The built-in models, for labels when the live list isn't loaded: the scripted stand-ins (offered
 * only without an AI service key) and the default real model (Q1). Other OpenRouter models
 * come from GET /api/providers/openrouter/models.
 */
export const MODELS: readonly ModelInfo[] = [
  {
    id: SCRIPTED_MODEL,
    label: 'Scripted',
    description: 'Canned replies at a normal speed',
    provider: 'scripted',
    tested: true,
  },
  {
    id: SCRIPTED_SLOW_MODEL,
    label: 'Scripted (slow)',
    description: 'The same replies, written slowly',
    provider: 'scripted-slow',
    tested: true,
  },
  {
    id: DEFAULT_OPENROUTER_MODEL,
    label: 'DeepSeek V4.1 Flash',
    description: 'Through OpenRouter, on private hosts only',
    provider: 'openrouter',
    tested: true,
  },
];

/** The default when no AI service key is set. With a key, the server uses the stored default model. */
export const DEFAULT_MODEL: ModelId = SCRIPTED_MODEL;

/** The totals sent with a 429 `budget_exceeded` (CS4). */
export type BudgetTotals = {
  /** Which limit was reached. */
  limit: 'conversation' | 'daily';
  spentUsd: number;
  conversationCapUsd: number;
  todayUsd: number;
  dailyCapUsd: number;
};

// ---------- conversations ----------

export const ConversationStatus = z.enum(['working', 'idle', 'cant-open']);
export type ConversationStatus = z.infer<typeof ConversationStatus>;

/** The one folder a conversation may work on (MVP: copy mode, read-write). */
export const Folder = z.object({
  /** The real folder on your Mac. */
  path: z.string(),
  /** Display only: `~/…` inside the home folder; operations always use `path`. */
  displayPath: z.string().optional(),
  /** Where the agent sees its copy, inside the sandbox, e.g. `/work/Receipts`. */
  guestPath: z.string(),
  grantedAt: z.string(),
});
export type Folder = z.infer<typeof Folder>;

export const ConversationSummary = z.object({
  id: z.string(),
  title: z.string(),
  model: ModelId,
  status: ConversationStatus,
  createdAt: z.string(),
  lastActiveAt: z.string(),
  preview: z.string().nullable(),
  /** The granted folder, if any. */
  folder: Folder.nullable().optional(),
  /** Set when you pressed Finish; cleared by your next message. */
  finishedAt: z.string().nullable().optional(),
  /** What this conversation has cost so far, in US dollars (CS4). */
  spentUsd: z.number().optional(),
  /** A waiting approval, including while a different conversation is open. */
  needsApproval: z.boolean().optional(),
});
export type ConversationSummary = z.infer<typeof ConversationSummary>;

export const MAX_TITLE_LENGTH = 120;
export const MAX_MESSAGE_LENGTH = 20_000;

const Title = z.string().trim().min(1).max(MAX_TITLE_LENGTH);

export const CreateConversationRequest = z.object({
  title: Title.optional(),
  model: ModelId.optional(),
});
export type CreateConversationRequest = z.infer<typeof CreateConversationRequest>;

export const UpdateConversationRequest = z
  .object({ title: Title.optional(), model: ModelId.optional() })
  .refine((v) => v.title !== undefined || v.model !== undefined, 'Nothing to change');
export type UpdateConversationRequest = z.infer<typeof UpdateConversationRequest>;

export const SendMessageRequest = z.object({
  requestId: z.uuid(),
  content: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
  mode: z.enum(['queue', 'steer']).optional(),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequest>;

export type SendMessageResponse = { submissionId: string };

export type ApiErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'not_found'
  | 'conflict'
  | 'refused'
  | 'forbidden'
  | 'budget_exceeded'
  | 'cant_open'
  | 'internal';
export type ApiError = {
  error: { code: ApiErrorCode; message: string; budget?: BudgetTotals };
};

// ---------- conversation view ----------

/**
 * How one step (a tool call, such as a command) ended, or `running`.
 * - `ok` / `failed`: the command finished with exit code 0 / not 0.
 * - `timed-out`: it hit its time limit. `stopped`: you pressed stop.
 * - `interrupted`: the app stopped while it ran; it is never run again (invariant 4).
 * - `blocked`: the permission check refused it. `capacity`: too many busy workers.
 * - `error`: it couldn't run (for example the sandbox failed).
 */
export const StepStatus = z.enum([
  'running',
  'ok',
  'failed',
  'timed-out',
  'stopped',
  'interrupted',
  'blocked',
  'capacity',
  'error',
]);
export type StepStatus = z.infer<typeof StepStatus>;

/** One step the agent took, shown as a step card. */
export const Step = z.object({
  toolCallId: z.string(),
  tool: z.string(),
  /** What it ran, e.g. the bash command. */
  command: z.string(),
  status: StepStatus,
  /** The output (at most 32 KB, with a note if it was cut). Plain text: never render it as HTML. */
  output: z.string(),
  exitCode: z.number().nullable(),
  truncated: z.boolean(),
  /** Something you should know about the sandbox, e.g. it started fresh and lost running programs. */
  notice: z.string().optional(),
});
export type Step = z.infer<typeof Step>;

export const Message = z.object({
  id: z.string(),
  /**
   * `step`: a finished step (tool call); its details are in `step`. `note`: something the app noted
   * in the record, e.g. "Instructions updated: folder Receipts added".
   */
  role: z.enum(['user', 'assistant', 'step', 'note']),
  text: z.string(),
  createdAt: z.number(),
  /** `stopped`: you pressed stop; `error`: the model failed. */
  status: z.enum(['done', 'stopped', 'error']),
  error: z.string().optional(),
  /** Set on your messages, so the browser can match its "sending…" copy to the saved one. */
  requestId: z.string().optional(),
  step: Step.optional(),
});
export type Message = z.infer<typeof Message>;

export const QueuedMessage = z.object({
  id: z.string(),
  text: z.string(),
  requestId: z.string().optional(),
});
export type QueuedMessage = z.infer<typeof QueuedMessage>;

export const LiveState = z.object({
  running: z.boolean(),
  /** The answer being written. Not saved yet: show it as provisional. */
  text: z.string().nullable(),
  /** Why the latest answer ended without finishing, if it did. */
  failure: z.object({ reason: z.string(), detail: z.string().optional() }).nullable(),
  /** Set while the app waits to retry a failed model call. */
  retry: z.object({ at: z.number(), error: z.string() }).nullable(),
  /** Steps of the current round that haven't finished yet, with their output so far (provisional). */
  steps: z.array(Step),
});
export type LiveState = z.infer<typeof LiveState>;

export const IDLE_LIVE: LiveState = {
  running: false,
  text: null,
  failure: null,
  retry: null,
  steps: [],
};

// ---------- approvals ----------

/**
 * A request for your OK before the agent runs a step.
 * - `pending`: waiting for you. `approved`: you said yes; not used yet.
 * - `consumed`: your yes was used for that one step. `denied`: you declined.
 */
export const ApprovalStatus = z.enum(['pending', 'approved', 'consumed', 'denied']);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

export const Approval = z.object({
  id: z.string(),
  conversationId: z.string(),
  tool: z.string(),
  /** Exactly what will run, e.g. the bash command. Plain text: never render it as HTML. */
  command: z.string(),
  /** The folder it runs in, inside the sandbox. */
  folder: z.string(),
  status: ApprovalStatus,
  /** Your note when declining, passed to the agent. */
  note: z.string().optional(),
  createdAt: z.string(),
  decidedAt: z.string().optional(),
});
export type Approval = z.infer<typeof Approval>;

export const MAX_NOTE_LENGTH = 500;

export const DecideApprovalRequest = z.object({
  decision: z.enum(['approve', 'decline']),
  note: z.string().trim().max(MAX_NOTE_LENGTH).optional(),
});
export type DecideApprovalRequest = z.infer<typeof DecideApprovalRequest>;

// ---------- folders, review and undo points ----------

export const GrantFolderRequest = z.object({
  /** A folder on your Mac, e.g. /Users/you/Receipts. */
  path: z.string().trim().min(1).max(4096),
});
export type GrantFolderRequest = z.infer<typeof GrantFolderRequest>;

export type GrantFolderResponse = {
  folder: Folder;
  /** The sandbox is already running: it sees the folder after its next fresh start. */
  pendingRestart: boolean;
};

export type FinishResponse = { hasChanges: boolean };

/** What the agent changed in the copy, compared with your real folder (paths are relative to it). */
export type ChangeSet = {
  added: string[];
  changed: string[];
  deleted: string[];
  /** Never merged: links, special files, and files you also changed. */
  rejected: { path: string; reason: string }[];
  /** Send this back to Apply, so exactly what you reviewed is applied. */
  version: string;
};

export const ApplyChangesRequest = z.object({ version: z.string().min(1) });
export type ApplyChangesRequest = z.infer<typeof ApplyChangesRequest>;

export type ApplyResult = { applied: string[]; checkpointId: string | null };

export const Checkpoint = z.object({
  id: z.string(),
  conversationId: z.string(),
  /** Why it was taken, e.g. "Before applying changes". */
  label: z.string(),
  createdAt: z.string(),
  filesChanged: z.number(),
  toolCallId: z.string().optional(),
});
export type Checkpoint = z.infer<typeof Checkpoint>;

// ---------- sandbox ----------

/**
 * The conversation's sandbox as the browser sees it (`sandbox` event). No agent ids:
 * only the server knows them.
 */
export const SandboxView = z.object({
  state: z.enum([
    'none',
    'starting',
    'running',
    'pausing',
    'paused',
    'resuming',
    'stopping',
    'stopped',
    'deleting',
    'deleted',
    'broken',
  ]),
  /** A change (folders or network) waits for the next fresh start: "will restart fresh". */
  pendingRestart: z.boolean(),
  /** Something you should know, e.g. it was stopped instead of paused because disk ran low. */
  notice: z.string().optional(),
  /**
   * The computer isn't responding: the bar offers Reset computer. It is
   * never reset without your click.
   */
  unresponsive: z.boolean().optional(),
});
export type SandboxView = z.infer<typeof SandboxView>;

// ---------- server-sent events ----------

/** Events on GET /api/conversations/:id/events */
export const ConversationEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('snapshot'),
    protocolVersion: z.number(),
    conversation: ConversationSummary,
    items: z.array(Message),
    hasEarlier: z.boolean(),
    live: LiveState,
    queued: z.array(QueuedMessage),
    pendingApprovals: z.array(Approval),
    /** The sandbox, or null before the agent's first step. */
    sandbox: SandboxView.nullable(),
  }),
  z.object({ type: z.literal('item'), item: Message }),
  /** The sandbox changed (sent from the SandboxManager's `onStatusChange`). */
  z.object({ type: z.literal('sandbox'), sandbox: SandboxView }),
  /** An approval was created or changed. */
  z.object({ type: z.literal('approval'), approval: Approval }),
  /** An undo point was taken. */
  z.object({ type: z.literal('checkpoint'), checkpoint: Checkpoint }),
  z.object({ type: z.literal('live'), live: LiveState, queued: z.array(QueuedMessage) }),
  z.object({ type: z.literal('conversation'), conversation: ConversationSummary }),
  z.object({ type: z.literal('deleted') }),
]);
export type ConversationEvent = z.infer<typeof ConversationEvent>;

/** Events on GET /api/events (the conversation list) */
export const ListEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('snapshot'), conversations: z.array(ConversationSummary) }),
  z.object({ type: z.literal('upsert'), conversation: ConversationSummary }),
  z.object({ type: z.literal('remove'), id: z.string() }),
]);
export type ListEvent = z.infer<typeof ListEvent>;

export { normalizeMathDelimiters, answerPlainText } from './answer-text.ts';
export * from './release.ts';
