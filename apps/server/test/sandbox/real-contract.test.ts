/**
 * The shared contract suite against the real SandboxManager on smolvm.
 * Opt-in: ALEXAGENT_REAL_VM=1 and the dev smolvm (fetch-smolvm.ts). Skips otherwise.
 *
 * All tests in this file share one throwaway runtime folder, so the base image is
 * pulled once; each test gets its own data folder and its VMs are removed after it.
 */
import { afterAll, test } from 'bun:test';
import { open } from 'node:fs/promises';
import { DEFAULT_SANDBOX_CONFIG } from '../../src/tools/sandbox/contract.ts';
import {
  createRealSandboxManager,
  lockedForbiddenMounts,
} from '../../src/tools/sandbox/manager.ts';
import { sandboxManagerContract } from '../contracts/sandbox-manager.contract.ts';
import { devBaseImage, devSmolvmCli, realVmDirs, realVmEnabled, removeAllVms } from './real-vm.ts';

if (!realVmEnabled()) {
  test.skip('real SandboxManager contract (set ALEXAGENT_REAL_VM=1)', () => undefined);
} else {
  const shared = realVmDirs();
  afterAll(async () => {
    await (await shared).remove();
  }, 120_000);

  sandboxManagerContract(
    'real (smolvm)',
    async (config) => {
      const dirs = await shared;
      const dataDir = await dirs.newDataDir();
      const manager = await createRealSandboxManager(
        {
          config: { ...DEFAULT_SANDBOX_CONFIG, ...config },
          dataDir,
          runtimeDir: dirs.runtimeDir,
          forbiddenMounts: lockedForbiddenMounts(),
        },
        { cliPath: devSmolvmCli(), baseImage: devBaseImage() },
      );
      return {
        manager,
        dataDir,
        // SR7: damage the saved live state, the way a bad disk or an upgrade would.
        simulateColdStart: async (agentId) => {
          const name = manager.runtimeNameOf(agentId);
          if (!name) throw new Error(`no sandbox for ${agentId}`);
          const files = await manager.runtime.snapshotFiles(name);
          if (files.length === 0) throw new Error(`${name} has no saved live state`);
          for (const f of files) {
            const fh = await open(f, 'r+');
            await fh.write(new Uint8Array(1 << 20), 0, 1 << 20, 0);
            await fh.close();
          }
        },
        cleanup: async () => {
          await manager.close({ drainMs: 0 });
          await removeAllVms(manager.runtime);
          await dirs.removeDataDir(dataDir);
        },
      };
    },
    {
      timeoutMs: 90_000,
      outputCommands: {
        mixed: ['sh', '-c', "printf 'out\\n'; printf 'err\\n' >&2"],
        waiting: ['sh', '-c', "printf 'first chunk\\n'; sleep 30"],
      },
    },
  );
}
