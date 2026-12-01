/** The parent kills this offline fixture after it captures the in-flight provider request. */
import { renameSync, writeFileSync } from 'node:fs';
import { createAlexAgent } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { Secret } from '../src/runtime/secrets.ts';

const [dataDir, runtimeDir, id, requestId, content, marker] = process.argv.slice(2);
if (!dataDir || !runtimeDir || !id || !requestId || !content || !marker)
  throw new Error('Missing crash fixture arguments');

const port = 45393;
const host = '127.0.0.1:' + String(port);
const origin = 'http://' + host;
const net = async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== 'https://openrouter.ai/api/v1/chat/completions' || typeof init?.body !== 'string')
    throw new Error('Unexpected crash fixture model request');
  const temporary = marker + '.partial';
  writeFileSync(temporary, init.body);
  renameSync(temporary, marker);
  return new Promise<Response>(() => undefined);
};
const app = await createAlexAgent(
  {
    ...loadConfig({ NODE_ENV: 'test', ALEXAGENT_SECRETS: 'env' }),
    port,
    dataDir,
    runtimeDir,
    stagingDir: dataDir + '-staging',
    sandbox: 'fake',
    retryBaseDelayMs: 10,
  },
  () => undefined,
  {
    now: () => new Date(2026, 10, 30),
    fetch: Object.assign(net, { preconnect: () => undefined }),
    secrets: {
      openRouter: new Secret('sk-or-v1-FAKEKEY-0000111122223333444455556666'),
      tinyFish: undefined,
      sources: { openRouter: 'test', tinyFish: 'test' },
    },
  },
);
await app.boot();
const res = await app.app.request(origin + '/api/conversations/' + id + '/messages', {
  method: 'POST',
  headers: { host, origin, 'content-type': 'application/json' },
  body: JSON.stringify({ requestId, content }),
});
if (res.status !== 202) throw new Error('Could not submit crash fixture message');
await Bun.sleep(15_000);
throw new Error('Crash fixture was not stopped');
