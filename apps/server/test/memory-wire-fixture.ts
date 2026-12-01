import { expect } from 'bun:test';
import { DEFAULT_OPENROUTER_MODEL } from '@alexagent/protocol';
import { z } from 'zod';
import { defineHostTool } from '../src/tools/types.ts';

export const pauseOtherCall = { id: 'call_other_step', name: 'pause_fixture', args: {} };

export const guardedPauseCall = (kind: 'host' | 'sandbox') =>
  kind === 'host'
    ? { ...pauseOtherCall, id: 'call_guarded_after_crash' }
    : { id: 'call_guarded_after_crash', name: 'bash', args: { command: 'ls' } };

export const pauseOtherTool = defineHostTool({
  name: pauseOtherCall.name,
  description: 'Offline pause fixture',
  parameters: z.object({}),
  runsIn: 'none',
  replaySafe: true,
  content: 'other',
  summary: () => 'Offline pause fixture',
  run: () => Promise.resolve({ ok: true, text: 'Fixture ran.', details: {} }),
});

export type WireMessage = {
  role: string;
  content: string | { type: string; text?: string }[] | null;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
};
export type WireRequest = {
  model: string;
  messages: WireMessage[];
  tools?: { function: { name: string; description?: string; parameters?: unknown } }[];
};
type ReplyTool = { id?: string; name: string } & (
  { args: unknown; rawArgs?: never } | { args?: never; rawArgs: string }
);

export function modelWire(
  reply: (
    body: WireRequest,
    count: number,
    signal: AbortSignal,
  ) => Response | Promise<Response> = () => modelReply('Finished the turn.'),
) {
  const calls: WireRequest[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    expect(request.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    const body = (await request.json()) as WireRequest;
    calls.push(body);
    return reply(body, calls.length, request.signal);
  };
  return { calls, fetch: Object.assign(fetch, { preconnect: () => undefined }) };
}

export function modelReply(
  text: string,
  options: { promptTokens?: number; tool?: ReplyTool; tools?: ReplyTool[] } = {},
) {
  const tools = options.tools ?? (options.tool ? [options.tool] : []);
  const chunks = [
    {
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            ...(text ? { content: text } : {}),
            ...(tools.length
              ? {
                  tool_calls: tools.map((tool, index) => ({
                    index,
                    id: tool.id ?? 'call_fixture',
                    type: 'function',
                    function: {
                      name: tool.name,
                      arguments: tool.rawArgs ?? JSON.stringify(tool.args),
                    },
                  })),
                }
              : {}),
          },
        },
      ],
    },
    {
      choices: [{ index: 0, delta: {}, finish_reason: tools.length ? 'tool_calls' : 'stop' }],
      usage: {
        prompt_tokens: options.promptTokens ?? 50,
        completion_tokens: 8,
        total_tokens: (options.promptTokens ?? 50) + 8,
        cost: 0.0001,
        is_byok: false,
      },
    },
  ];
  const body = chunks
    .map((chunk) => 'data: ' + JSON.stringify({ ...chunk, id: 'memory-fixture' }) + '\n\n')
    .join('');
  return new Response(body + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

export function wireParts(message?: WireMessage): string[] {
  const content = message?.content;
  if (!content) return [];
  if (typeof content === 'string') return [content];
  expect(content.every((part) => part.type === 'text' && typeof part.text === 'string')).toBe(true);
  return content.map((part) => part.text ?? '');
}

export function wireUsers(request?: WireRequest) {
  return request?.messages.filter((message) => message.role === 'user').map(wireParts) ?? [];
}

export function wireSystems(request?: WireRequest) {
  return request?.messages.filter((message) => message.role === 'system').flatMap(wireParts) ?? [];
}

export function expectSeparateUserParts(request: WireRequest | undefined) {
  const person = request?.messages.find((message) => message.role === 'user');
  expect(Array.isArray(person?.content)).toBe(true);
}

export const REAL_MODEL = DEFAULT_OPENROUTER_MODEL;
