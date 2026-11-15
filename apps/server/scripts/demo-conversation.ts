#!/usr/bin/env bun
/**
 * Development only: starts a throwaway Annex with one made-up conversation, for the README
 * screenshot (`.github/assets/annex-conversation.png`). Not a package script, and never used by
 * `bun run start` or `bun run preview`.
 *
 *   bun apps/server/scripts/demo-conversation.ts [--port 4428]
 *
 * - Everything lives in a new folder, /tmp/annex-demo (data, Alex's computers, folder copies, and a
 *   made-up "Receipts" folder). Your own data, keys and folders are never read or changed.
 * - The key is a fake held in memory (no Keychain). OpenRouter is a pretend one inside this
 *   process that plays a fixed conversation: no network, no cost.
 * - Alex's computer is the real one, so run `bun run setup` first.
 *
 * It prints a sign-in link; open it in a browser profile of its own. Ctrl-C stops it and removes
 * the temporary folder.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAlexAgent } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { listen, serveWebApp } from '../src/runtime/serve.ts';
import { Secret } from '../src/runtime/secrets.ts';
import { imageDir, smolvmDir } from '../src/tools/sandbox/local-runtime.ts';

const RECEIPTS: [string, string][] = [
  ['2026-10-03-bakery.txt', 'Bakery, 3 October 2026, 14.20'],
  ['2026-10-11-hardware-store.txt', 'Hardware store, 11 October 2026, 38.75'],
  ['2026-10-19-train-tickets.txt', 'Train tickets, 19 October 2026, 62.00'],
  ['2026-10-27-pharmacy.txt', 'Pharmacy, 27 October 2026, 9.90'],
];

const QUESTION =
  'Could you go through my October receipts and make a short summary I can send to my accountant?';

const SUMMARY_CSV = `date,shop,amount
2026-10-03,Bakery,14.20
2026-10-11,Hardware store,38.75
2026-10-19,Train tickets,62.00
2026-10-27,Pharmacy,9.90
,Total,124.85
`;

const FINAL_ANSWER = `Here's October at a glance:

| Date | Shop | Amount |
| --- | --- | ---: |
| 3 Oct | Bakery | 14.20 |
| 11 Oct | Hardware store | 38.75 |
| 19 Oct | Train tickets | 62.00 |
| 27 Oct | Pharmacy | 9.90 |
| | **Total** | **124.85** |

I saved it as **summary.csv** in my copy of Receipts. Nothing in your own folder has changed yet: check the new file, and apply it when you're happy.`;

/** The models list the pretend OpenRouter returns: the default model, passing every check. */
const MODELS = {
  data: [
    {
      id: 'deepseek/deepseek-v4.1-flash-1017',
      name: 'DeepSeek: DeepSeek V4.1 Flash 1017',
      description: 'Fast and inexpensive.',
      context_length: 1048576,
      architecture: { input_modalities: ['text', 'image'] },
      supported_parameters: ['tools', 'reasoning', 'max_tokens'],
      endpoints: ['/api/v1/chat/completions'],
      pricing: { prompt: '0.00000015', completion: '0.0000006' },
      top_provider: { max_completion_tokens: 65536 },
    },
  ],
};

