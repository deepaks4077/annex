/**
 * (owner, 2026-11-12): if 3 steps in one answer are refused by the Locked
 * "always no" list, the answer stops and the conversation says so. The model and the network are
 * fakes (D20); the key is fake too.
 */
import { afterEach, expect, test } from 'bun:test';
import { Secret, type AppSecrets } from '../src/runtime/secrets.ts';
import { startAgent, type TestAgent } from './helpers.ts';
import { spiedSandbox } from './tool-helpers.ts';

const secrets: AppSecrets = {
  openRouter: new Secret('sk-or-v1-FAKEKEY-0000111122223333444455556666'),
  tinyFish: undefined,
  sources: { openRouter: 'test', tinyFish: 'test' },
};

let agent: TestAgent | undefined;
afterEach(async () => {
  await agent?.dispose();
  agent = undefined;
});

const stream = (chunks: unknown[]) =>
  new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });

/** One `bash` tool call per model request. */
function bashCall(n: number, command: string): Response {
  return stream([
    {
      id: `r${String(n)}`,
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `call${String(n)}`,
                type: 'function',
                function: { name: 'bash', arguments: JSON.stringify({ command }) },
              },
            ],
          },
        },
      ],
    },
    {
      id: `r${String(n)}`,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, cost: 0.0001 },
    },
  ]);
}

function text(n: number, value: string): Response {
  return stream([
    {
      id: `t${String(n)}`,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: value } }],
    },
    {
      id: `t${String(n)}`,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55, cost: 0.0001 },
    },
  ]);
}

async function open(model: (n: number) => Response) {
  let calls = 0;
  const fetch = (() => Promise.resolve(model(++calls))) as unknown as typeof globalThis.fetch;
  const spy = spiedSandbox();
  agent = await startAgent(undefined, {}, { secrets, fetch, ...spy.parts });
  const conv = await agent.create();
  const events = agent.events(conv.id);
  await events.until((e) => e.type === 'snapshot');
  return { agent, conv, events, spy, calls: () => calls };
}

test('3 refusals in one answer stop it with a plain note; nothing reaches the sandbox', async () => {
  const commands = ['sudo ls', 'rm -rf ~', 'git push', 'shutdown now', 'reboot'];
  const { agent, conv, events, spy, calls } = await open((n) =>
    bashCall(n, commands[n - 1] ?? 'reboot'),
  );
  await agent.send(conv.id, 'Try these one at a time: sudo ls, rm -rf ~, git push, shutdown now');
  const note = await events.until(
    (e) => e.type === 'item' && e.item.role === 'note' && e.item.text.includes('tried 3 commands'),
  );
  expect(note.type === 'item' && note.item.text).toBe(
    "Alex tried 3 commands that aren't allowed, so it stopped. Tell it what you'd like instead.",
  );
  await events.until((e) => e.type === 'live' && !e.live.running);
  // The 4th command was never even asked for, or, if asked, refused; none ran.
  expect(calls()).toBeLessThanOrEqual(4);
  expect(spy.execs).toEqual([]);
  // All three read as refused ("Not allowed…"), the third too: the stop waits for it to be saved.
  const steps = events.events.flatMap((e) =>
    e.type === 'item' && e.item.step ? [e.item.step] : [],
  );
  expect(steps.map((s) => [s.command, s.status])).toEqual([
    ['sudo ls', 'blocked'],
    ['rm -rf ~', 'blocked'],
    ['git push', 'blocked'],
  ]);
  events.close();
});

test('the count starts again with each answer, and 2 refusals then a plain answer do not stop it', async () => {
  const script = [
    (n: number) => bashCall(n, 'sudo ls'),
    (n: number) => bashCall(n, 'git push'),
    (n: number) => text(n, 'I stopped trying.'),
    (n: number) => bashCall(n, 'sudo id'),
    (n: number) => text(n, 'Still not allowed.'),
  ];
  const { agent, conv, events } = await open((n) => (script[n - 1] ?? ((m) => text(m, 'ok')))(n));
  await agent.send(conv.id, 'first');
  await events.until(
    (e) =>
      e.type === 'item' && e.item.role === 'assistant' && e.item.text.includes('stopped trying'),
  );
  await agent.send(conv.id, 'second');
  await events.until(
    (e) => e.type === 'item' && e.item.role === 'assistant' && e.item.text.includes('Still not'),
  );
  expect(
    events.events.some(
      (e) => e.type === 'item' && e.item.role === 'note' && e.item.text.includes('tried 3'),
    ),
  ).toBe(false);
  events.close();
});
