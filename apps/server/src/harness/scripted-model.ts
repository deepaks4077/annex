/**
 * Scripted stand-in for the real model (MVP): pi-ai's faux provider, with replies chosen from the
 * user's latest message. It goes through Pi Durable exactly as OpenRouter will, so saving, streaming,
 * stopping and crash recovery are the real code paths.
 */
import {
  SCRIPTED_MODEL,
  SCRIPTED_SLOW_MODEL,
  splitModelId,
  type ModelId,
} from '@alexagent/protocol';
import {
  calculateCost,
  createModels,
  type MutableModels,
  type Provider,
} from '@earendil-works/pi-ai/models';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import type { AssistantMessage, Context, Message } from '@earendil-works/pi-ai';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxProviderHandle,
  type FauxResponseFactory,
} from '@earendil-works/pi-ai/providers/faux';
import { memoryDecisionReply } from './memory-decision.ts';
import { memoryFreeContent } from './memory-hook.ts';
import { MEMORY_TOOL_NAME } from './memory-tool.ts';

export type ModelRef = { provider: string; modelId: string };

/** `"<provider>/<model>"` → Pi's model reference (the id's two halves, unchanged). */
export function modelRefOf(id: ModelId): ModelRef {
  const { provider, model } = splitModelId(id);
  return { provider, modelId: model };
}

/** Pi's model reference → `"<provider>/<model>"`. */
export function modelIdFromRef(ref: ModelRef | undefined): ModelId | undefined {
  return ref ? `${ref.provider}/${ref.modelId}` : undefined;
}

export function createScriptedModels(speed: { normal: number; slow: number }): MutableModels {
  const models = createModels();
  for (const [id, tokensPerSecond] of [
    [SCRIPTED_MODEL, speed.normal],
    [SCRIPTED_SLOW_MODEL, speed.slow],
  ] as const) {
    const ref = modelRefOf(id);
    const faux = fauxProvider({
      provider: ref.provider,
      models: [{ id: ref.modelId, name: id, cost: SCRIPTED_COST }],
      tokensPerSecond,
      tokenSize: { min: 1, max: 2 },
    });
    keepScripted(faux);
    models.setProvider(withCost(faux.provider));
  }
  return models;
}

/**
 * The faux provider always reports zero cost, even for a model with prices. Real providers price
 * each response with `calculateCost`, so do the same here on the final message of every stream.
 */
export function withCost(provider: Provider): Provider {
  const priced = (model: Parameters<typeof calculateCost>[0], message: AssistantMessage) => ({
    ...message,
    usage: { ...message.usage, cost: calculateCost(model, message.usage) },
  });
  const wrap =
    <A extends unknown[]>(
      stream: (model: never, ...rest: A) => ReturnType<Provider['stream']>,
    ): ((model: Parameters<Provider['stream']>[0], ...rest: A) => ReturnType<Provider['stream']>) =>
    (model, ...rest) => {
      const inner = stream(model as never, ...rest);
      const outer = createAssistantMessageEventStream();
      void (async () => {
        for await (const event of inner) {
          if (event.type === 'done')
            outer.push({ ...event, message: priced(model, event.message) });
          else if (event.type === 'error')
            outer.push({ ...event, error: priced(model, event.error) });
          else outer.push(event);
        }
        outer.end(priced(model, await inner.result()));
      })();
      return outer;
    };
  return {
    ...provider,
    stream: wrap(provider.stream.bind(provider)),
    streamSimple: wrap(provider.streamSimple.bind(provider)),
  };
}

/** Dollars per million tokens: made up, but non-zero so usage has something to count. */
const SCRIPTED_COST = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

/**
 * Which failure a message asks for. Pi decides whether to retry by matching the error TEXT against
 * its own patterns (pi-ai utils/retry), so each text is chosen for the way Pi will treat it.
 */
export type FailureMode = '429' | '503' | '400' | 'drop' | 'hang';

