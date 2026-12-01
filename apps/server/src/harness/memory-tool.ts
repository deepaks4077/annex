import type { MemoryLimits, Topic } from '@alexagent/protocol';
import { z } from 'zod';
import type { MemoryToolPort, MemoryWriteInput, ProposeResult } from '../memory/types.ts';
import { defineHostTool, type HostToolResult } from '../tools/types.ts';

export const MEMORY_TOOL_NAME = 'memory_write';
export const MEMORY_STEP_SUMMARY = 'memory';
export const INVALID_MEMORY_ARGUMENTS = 'Invalid memory arguments';
const UNKNOWN_TOPIC = 'Unknown topic: use one of';

export function memoryArgumentError(error: z.ZodError): string {
  return (
    error.issues.find((issue) => issue.message.startsWith(UNKNOWN_TOPIC))?.message ??
    INVALID_MEMORY_ARGUMENTS
  );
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
          kind: z.enum(['add', 'change', 'forget']),
          text: z.string().optional().describe('Text to add or change.'),
          memoryId: z.string().optional().describe('ID from the memory list to change or forget.'),
          topics: z
            .array(z.enum(ids, { error: unknownTopic }))
            .optional()
            .describe('Choose 1–3 topics for an add. Omit on a change to keep the current topics.'),
          merges: z.array(z.string()).optional().describe('IDs to merge into a changed memory.'),
        }),
      )
      .describe('One change, or several changes to review together as a tidy-up.'),
    makesRoomFor: z
      .number()
      .int()
      .optional()
      .describe('Index of the change the tidy-up makes room for.'),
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
    bad_input: INVALID_MEMORY_ARGUMENTS,
    conversation_gone: 'Conversation no longer exists',
    not_handed_off: 'This memory call has no permission to run',
  } satisfies Record<
    Exclude<
      Extract<ProposeResult, { refused: string }>['refused'],
      'already_saved' | 'memory_full' | 'still_too_full'
    >,
    string
  >;

  function render(result: ProposeResult): HostToolResult {
    if ('cardId' in result)
      return {
        ok: true,
        text: `Shown to the person as a card (${result.cardId}). Don't wait for it; carry on.`,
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
    description: 'Suggest adding, changing or forgetting lasting information the person shared.',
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
