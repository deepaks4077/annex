/** Inject a process crash at propose; the parent inspects only HTTP, SSE, wire and files. */
import { spyOn } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { createAlexAgent } from '../src/app.ts';
import { allowEverything, type PermissionDecision } from '../src/approvals/gate.ts';
import { loadConfig } from '../src/config.ts';
import { Secret } from '../src/runtime/secrets.ts';
import * as memoryTool from '../src/harness/memory-tool.ts';
import {
  guardedPauseCall,
  modelReply,
  pauseOtherCall,
  pauseOtherTool,
} from './memory-wire-fixture.ts';

const [dataDir, runtimeDir, id, boundary, marker, text, toolCallId] = process.argv.slice(2);
if (
  !dataDir ||
  !runtimeDir ||
  !id ||
  !marker ||
  !text ||
  !toolCallId ||
  (boundary !== 'before' &&
    boundary !== 'after' &&
    boundary !== 'after-invalid' &&
    boundary !== 'after-card-mixed' &&
    boundary !== 'after-card-settled' &&
    boundary !== 'guarded-host' &&
    boundary !== 'guarded-sandbox')
)
  throw new Error('Missing crash fixture arguments');

const url = 'http://127.0.0.1:45394';
const crash = (at: string): never => {
  writeFileSync(marker, at);
  process.kill(process.pid, 'SIGKILL');
  throw new Error('The crash process survived SIGKILL');
};
const guarded = boundary === 'guarded-host' || boundary === 'guarded-sandbox';
if (guarded) {
  const guard = memoryTool.createMemoryWriteGuard();
  const afterCard = guard.afterCard.bind(guard);
  // The bridge first calls this check for round two from Pi's beforeTool hook.
  guard.afterCard = (first, turn) => {
    if (turn === 2) crash('Reached beforeTool in the guarded round');
    return afterCard(first, turn);
  };
  spyOn(memoryTool, 'createMemoryWriteGuard').mockReturnValue(guard);
}
let requests = 0;
const fetch = Object.assign(
  (input: string | URL | Request) => {
    if (
      (input instanceof Request ? input.url : String(input)) !==
      'https://openrouter.ai/api/v1/chat/completions'
    )
      throw new Error('Unexpected offline fixture request');
    if (++requests === 2 && boundary === 'after-card-settled')
      crash('Reached the next model request');
    if (requests === 2 && guarded)
      return Promise.resolve(
        modelReply('', {
          tool: guardedPauseCall(boundary === 'guarded-host' ? 'host' : 'sandbox'),
        }),
      );
    if (requests !== 1) throw new Error('The tool finished without reaching the crash boundary');
    return Promise.resolve(
      modelReply('', {
        tools: [
          {
            id: toolCallId,
            name: 'memory_write',
            args: {
              changes:
                boundary === 'after-invalid'
                  ? [{ kind: 'change', text }]
                  : [{ kind: 'add', text, topics: ['family'] }],
            },
          },
          ...(boundary === 'after-card-mixed' || boundary === 'after-card-settled' || guarded
            ? [pauseOtherCall]
            : []),
        ],
      }),
    );
  },
  { preconnect: () => undefined },
);

const app = await createAlexAgent(
  {
    ...loadConfig({ NODE_ENV: 'test', ALEXAGENT_SECRETS: 'env' }),
    port: 45394,
    dataDir,
    runtimeDir,
    stagingDir: dataDir + '-staging',
    sandbox: 'fake',
  },
  () => undefined,
  {
    fetch,
    hostTools: [pauseOtherTool],
    gate: {
      check: (call): Promise<PermissionDecision> =>
        call.tool === pauseOtherCall.name ? allowEverything.check(call) : app.approvals.check(call),
    },
    now: () => new Date(2026, 10, 30),
    secrets: {
      openRouter: new Secret('sk-or-v1-FAKEKEY-0000111122223333444455556666'),
      tinyFish: undefined,
    },
  },
);
const propose = app.memory.propose.bind(app.memory);
app.memory.propose = (...args) => {
  if (boundary === 'after-card-settled' || guarded) return propose(...args);
  if (boundary !== 'before') propose(...args);
  return crash('Reached ' + boundary + ' propose');
};
await app.boot();
const result = await app.app.request(url + '/api/conversations/' + id + '/messages', {
  method: 'POST',
  headers: { host: '127.0.0.1:45394', origin: url, 'content-type': 'application/json' },
  body: JSON.stringify({
    requestId: crypto.randomUUID(),
    content: 'Save an offline crash fixture.',
  }),
});
if (result.status !== 202) throw new Error('Could not submit crash fixture message');
await Bun.sleep(6_000);
throw new Error('Crash fixture did not reach propose');