export const FAILURE_TEXT = {
  '429': '429 Too Many Requests: rate limit', // retryable
  '503': '503 Service Unavailable', // retryable
  '400': '400 Bad Request: invalid request', // matches no pattern: not retryable
  drop: 'connection lost', // retryable
} as const;

/** The failure a message asks for; undefined when it isn't asking for one. */
export function failureMode(message: string): FailureMode | undefined {
  const m = message.trim().toLowerCase();
  if (/\bhang\b/.test(m)) return 'hang';
  if (/\bdrop\b/.test(m)) return 'drop';
  if (m.includes('fail') || m.includes('error')) {
    if (/\b429\b/.test(m)) return '429';
    if (/\b503\b/.test(m)) return '503';
    return '400';
  }
  return undefined;
}

/**
 * How many times the model has been asked for this message. The faux provider is shared by every
 * conversation, so its own call counter can't be used. A retry resends the same context, so the
 * user messages (text plus the time Pi stamped them) identify the message being answered.
 */
const attempts = new Map<string, number>();
const MAX_TRACKED = 1000;

function attemptFor(context: Context): number {
  const key = context.messages
    .filter((m) => m.role === 'user')
    .map((m) => `${String(m.timestamp)}:${userText(m)}`)
    .join('\u0000');
  const attempt = (attempts.get(key) ?? 0) + 1;
  attempts.delete(key);
  attempts.set(key, attempt);
  if (attempts.size > MAX_TRACKED) {
    const oldest = attempts.keys().next();
    if (!oldest.done) attempts.delete(oldest.value);
  }
  return attempt;
}

function userText(m: Message | undefined): string {
  if (m?.role !== 'user') return '';
  const content = memoryFreeContent(m);
  return typeof content === 'string'
    ? content
    : content.map((p) => (p.type === 'text' ? p.text : '')).join('');
}

/** `hang`: never answers until the request is cancelled, then reports it as stopped. */
function hangUntilAborted(signal: AbortSignal | undefined): Promise<AssistantMessage> {
  return new Promise((resolve) => {
    const stopped = () => resolve(fauxAssistantMessage('', { stopReason: 'aborted' }));
    if (!signal || signal.aborted) return stopped();
    signal.addEventListener('abort', stopped, { once: true });
  });
}

