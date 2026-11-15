import { createAlexAgent, jsonLog } from './app.ts';
import { loadConfig } from './config.ts';
import { acquireProcessLock } from './lock.ts';
import { listen, serveWebApp } from './runtime/serve.ts';
import { wipeFolders } from './setup/remove-all.ts';
import { listenControl, privateDirectory } from './runtime/control.ts';

const config = loadConfig();
privateDirectory(config.dataDir);
const releaseLock = acquireProcessLock(config.dataDir);
if (config.agentNameRejected)
  jsonLog("ALEXAGENT_AGENT_NAME refused: use 1-40 letters, digits, spaces, . ' or -", {
    using: config.agentName,
  });
const dev = config.devOrigin !== undefined;
// Keys stay in this process (R8, invariant 8); the log says only where each came from.
let removedAll = false;
const agent = await createAlexAgent(config, jsonLog, {
  realKeychain: true,
  auth: true,
  // stop cleanly, then empty the folders; the next open is first-run setup.
  onRemovedAll: () => {
    removedAll = true;
    void shutdown('remove-all');
  },
});
const sources = agent.keys.sources();
jsonLog('keys', { openRouter: sources.openrouter, tinyFish: sources.tinyfish });
const auth = agent.auth;
if (!auth) throw new Error('Sign-in was not initialized');
if (config.webDist) serveWebApp(agent.app, config.webDist);

// Recovery runs before we accept requests (D3 startup order).
await agent.boot();
const server = listen(agent.app, config.port);
const base = dev ? (config.devOrigin ?? '') : `http://127.0.0.1:${String(config.port)}`;
const control = await listenControl(config, () => auth.link(base, dev, auth.mint()));
const settings = agent.settings();
jsonLog('AlexAgent listening', {
  url: `http://127.0.0.1:${String(config.port)}`,
  dataDir: config.dataDir,
  model: settings.defaultModel,
  webSearch: settings.webSearch,
});
// Printed once, on its own line, so it's easy to copy. Anyone with it can use the app until it's used.
console.log(`\nOpen Annex: ${auth.link(base, dev)}\n`);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  jsonLog('shutting down', { signal });
  // HP7; running commands get 10 s to finish first (decision 5).
  const force = setTimeout(() => process.exit(1), 15_000);
  await control.stop();
  await server.stop();
  await agent.close();
  if (removedAll) {
    const refused = wipeFolders([config.dataDir, config.runtimeDir, config.stagingDir]);
    if (refused.length) jsonLog('remove-all: refused to empty', { folders: refused });
  }
  releaseLock();
  clearTimeout(force);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
