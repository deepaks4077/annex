/** Two full apps, no model calls, explicit throwaway runtime folders only. */
import { expect, test } from 'bun:test';
import { createAlexAgent } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { listen } from '../../src/runtime/serve.ts';
import { asAgentId } from '../../src/tools/sandbox/contract.ts';
import type { RealSandboxManager } from '../../src/tools/sandbox/manager.ts';
import { realVmDirs, realVmEnabled } from './real-vm.ts';

test.skipIf(!realVmEnabled())(
  'two apps on 4403/4404 preserve each other with separate and shared runtimes',
  async () => {
    const dirsA = await realVmDirs();
    const dirsB = await realVmDirs();
    type Copy = {
      app: Awaited<ReturnType<typeof createAlexAgent>>;
      server: ReturnType<typeof listen>;
    };
    const copies: Copy[] = [];
    const start = async (dataDir: string, runtimeDir: string, port: number) => {
      const app = await createAlexAgent(
        loadConfig({
          ALEXAGENT_DATA_DIR: dataDir,
          ALEXAGENT_RUNTIME_DIR: runtimeDir,
          ALEXAGENT_STAGING_DIR: await dirsA.newDataDir(),
          ALEXAGENT_PORT: String(port),
          ALEXAGENT_SANDBOX: 'real',
          ALEXAGENT_SECRETS: 'none',
        }),
      );
      await app.boot();
      const copy = { app, server: listen(app.app, port) };
      copies.push(copy);
      return copy;
    };
    const stop = async (copy: Copy) => {
      await copy.server.stop();
      for (const box of copy.app.sandboxes.list()) await copy.app.sandboxes.destroy(box.agentId);
      await copy.app.close({ drainMs: 0 });
      copies.splice(copies.indexOf(copy), 1);
    };
    try {
      const dataA = await dirsA.newDataDir();
      const dataB = await dirsB.newDataDir();
      const a = await start(dataA, dirsA.runtimeDir, 4403);
      const agentA = asAgentId('isolation-a');
      const handle = await a.app.sandboxes.ensureRunning(agentA, {
        network: { allow: [] },
        mounts: [],
      });
      await handle.writeFile('/tmp/isolation-canary', new TextEncoder().encode('A is alive'));
      const managerA = a.app.sandboxes as RealSandboxManager;
      const nameA = managerA.runtimeNameOf(agentA);
      const survives = async () => {
        expect((await managerA.runtime.list()).find((v) => v.name === nameA)?.state).toBe(
          'running',
        );
        expect(new TextDecoder().decode(await handle.readFile('/tmp/isolation-canary'))).toBe(
          'A is alive',
        );
      };
      const b = await start(dataB, dirsB.runtimeDir, 4404);
      await b.app.sandboxes.ensureRunning(asAgentId('isolation-b'), {
        network: { allow: [] },
        mounts: [],
      });
      await survives();
      console.log(
        '[isolation] A survived B with a separate runtime; both fresh runtime packs booted',
      );
      await stop(b);
      const shared = await start(dataB, dirsA.runtimeDir, 4404);
      await survives();
      await shared.app.sandboxes.ensureRunning(asAgentId('isolation-b-shared'), {
        network: { allow: [] },
        mounts: [],
      });
      await survives();
      await stop(shared);
      await survives();
      console.log('[isolation] A survived B boot, sandbox creation and shutdown in A’s runtime');
    } finally {
      for (const copy of [...copies].reverse()) await stop(copy);
      await dirsA.remove();
      await dirsB.remove();
    }
  },
  180_000,
);