/** The faux provider consumes one queued step per call; keep the queue full of the script. */
function keepScripted(faux: FauxProviderHandle): void {
  const step: FauxResponseFactory = (context, options) => {
    if (faux.getPendingResponseCount() < 100)
      faux.appendResponses(Array<typeof step>(1000).fill(step));
    const last = context.messages.at(-1);
    const users = context.messages.filter((m) => m.role === 'user');
    const input = users.at(-1);
    // Pi's request to summarize older messages: one user message, its transcript.
    const summary = users.length === 1 ? scriptedSummary(userText(input)) : undefined;
    if (summary !== undefined) return fauxAssistantMessage(summary);
    const content = input ? memoryFreeContent(input) : undefined;
    const parts = Array.isArray(content) ? content : [];
    const first = parts[0];
    const share =
      first?.type === 'text' &&
      /^The person shared: `(?:\/home\/alex\/|~\/)shared\//.test(first.text);
    const text = share
      ? parts
          .slice(1)
          .map((part) => (part.type === 'text' ? part.text : ''))
          .join('')
      : userText(input);
    if (share && !text && last?.role === 'user')
      return fauxAssistantMessage(
        'I have the shared items. What would you like me to do with them?',
      );
    if (last?.role === 'toolResult') {
      const next = scenarioNext(text, context.messages, last);
      if (next) return fauxAssistantMessage(next, { stopReason: 'toolUse' });
      return fauxAssistantMessage(afterStep(toolResultText(last), last.isError, last.toolName));
    }
    const memoryReply = memoryDecisionReply(text);
    if (memoryReply) return fauxAssistantMessage(memoryReply);
    const followUp = approvalFollowUp(text);
    if (followUp?.kind === 'approved') {
      // Retry exactly the step that was blocked, with the same arguments.
      const blocked = blockedCall(context.messages, followUp.id);
      if (blocked)
        return fauxAssistantMessage(fauxToolCall(blocked.name, blocked.args), {
          stopReason: 'toolUse',
        });
      return fauxAssistantMessage(`I can't find the step that request ${followUp.id} was for.`);
    }
    if (followUp?.kind === 'declined')
      return fauxAssistantMessage(
        followUp.note
          ? `Understood, I won't run it. Your note: “${followUp.note}”.`
          : "Understood, I won't run it.",
      );
    if (SCENARIO.test(text))
      return fauxAssistantMessage(fauxToolCall('bash', { command: 'ls' }), {
        stopReason: 'toolUse',
      });
    if (
      text.trim() === 'web-page' &&
      getCurrentTools(context.messages).some((tool) => tool.name === 'web_page')
    )
      return fauxAssistantMessage(fauxToolCall('web_page', {}), { stopReason: 'toolUse' });
    const call = toolCommand(text);
    if (call)
      return fauxAssistantMessage(fauxToolCall(call.name, call.args), { stopReason: 'toolUse' });
    const mode = failureMode(text);
    if (!mode) return fauxAssistantMessage(scriptedReply(text, users.length).text);
    const error = (partial: string, errorMessage: string) =>
      fauxAssistantMessage(partial, { stopReason: 'error', errorMessage });
    switch (mode) {
      case 'hang':
        return hangUntilAborted(options?.signal);
      case '429': // rate-limited twice, then it works
        return attemptFor(context) <= 2
          ? error('', FAILURE_TEXT['429'])
          : fauxAssistantMessage(
              'The rate limit cleared, so this answer got through on the third try.',
            );
      case 'drop': // the connection drops partway through the first try
        return attemptFor(context) <= 1
          ? error('Here is the start of an answer, and then', FAILURE_TEXT.drop)
          : fauxAssistantMessage('The connection came back, so here is the whole answer.');
      case '503':
        return error('', FAILURE_TEXT['503']);
      case '400':
        return error('', FAILURE_TEXT['400']);
    }
  };
  faux.setResponses(Array<typeof step>(1000).fill(step));
}

/**
 * The scripted answer to Pi's summary request (compaction.js `summaryPrompt`): the outline Pi asks
 * for, filled from the transcript's own lines. Undefined for anything else.
 */
export function scriptedSummary(prompt: string): string | undefined {
  const m = /^<conversation>\n([\s\S]*)\n<\/conversation>\n\n[\s\S]*Use this EXACT format/.exec(
    prompt,
  );
  if (!m) return undefined;
  const asked = [...(m[1] ?? '').matchAll(/^\[User\]: (.+)$/gm)].map((x) => (x[1] ?? '').trim());
  const shorten = (t: string) => (t.length > 80 ? `${t.slice(0, 80)}…` : t);
  return [
    '## Goal',
    '- Try out the scripted stand-in (this summary is scripted too).',
    '',
    '## Constraints & Preferences',
    '- (none)',
    '',
    '## Progress',
    '### Done',
    ...(asked.length ? asked.map((t) => `- [x] Answered: "${shorten(t)}"`) : ['- (nothing yet)']),
    '',
    '### In Progress',
    '- [ ] (none)',
    '',
    '### Blocked',
    '- (none)',
    '',
    '## Key Decisions',
    '- **Scripted replies only**: no AI service is called.',
    '',
    '## Next Steps',
    '1. Answer the next message.',
    '',
    '## Critical Context',
    '- (none)',
  ].join('\n');
}

/**
 * `run <command>` or `change <command>` asks the scripted model to call the `bash` tool with that
 * command. The permission check decides: look-only commands run, others ask you first.
 */
