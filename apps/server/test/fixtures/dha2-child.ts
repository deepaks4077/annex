/**
 * Child process for the D-HA2 crash test: starts a run whose permission hook never answers, writes a
 * marker file once the hook is waiting, and stays there until the parent kills it with `kill -9`.
 */
import { writeFileSync } from 'node:fs';
import { ctx, openProbe } from './dha2-pi.ts';

const [storagePath, marker] = process.argv.slice(2);
if (!storagePath || !marker) throw new Error('usage: dha2-child <storage> <marker>');

const { harness, root } = await openProbe({
  storagePath,
  beforeTool: (call) => {
    writeFileSync(marker, call.id);
    return new Promise<never>(() => undefined); // waits for an answer that never comes
  },
  onExecute: () => {
    writeFileSync(`${marker}.executed`, 'yes');
  },
});
harness.resume();
await root.submit({ type: 'input', content: 'run the probe', requestId: 'r1' }, ctx);
await new Promise<never>(() => undefined);
