/**
 * Build step 5 (sandboxing Done 6): the `sandbox` event, `snapshot.sandbox`,
 * the Pause route, and the sandbox choice. Runs on the fake; no VM needed.
 */
import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { ConversationEvent, SandboxView } from '@alexagent/protocol';
import { LOCKED_FORBIDDEN_MOUNTS, pickSandbox } from '../src/sandbox-choice.ts';
import { previewCacheFolder, sharedDevFolder } from '../src/tools/sandbox/local-runtime.ts';
import { startAgent, tempDir, type TestAgent } from './helpers.ts';
import { stepItem } from './tool-helpers.ts';

let agent: TestAgent | undefined;
afterEach(async () => {
  await agent?.dispose();
  agent = undefined;
});

const sandboxOf = (e: ConversationEvent): SandboxView | undefined =>
  e.type === 'sandbox' ? e.sandbox : undefined;

test('the sandbox status reaches the conversation, and Pause pauses it', async () => {
  agent = await startAgent();
  const conv = await agent.create();
  const events = agent.events(conv.id);
  const first = await events.until((e) => e.type === 'snapshot');
  expect(first.type === 'snapshot' && first.sandbox).toBeNull(); // no step yet

  // `ls` is look-only: it runs without asking, so the sandbox starts.
  await agent.send(conv.id, 'run ls');
  await events.until((e) => sandboxOf(e)?.state === 'running');
  await events.until((e) => stepItem(e)?.command === 'ls');

  const res = await agent.request('POST', `/api/conversations/${conv.id}/sandbox/pause`);
  expect(res.status).toBe(202);
  const paused = await events.until((e) => sandboxOf(e)?.state === 'paused');
  expect(sandboxOf(paused)).toEqual({ state: 'paused', pendingRestart: false });
  events.close();

  // A new connection gets it in the snapshot.
  const again = agent.events(conv.id);
  const snap = await again.until((e) => e.type === 'snapshot');
  expect(snap.type === 'snapshot' && snap.sandbox?.state).toBe('paused');
  again.close();

  // Idempotent, and a 404 for an unknown conversation.
  expect((await agent.request('POST', `/api/conversations/${conv.id}/sandbox/pause`)).status).toBe(
    202,
  );
  expect((await agent.request('POST', '/api/conversations/nope/sandbox/pause')).status).toBe(404);
});

test('Pause before the first step does nothing', async () => {
  agent = await startAgent();
  const conv = await agent.create();
  expect((await agent.request('POST', `/api/conversations/${conv.id}/sandbox/pause`)).status).toBe(
    202,
  );
  expect(agent.sandboxes.list()).toEqual([]);
});

test('sandbox choice: auto falls back to the fake and says why; real refuses; fake is fake', async () => {
  const missing = { ALEXAGENT_SMOLVM_DIR: join(tempDir(), 'no-smolvm') };
  const auto = await pickSandbox('auto', missing);
  expect(auto.kind).toBe('fake');
  expect(auto.reason).toContain('smolvm 1.34.1 is missing');
  expect(auto.reason).toContain('bun run setup');
  // eslint-disable-next-line @typescript-eslint/await-thenable
  await expect(pickSandbox('real', missing)).rejects.toThrow('ALEXAGENT_SANDBOX=real');
  expect((await pickSandbox('fake', missing)).kind).toBe('fake');
});

test('no sandbox may attach the shared dev folder or the Locked folders', () => {
  expect(LOCKED_FORBIDDEN_MOUNTS).toContain(sharedDevFolder());
  expect(LOCKED_FORBIDDEN_MOUNTS).toContain(previewCacheFolder());
  expect(LOCKED_FORBIDDEN_MOUNTS.some((p) => p.endsWith('.ssh'))).toBe(true);
  expect(new Set(LOCKED_FORBIDDEN_MOUNTS).size).toBe(LOCKED_FORBIDDEN_MOUNTS.length);
});
