/** Crash-test entry point: real ApprovalService with a network-on conversation state (D20). */
import { createAlexAgent } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { listen } from '../src/runtime/serve.ts';
import { networkOn } from './approval-fixtures.ts';

const config = loadConfig();
const agent = await createAlexAgent(config, () => undefined, {
  auth: true,
  sandboxPolicyOf: networkOn,
});
await agent.boot();
const server = listen(agent.app, config.port);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await server.stop();
  await agent.close();
  process.exit(0);
}
process.on('SIGTERM', () => void stop());
