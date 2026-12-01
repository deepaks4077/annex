import { createHash } from 'node:crypto';
import type { MemoryLimits, Topic } from '@alexagent/protocol';
import { z } from 'zod';
import type {
  BadMemoryInput,
  MemoryToolPort,
  MemoryWriteInput,
  ProposeResult,
} from '../memory/types.ts';
import { defineHostTool, type HostToolResult } from '../tools/types.ts';

export const MEMORY_TOOL_NAME = 'memory_write';
export const MEMORY_STEP_SUMMARY = 'memory';
const UNKNOWN_TOPIC = 'Unknown topic: use one of';
const REPEATED_CALL =
  "This exact call already failed in this reply. Fix it as the earlier error says, or tell the person it couldn't be saved.";
const FAILURE_LIMIT =
  "Stop calling memory_write in this reply. Tell the person it couldn't be saved this time.";
const INVALID_ROOM_TARGET = 'makesRoomFor must be the position (from 0) of an item in changes.';

function argumentHash(args: unknown): string {
  const json = JSON.stringify(args, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const entries = Object.entries(value as Record<string, unknown>);
    return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
  return createHash('sha256').update(json).digest('hex');
}

/** One guard per open conversation. Pi's first entry stays fixed through the reply's tool loop. */
export function createMemoryWriteGuard() {
  let run: { first: number; failures: number; hashes: Set<string> } | undefined;
  const cardRounds = new Map<number, number>();

  function refusal(first: number | undefined, args: unknown, failed: boolean) {
    if (first === undefined) return;
    if (run?.first !== first) run = { first, failures: 0, hashes: new Set() };
    if (run.failures >= 4) return FAILURE_LIMIT;
    // Pi supplies no usable argument identity when parsing fails.
    const hash = args === undefined ? undefined : argumentHash(args);
    const repeated = hash !== undefined && run.hashes.has(hash);
    if (failed) {
      run.failures++;
      if (hash !== undefined) run.hashes.add(hash);
    }
    if (repeated) return REPEATED_CALL;
  }

  return {
    beforeCall: (first: number | undefined, args: unknown) => refusal(first, args, false),
    afterFailure: (first: number | undefined, args: unknown) => refusal(first, args, true),
    cardShown(first: number | undefined, turn: number) {
      if (first !== undefined && !cardRounds.has(first)) cardRounds.set(first, turn);
    },
    afterCard(first: number | undefined, turn: number) {
      // Other calls the model issued with the card belong to the same round.
      const cardTurn = first === undefined ? undefined : cardRounds.get(first);
      return cardTurn !== undefined && turn > cardTurn;
    },
    hasCard: () => cardRounds.size > 0,
    endRun(first: number) {
      if (run?.first === first) run = undefined;
      cardRounds.delete(first);
    },
  };
}

const expectedType: Partial<Record<string, string>> = {
  array: 'an array',
  object: 'an object',
  string: 'a string',
  number: 'a number',
  int: 'an integer',
  boolean: 'a boolean',
};

export function memoryArgumentError(error: z.ZodError): string {
  const unknownTopic = error.issues.find((issue) => issue.message.startsWith(UNKNOWN_TOPIC));
  if (unknownTopic) return unknownTopic.message;
  const issue = error.issues[0];
  let path = '';
  for (const part of issue?.path ?? [])
    path += typeof part === 'number' ? `[${part}]` : `${path ? '.' : ''}${String(part)}`;
  path ||= 'arguments';
  if (issue?.code === 'unrecognized_keys') {
    const key = issue.keys[0] ?? '';
    const name = /^[a-zA-Z_$][\w$]*$/u.test(key) ? key : JSON.stringify(key);
    return `${path}: unknown field ${name}.`;
  }
  if (issue?.code === 'invalid_value' && issue.path.at(-1) === 'kind')
    return `${path}: expected add, change or forget.`;
  if (
    path === 'makesRoomFor' &&
    (issue?.code === 'too_big' ||
      issue?.code === 'too_small' ||
      (issue?.code === 'invalid_type' && issue.expected === 'int'))
  )
    return INVALID_ROOM_TARGET;
  if (issue?.code === 'invalid_type')
    return `${path}: expected ${expectedType[issue.expected] ?? 'a valid value'}.`;
  return `${path}: expected a valid value.`;
}

const itemErrors = {
  needs_text: 'an add or change needs text: the full wording of the memory.',
  needs_memory_id: 'a change or forget needs memoryId from the memory list.',
  only_change_merges: 'only a change can have merges.',
  add_memory_id: 'leave out memoryId for an add.',
  forget_text: 'leave out text for a forget.',
  forget_topics: 'leave out topics for a forget.',
  needs_topics: 'an add needs topics from the topic list.',
  invalid_merge_ids: 'merges needs nonempty memory ids from the memory list.',
  invalid_text: 'text must use valid Unicode.',
  invalid_topics: 'topics must contain distinct topic ids within the allowed count.',
};
const argumentErrors = {
  empty_changes: 'changes is empty.',
  invalid_room_target: INVALID_ROOM_TARGET,
  repeated_target: 'changes can touch each memory id only once, including ids in merges.',
  invalid_reason: 'reason must use valid Unicode.',
  duplicate_adds: 'changes cannot add the same memory text twice.',
};

function badInputText(result: BadMemoryInput): string {
  if ('index' in result) return `changes[${result.index}]: ${itemErrors[result.detail]}`;
  if (result.detail) return argumentErrors[result.detail];
  // Older stored refusals have no detail.
  return 'Invalid memory arguments';
}

export function createMemoryTool(
  port: MemoryToolPort,
  topics: readonly Topic[],
  limits: Pick<MemoryLimits, 'itemMinChars' | 'itemMaxChars'>,
) {
  const ids = topics.map(({ id }) => id);
  const unknownTopic = `${UNKNOWN_TOPIC}: ${ids.join(', ')}.`;
  const parameters = z.strictObject({
    changes: z
      .array(
        z.strictObject({
          kind: z
            .enum(['add', 'change', 'forget'])
            .describe(
              'add: a new memory. change: new wording for an existing memory. forget: remove one.',
            ),
          text: z
            .string()
            .optional()
            .describe(
              'Required for add and change: the full wording of the memory, one short sentence. Leave out for forget.',
            ),
          memoryId: z
            .string()
            .optional()
            .describe("Required for change and forget: the memory's id from the list, like m_12."),
          topics: z
            .array(z.enum(ids, { error: unknownTopic }))
            .optional()
            .describe('Choose 1–3 topics for an add. Omit on a change to keep the current topics.'),
          merges: z
            .array(z.string())
            .optional()
            .describe(
              "Only to combine memories: the ids of the OTHER memories folded into this change. Never this memory's own id.",
            ),
        }),
      )
      .describe('One change, or several changes to review together as a tidy-up.'),
    makesRoomFor: z
      .number()
      .int()
      .optional()
      .describe(
        'In a tidy-up, the position (counting from 0) of the item in changes that the other changes make room for, usually the add.',
      ),
    askFirst: z.boolean().optional().describe("Whether to ask for the person's OK."),
    reason: z.string().optional().describe('Why you are asking, up to 120 characters.'),
  });
  const refusalText = {
    memory_off: 'Memory is off',
    looks_like_secret: 'Looks like a secret',
    too_short: `Too short (under ${String(limits.itemMinChars)} characters)`,
    too_long: `Too long (over ${String(limits.itemMaxChars)} characters)`,
    unknown_topic: unknownTopic,
    unknown_memory: 'Unknown memory',
    no_longer_exists: 'No longer exists',
    no_change: 'Nothing to change: those memories already say that.',
    too_many_open_cards: 'Too many open memory cards',
    card_too_large: 'Memory card is too large',
    conversation_gone: 'Conversation no longer exists',
    not_handed_off: 'This memory call has no permission to run',
  } satisfies Record<
    Exclude<
      Extract<ProposeResult, { refused: string }>['refused'],
      'already_saved' | 'memory_full' | 'still_too_full' | 'bad_input'
    >,
    string
  >;

  function render(result: ProposeResult): HostToolResult {
    if ('cardId' in result)
      return {
        ok: true,
        text: `Shown to the person as a card (${result.cardId}). It is NOT saved yet: don't say it's saved. Your reply ends here; their decision will be sent to you as a message.`,
        endsReply: true,
        details: {},
      };
    if ('saved' in result)
      return {
        ok: true,
        text: `Saved as ${result.saved}. The person sees a note and can undo it.`,
        details: {},
      };
    if (result.refused === 'already_saved')
      return { ok: true, text: `Already saved as ${result.memoryId}.`, details: {} };
    if (result.refused === 'bad_input')
      return { ok: false, text: badInputText(result), details: {} };
    if ('wouldUse' in result) {
      const use = result.wouldUse.toLocaleString('en-US');
      const limit = result.limit.toLocaleString('en-US');
      return {
        ok: false,
        text: `Memory is full: this would use ${use} of ${limit} tokens. Make room first: call memory_write once with this change plus changes that merge, shorten or forget other memories (stale ones first), and set makesRoomFor.`,
        details: {},
      };
    }
    return { ok: false, text: refusalText[result.refused], details: {} };
  }

  return defineHostTool({
    name: MEMORY_TOOL_NAME,
    description:
      'Suggest adding, changing or forgetting lasting information the person shared. To change a memory, send its memoryId and its full new text.',
    parameters,
    runsIn: 'none',
    replaySafe: true,
    content: 'other',
    summary: () => MEMORY_STEP_SUMMARY,
    run(args, { ticket }) {
      try {
        // Pi passes JSON, so a Zod optional field is either present with a value or absent.
        return Promise.resolve(render(port.propose(ticket, args as MemoryWriteInput)));
      } catch {
        return Promise.resolve({
          ok: false,
          text: "Memory isn't available right now.",
          details: {},
        });
      }
    },
  });
}