export function runCommand(message: string): string | undefined {
  const m = /^(?:run|change)\s+([\s\S]+)$/i.exec(message.trim());
  return m?.[1]?.trim() || undefined;
}

/** `Approved <id>` / `Declined <id>: <note>`, the follow-ups from the ApprovalService. */
export function approvalFollowUp(
  message: string,
): { kind: 'approved'; id: string } | { kind: 'declined'; id: string; note?: string } | undefined {
  const approved = /^Approved (\S+)$/.exec(message.trim());
  if (approved?.[1]) return { kind: 'approved', id: approved[1] };
  const declined = /^Declined ([^\s:]+)(?::\s*([\s\S]*))?$/.exec(message.trim());
  if (declined?.[1])
    return {
      kind: 'declined',
      id: declined[1],
      ...(declined[2]?.trim() ? { note: declined[2].trim() } : {}),
    };
  return undefined;
}

/** The call whose result said "needs the user's approval (request <id>)". */
function blockedCall(
  messages: readonly Message[],
  id: string,
): { name: string; args: ToolCallArgs } | undefined {
  const blocked = [...messages]
    .reverse()
    .find((m) => m.role === 'toolResult' && toolResultText(m).includes(`(request ${id})`));
  if (blocked?.role !== 'toolResult') return undefined;
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    for (const part of m.content)
      if (part.type === 'toolCall' && part.id === blocked.toolCallId)
        return { name: part.name, args: part.arguments };
  }
  return undefined;
}

function toolResultText(m: Message): string {
  if (m.role !== 'toolResult') return '';
  return m.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
}

/**
 * `read <path>`, `write <path>: <content>`, `edit <path>: <old> -> <new>`, or `run`/`change <command>`:
 * a call to one of Pi's built-in tools. `search <words>` (or `search news: <words>`)
 * calls `web_search`. `remember <text>` and `forget <id>` call `memory_write`.
 */
export function toolCommand(message: string): { name: string; args: ToolCallArgs } | undefined {
  const t = message.trim();
  const remember = /^remember\s+([\s\S]+)$/i.exec(t);
  if (remember?.[1])
    return {
      name: MEMORY_TOOL_NAME,
      args: { changes: [{ kind: 'add', text: remember[1], topics: ['personal'] }] },
    };
  const forget = /^forget\s+(\S+)$/i.exec(t);
  if (forget?.[1])
    return {
      name: MEMORY_TOOL_NAME,
      args: { changes: [{ kind: 'forget', memoryId: forget[1] }] },
    };
  const search = /^search(?:\s+(news|research):)?\s+([\s\S]+)$/i.exec(t);
  if (search?.[2])
    return {
      name: 'web_search',
      args: {
        query: search[2].trim(),
        ...(search[1] ? { kind: search[1].toLowerCase() } : {}),
      },
    };
  const read = /^read\s+(\S+)$/i.exec(t);
  if (read?.[1]) return { name: 'read', args: { path: read[1] } };
  const write = /^write\s+([^:\s]+):\s?([\s\S]*)$/i.exec(t);
  if (write?.[1]) return { name: 'write', args: { path: write[1], content: write[2] ?? '' } };
  const edit = /^edit\s+([^:\s]+):\s?([\s\S]+?)\s+->\s+([\s\S]*)$/i.exec(t);
  if (edit?.[1] && edit[2] !== undefined)
    return {
      name: 'edit',
      args: { path: edit[1], edits: [{ oldText: edit[2], newText: edit[3] ?? '' }] },
    };
  const command = runCommand(t);
  return command === undefined ? undefined : { name: 'bash', args: { command } };
}

/** scenario: "Summarize my receipts". */
const SCENARIO = /^summari[sz]e my receipts\b/i;
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The scenario's next step: after you ask for a summary, it looks first (`ls`, look-only, so it runs at
 * once), then writes summary.csv with a command (not look-only, so it asks you first).
 */
