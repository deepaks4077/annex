/**
 * The fake SandboxManager now lives in src/tools/sandbox/fake.ts (the app uses it when
 * the real runtime isn't there, and the app must not import from test/). Re-exported
 * here so tests keep their imports.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export * from '../../src/tools/sandbox/fake.ts';

export const testSandboxDirs = () => ({
  dataDir: join(tmpdir(), `alexagent-data-${crypto.randomUUID()}`),
  runtimeDir: join(tmpdir(), `alexagent-rt-${crypto.randomUUID()}`),
});
