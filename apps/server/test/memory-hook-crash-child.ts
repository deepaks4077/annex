// Offline fixture interrupted by memory-hook-wire.test.ts while Pi's model request is active.
import { renameSync, writeFileSync } from 'node:fs';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import type { MemoryPort } from '../src/harness/memory-port.ts';
import { openConversationHarness } from '../src/harness/open.ts';

const [storagePath, marker] = process.argv.slice(2);
if (!storagePath || !marker) throw new Error('Missing recovery fixture paths');

const note = '<annex-memory-changes>Recovery note</annex-memory-changes>';
const seen: string[] = [];
const memory: MemoryPort = {
  requestBlocks: (_id, { requestId }) => ({
    ...(requestId === undefined ? {} : { changes: note }),
    frozen: { ...(requestId === undefined ? {} : { requestId }), items: [] },
    seen: {},
  }),
  recordSeen: (_id, requestId) => {
    seen.push(requestId);
  },
  markWebPage: () => undefined,
};
const models = createModels();
const faux = fauxProvider({ provider: 'memory-test', models: [{ id: 'normal' }] });
faux.setResponses([
  async ({ messages }) => {
    const user = messages.findLast(({ role }) => role === 'user');
    const pending = marker + '.partial';
    writeFileSync(pending, JSON.stringify({ user, seen }));
    renameSync(pending, marker);
    await Bun.sleep(25_000);
    return fauxAssistantMessage('The parent did not interrupt the fixture.');
  },
]);
models.setProvider(faux.provider);
const harness = await openConversationHarness({
  conversationId: 'memory-fixture',
  storagePath,
  models,
  model: 'memory-test/normal',
  memory,
  retryBaseDelayMs: 5,
});
harness.resume();
await harness.submit({ requestId: 'crash-approval', content: 'Approved crash-approval' });
