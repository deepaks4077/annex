/** Stop the process after the decision commits, before its message reaches Pi. */
import { writeFileSync } from 'node:fs';
import { createAlexAgent } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { Secret } from '../src/runtime/secrets.ts';

const [dataDir, runtimeDir, conversationId, cardId, revision, marker] = process.argv.slice(2);
if (!dataDir || !runtimeDir || !conversationId || !cardId || !revision || !marker)
  throw new Error('Missing decision crash fixture arguments');

const host = '127.0.0.1:45395';
const origin = 'http://' + host;
const app = await createAlexAgent(
  {
    ...loadConfig({ NODE_ENV: 'test', ALEXAGENT_SECRETS: 'env' }),
    port: 45395,
    dataDir,
    runtimeDir,
    stagingDir: dataDir + '-staging',
    sandbox: 'fake',
  },
  () => undefined,
  {
    fetch: Object.assign(() => Promise.reject(new Error('Unexpected network request')), {
      preconnect: () => undefined,
    }),
    secrets: {
      openRouter: new Secret('sk-or-v1-FAKEKEY-0000111122223333444455556666'),
      tinyFish: undefined,
    },
  },
);
await app.boot();
app.service.send = () => {
  writeFileSync(marker, 'Reached the decision follow-up');
  process.kill(process.pid, 'SIGKILL');
  throw new Error('The crash process survived SIGKILL');
};
await app.app.request(
  origin + '/api/conversations/' + conversationId + '/memory-cards/' + cardId + '/decide',
  {
    method: 'POST',
    headers: { host, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ accept: false, revision: Number(revision) }),
  },
);
throw new Error('Crash fixture did not reach the follow-up');
