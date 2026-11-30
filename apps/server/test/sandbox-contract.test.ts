import { DEFAULT_SANDBOX_CONFIG, asAgentId } from '../src/tools/sandbox/contract.ts';
import { sandboxManagerContract } from './contracts/sandbox-manager.contract.ts';
import { createFakeSandboxManager, testSandboxDirs } from './fakes/fake-sandbox-manager.ts';

sandboxManagerContract(
  'fake',
  (config) => {
    const dirs = testSandboxDirs();
    const manager = createFakeSandboxManager({
      ...dirs,
      config: { ...DEFAULT_SANDBOX_CONFIG, ...config },
      commands: {
        mixed: () =>
          Promise.resolve([
            { type: 'stdout', data: 'out\n' },
            { type: 'stderr', data: 'err\n' },
          ]),
        waiting: async function* (_args, { signal }) {
          yield { type: 'stdout', data: 'first chunk\n' };
          if (!signal.aborted)
            await new Promise((done) => signal.addEventListener('abort', done, { once: true }));
        },
      },
    });
    return Promise.resolve({
      manager,
      dataDir: dirs.dataDir,
      simulateColdStart: (agentId) => manager.simulateColdStart(asAgentId(agentId)),
      cleanup: () => manager.close({ drainMs: 0 }),
    });
  },
  { timeoutMs: 30_000, outputCommands: { mixed: ['mixed'], waiting: ['waiting'] } },
);