function scenarioNext(
  text: string,
  messages: readonly Message[],
  last: Extract<Message, { role: 'toolResult' }>,
): ReturnType<typeof fauxToolCall> | undefined {
  if (!SCENARIO.test(text) || last.isError) return undefined;
  const call = callOf(messages, last.toolCallId);
  if (call?.name !== 'bash' || call.args.command !== 'ls') return undefined;
  const files = toolResultText(last)
    .split('\n')
    .map((f) => f.trim())
    .filter((f) => f && f !== 'summary.csv');
  const format = `'receipt\\n${files.map(() => '%s\\n').join('')}'`;
  const into = ['>', 'summary.csv'].join(' ');
  return fauxToolCall('bash', {
    command: `printf ${format} ${files.map(quote).join(' ')} ${into}`,
  });
}

function callOf(messages: readonly Message[], id: string) {
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    for (const part of m.content)
      if (part.type === 'toolCall' && part.id === id)
        return { name: part.name, args: part.arguments };
  }
  return undefined;
}

/**
 * The scripted answer after a step, from what the model sees: Pi's result text, whether it is an
 * error, and which tool ran.
 */
export function afterStep(result: string, isError = false, tool = 'bash'): string {
  if (tool === MEMORY_TOOL_NAME)
    return result.replace(/<\/?harness>/g, '').trim() || "Memory isn't available right now.";
  if (result.includes("needs the user's approval"))
    return 'This step needs your OK first. Approve or decline the request above, and I will carry on.';
  const denied = /This step is not allowed: (.+?)\. Do not retry/.exec(result);
  if (denied) return `I can't do that: ${denied[1] ?? 'it is not allowed'}. I won't try it again.`;
  if (
    result.includes('There is no tool called web_search') ||
    result.startsWith('Web search is off')
  )
    return "Web search isn't available: no TinyFish key is set up.";
  if (result.includes('There is no tool called'))
    return "I tried a tool that doesn't exist, so it was blocked.";
  if (tool === 'web_search') {
    if (!isError) return 'I searched the web. The results are in the step above.';
    // Pi's own note for a tool it doesn't have comes wrapped in <harness>…</harness>.
    const said = result.replace(/<\/?harness>/g, '').trim();
    if (/not (?:found|available)|unknown tool|no tool/i.test(said))
      return "Web search isn't available: no TinyFish key is set up.";
    return `The search didn't work: ${said.split('\n')[0] ?? ''}`;
  }
  if (!isError)
    return tool === 'bash'
      ? 'Done: the command finished successfully. Its output is in the step above.'
      : `Done: the ${tool} step finished. The step above shows the result.`;
  const exit = /Command exited with code (-?\d+)/.exec(result);
  if (exit)
    return `The command failed with exit code ${exit[1]}. The step above shows what it printed.`;
  if (result.includes('time limit'))
    return 'The command took too long, so it was stopped at its time limit.';
  if (result.includes('Too many busy workers'))
    return "All the sandboxes are busy right now, so I couldn't run that. Try again in a minute.";
  if (result.includes('interrupted'))
    return "The app stopped while the command was running, so it was cut off. I won't run it again on my own.";
  if (result.includes('Stopped')) return 'The command was stopped before it finished.';
  return `The step couldn't run: ${result.split('\n')[0] ?? ''}`;
}

type ToolCallArgs = Parameters<typeof fauxToolCall>[1];

export type ScriptedReply = { kind: 'text'; text: string };

