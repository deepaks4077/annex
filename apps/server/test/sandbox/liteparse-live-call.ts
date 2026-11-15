/**
 * LiteParse test: ONE live call to the model with one made-up
 * page picture, through OpenRouter with the Locked routing. Run by hand only;
 * about a cent. The key comes from the macOS Keychain and is never printed, logged or stored.
 *
 *   bun apps/server/test/sandbox/liteparse-live-call.ts <page image (png or jpeg)>
 *
 * Sends nothing but that picture and "What text is on this page?". Prints the answer, the host
 * OpenRouter says served it, the token counts and the cost.
 */
import { readFileSync } from 'node:fs';

const MODEL = 'deepseek/deepseek-v4.1-flash-1017';
const file = process.argv[2];
if (!file) {
  console.error('usage: liteparse-live-call.ts <page image>');
  process.exit(2);
}
const bytes = readFileSync(file);
const mime = bytes[0] === 0x89 ? 'image/png' : 'image/jpeg';

const key = await Bun.secrets.get({ service: 'AlexAI-OpenRouter', name: 'OpenRouter' });
if (!key) {
  console.error(
    'No OpenRouter key in the Keychain (service AlexAI-OpenRouter, account OpenRouter).',
  );
  process.exit(1);
}

const body = {
  model: MODEL,
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'What text is on this page?' },
        {
          type: 'image_url',
          image_url: { url: `data:${mime};base64,${bytes.toString('base64')}` },
        },
      ],
    },
  ],
  max_tokens: 1500,
  usage: { include: true },
  provider: { zdr: true, data_collection: 'deny', require_parameters: true, sort: 'price' },
};
const t0 = performance.now();
const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
  method: 'POST',
  headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const ms = Math.round(performance.now() - t0);
const json = (await res.json()) as {
  id?: string;
  provider?: string;
  model?: string;
  error?: unknown;
  choices?: { message?: { content?: string }; finish_reason?: string }[];
  usage?: Record<string, unknown>;
};
console.log(
  `HTTP ${String(res.status)} in ${String(ms)} ms; image ${mime} ${String(bytes.length)} B`,
);
if (!res.ok || json.error) {
  console.log('error:', JSON.stringify(json.error ?? json));
  process.exit(1);
}
console.log(
  `host (provider): ${json.provider ?? '?'}; model: ${json.model ?? '?'}; id: ${json.id ?? '?'}`,
);
console.log(
  `finish: ${json.choices?.[0]?.finish_reason ?? '?'}; usage: ${JSON.stringify(json.usage)}`,
);
console.log('--- answer ---');
console.log(json.choices?.[0]?.message?.content ?? '(none)');

// OpenRouter's own record of the call (no model cost): the billed cost and the host's name.
if (json.id) {
  for (let i = 0; i < 5; i++) {
    await Bun.sleep(1500);
    const g = await fetch(
      `https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(json.id)}`,
      {
        headers: { authorization: `Bearer ${key}` },
      },
    );
    if (!g.ok) continue;
    const d = ((await g.json()) as { data?: Record<string, unknown> }).data ?? {};
    const pick = [
      'provider_name',
      'total_cost',
      'native_tokens_prompt',
      'native_tokens_completion',
      'latency',
      'is_byok',
    ];
    console.log(
      'generation record:',
      JSON.stringify(Object.fromEntries(pick.map((k) => [k, d[k]]))),
    );
    break;
  }
}