function stream(delta: Record<string, unknown>, finish: 'stop' | 'tool_calls'): Response {
  const chunks = [
    { id: 'demo', object: 'chat.completion.chunk', choices: [{ index: 0, delta }] },
    {
      id: 'demo',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
      usage: { prompt_tokens: 1200, completion_tokens: 120, total_tokens: 1320, cost: 0.0003 },
    },
  ];
  return new Response(
    `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function toolCall(text: string, name: string, args: Record<string, unknown>): Response {
  return stream(
    {
      role: 'assistant',
      content: text,
      tool_calls: [
        {
          index: 0,
          id: `call-${name}`,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    'tool_calls',
  );
}

/** The pretend OpenRouter: answers from how many steps have run since the question. */
function pretendOpenRouter(guestFolder: () => string): typeof fetch {
  const f = async (input: string | URL | Request, init: RequestInit = {}) => {
    const req = new Request(input as string, init);
    const url = new URL(req.url);
    if (url.pathname === '/api/v1/models') return Response.json(MODELS);
    if (url.pathname === '/api/v1/key')
      return Response.json({
        data: { label: 'demo', limit: 10, limit_remaining: 9.5, usage: 0.5 },
      });
    if (url.pathname !== '/api/v1/chat/completions')
      return new Response('Not available in the demo', { status: 404 });
    const body = (await req.json()) as { messages: { role: string }[] };
    const lastUser = body.messages.map((m) => m.role).lastIndexOf('user');
    const steps = body.messages.slice(lastUser).filter((m) => m.role === 'tool').length;
    if (steps === 0) return toolCall('', 'bash', { command: `ls ${guestFolder()}` });
    if (steps === 1)
      return toolCall('', 'write', { path: `${guestFolder()}/summary.csv`, content: SUMMARY_CSV });
    return stream({ role: 'assistant', content: FINAL_ANSWER }, 'stop');
  };
  return f as typeof fetch;
}

const portArg = process.argv.indexOf('--port');
const port = portArg > 0 ? Number(process.argv[portArg + 1]) : 4428;
// A fixed, short folder: it shows in the screenshot, and macOS limits socket paths in the runtime folder.
const base = '/tmp/annex-demo';
const home = join(base, 'home');
// Bun caches homedir at startup, so enter the made-up home in a fresh process. Only the verified
// installed program/image are reused; conversation data, copies and computers stay under base.
if (!process.argv.includes('--throwaway-home')) {
  if (existsSync(base)) {
    console.error(
      `${base} already exists: another demo is running, or one was cut off. Remove it first.`,
    );
    process.exit(1);
  }
  const child = Bun.spawn(
    [process.execPath, import.meta.path, ...process.argv.slice(2), '--throwaway-home'],
    {
      env: {
        ...process.env,
        HOME: home,
        ALEXAGENT_SMOLVM_DIR: smolvmDir(),
        ALEXAGENT_IMAGE_DIR: imageDir(),
      },
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    },
  );
  process.on('SIGINT', () => child.kill('SIGINT'));
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  process.exit(await child.exited);
}
if (process.env.HOME !== home) throw new Error('The demo requires its own throwaway home');
// A made-up home keeps the screenshot friendly without touching your own folders.
const folder = join(home, 'Documents', 'Receipts');
mkdirSync(folder, { recursive: true });
for (const [name, text] of RECEIPTS) writeFileSync(join(folder, name), `Receipt: ${text}\n`);

const env: Record<string, string | undefined> = {
  // Only where setup keeps the sandbox program and Linux system is taken from your environment.
  ALEXAGENT_CACHE_DIR: process.env.ALEXAGENT_CACHE_DIR,
  ALEXAGENT_SMOLVM_DIR: process.env.ALEXAGENT_SMOLVM_DIR,
  ALEXAGENT_IMAGE_DIR: process.env.ALEXAGENT_IMAGE_DIR,
  HOME: home,
  PATH: process.env.PATH,
  ALEXAGENT_PORT: String(port),
  ALEXAGENT_DATA_DIR: join(base, 'data'),
  ALEXAGENT_RUNTIME_DIR: join(base, 'rt'),
  ALEXAGENT_STAGING_DIR: join(base, 'staging'),
  ALEXAGENT_SECRETS: 'none',
  ALEXAGENT_SANDBOX: 'real',
  ALEXAGENT_WEB_DIST: join(import.meta.dir, '..', '..', 'web', 'dist'),
};
const config = loadConfig(env);
let guestFolder = '';
const quiet = () => undefined;
const agent = await createAlexAgent(config, quiet, {
  auth: true,
  secrets: {
    openRouter: new Secret('sk-or-v1-FAKE-demo-key-not-real-0000000000'),
    tinyFish: undefined,
    sources: { openRouter: 'demo', tinyFish: 'none' },
  },
  fetch: pretendOpenRouter(() => guestFolder),
});
if (!agent.auth) throw new Error('Sign-in was not initialized');
serveWebApp(agent.app, config.webDist ?? '');
await agent.boot();
const server = listen(agent.app, config.port);

async function stop() {
  try {
    await server.stop();
    await agent.close();
  } catch (error) {
    console.error(`Stopping: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
    process.exit(0);
  }
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());

console.log('Setting up the demo conversation…');
await agent.setup.prepare(quiet);
for (const step of ['welcome', 'can-and-cant', 'sandbox', 'provider', 'limits', 'names', 'ready'])
  await agent.setup.completeStep(step as Parameters<typeof agent.setup.completeStep>[0]);
await agent.setup.completeStep('web-search', true);
const conv = agent.service.create({ title: 'October receipts summary' });
guestFolder = (await agent.workspace.grant(conv.id, folder)).folder.guestPath;
await agent.service.send(conv.id, { requestId: crypto.randomUUID(), content: QUESTION });
const started = Date.now();
for (;;) {
  await Bun.sleep(200);
  const s = agent.pool.runState(conv.id);
  if (s && !s.running && !s.queued) break;
  if (Date.now() - started > 120_000) throw new Error('The demo conversation did not finish');
}
console.log(`\nOpen the demo: ${agent.auth.link(`http://127.0.0.1:${String(port)}`, false)}`);
console.log('Ctrl-C stops it and removes the temporary folder.\n');