/** The script for ordinary messages (failures are in `failureMode`). Exported for tests. */
export function scriptedReply(message: string, turn: number): ScriptedReply {
  const m = message.trim().toLowerCase();
  if (/^(hi|hello|hey)\b/.test(m)) {
    return {
      kind: 'text',
      text: "Hello! I'm the scripted stand-in for Annex's real model. Nothing here calls an AI service yet. Type **help** to see what I can do.",
    };
  }
  if (m === 'help' || m === '?') return { kind: 'text', text: HELP };
  if (m.includes('long') || m.includes('story')) return { kind: 'text', text: LONG };
  if (m.includes('markdown') || m.includes('format')) return { kind: 'text', text: MARKDOWN };
  if (m.includes('plan') || m.includes('trip') || m.includes('receipt'))
    return { kind: 'text', text: PLAN };
  const quoted = message.trim().length > 200 ? `${message.trim().slice(0, 200)}…` : message.trim();
  const variants = [
    `You said: “${quoted}”.\n\nThis is a scripted reply, so I can't really help with that yet. Type **help** for the things I respond to.`,
    `Noted: “${quoted}”.\n\nI'm still the scripted stand-in. Try **long** to watch a long answer stream in, then press stop halfway.`,
    `Got it: “${quoted}”.\n\nScripted reply #${turn}. Try **fail** to see how a model error looks.`,
  ];
  return { kind: 'text', text: variants[turn % variants.length] ?? '' };
}

const HELP = `Here is what the script responds to:

- **hello** greets you.
- **long** writes a long answer slowly enough to press stop halfway.
- **markdown** shows formatting: headings, lists and code.
- **plan** shows the kind of answer the real agent will give for a task.
- **run** followed by a command (for example **run ls /**) runs it in this conversation's sandbox and shows it as a step. Commands that only look (such as ls or cat) run straight away; others ask for your OK first.
- **change** followed by a command (for example **change touch notes.txt**) does the same, for a command that changes things, so you see an approval card.
- **read**, **write** and **edit** use the agent's file tools: **read notes.txt**, **write notes.txt: some text**, **edit notes.txt: old -> new**. Inside the folder you gave it they run straight away; elsewhere, writing asks first.
- **search** followed by words (for example **search Bun JavaScript runtime**, or **search news: …**) searches the web with TinyFish, once a TinyFish key is set up. Every search is shown as a step.
- **Summarize my receipts** walks through the main example: give the conversation a folder first, then the agent lists it and writes summary.csv in its copy.
- **fail** makes the model call fail at once with a plain error, with no retry. **fail 400** does the same.
- **fail 429** gets a rate-limit error twice, retries on its own, and then answers.
- **fail 503** gets a "service unavailable" error every time, so it retries, then gives up.
- **drop** loses the connection halfway through an answer, then recovers on the retry.
- **hang** never answers. Press stop to end it.
- Anything else is echoed back.

Switch the model to **Scripted (slow)** to make every answer crawl.`;

const LONG = `Here's a long answer, so you can watch it arrive and try the stop button.

When the real agent works on a task, a single answer can take a while. It might read a dozen files, run a few commands, and then write a summary. During all of that you see the text appear as it's written. Every word you have already seen is saved first, so if the app crashes, the answer picks up where it left off instead of starting again.

Try it: while this is still being written, quit the app with Control-C in the terminal and start it again. The answer should carry on by itself after the restart, and the page should reconnect without a reload.

The stop button works differently. It ends the answer at once and keeps what was written so far, marked as stopped. Anything you send while an answer is being written waits its turn and is answered next.

That's the whole tour of the long answer. If you got here without pressing stop, try **long** again and press it halfway.`;

const MARKDOWN = `# A heading

Some **bold**, some *italic*, and \`inline code\`.

## A list

1. First item
2. Second item
   - A nested point
3. Third item

## A code block

\`\`\`ts
function greet(name: string): string {
  return \`Hello, \${name}\`;
}
\`\`\`

> A quote, for good measure.

[A link to example.com](https://example.com). Links show their address before you open them.`;

const PLAN = `Here's how I'd approach that, once I have real tools:

1. **Gather.** Read the folder you gave me and list what's there.
2. **Sort.** Group the items by date and type, and flag anything I can't read.
3. **Draft.** Write the summary into a new file in my working copy, not your real folder.
4. **Check in.** Tell you what changed in the copy.

Nothing above actually ran: I'm the scripted stand-in, and tools come in a later milestone.`;
