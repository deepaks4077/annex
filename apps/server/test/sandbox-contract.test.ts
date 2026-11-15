import { DEFAULT_SANDBOX_CONFIG, asAgentId } from '../src/tools/sandbox/contract.ts';
import { sandboxManagerContract } from './contracts/sandbox-manager.contract.ts';
import { createFakeSandboxManager, testSandboxDirs } from './fakes/fake-sandbox-manager.ts';

sandboxManagerContract('fake', (config) => {
  const dirs = testSandboxDirs();
  const manager = createFakeSandboxManager({
    ...dirs,
    config: { ...DEFAULT_SANDBOX_CONFIG, ...config },
  });
  return Promise.resolve({
    manager,
    dataDir: dirs.dataDir,
    simulateColdStart: (agentId) => manager.simulateColdStart(asAgentId(agentId)),
    cleanup: () => manager.close({ drainMs: 0 }),
  });
});
