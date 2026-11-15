/**
 * Done 11 helper: a stand-in app process that runs the real manager and gets `kill -9`'d.
 *
 *   bun crash-worker.ts <mode> <dataDir> <runtimeDir> <agentId> <scratchDir>
 *
 * Prints one line per milestone; the parent test kills it at the milestone it wants:
 * - `command`: starts a tool call (`tc-crash`) that writes one line to the scratch
 *   folder, then sleeps; prints `in-command`.
 * - `pause`: starts a background counter, then a user pause; prints `pausing` when
 *   the manager has written `pausing` and is about to call the runtime.
 * - `resume`: pauses, then resumes; prints `resuming` the same way.
 */
import { DEFAULT_SANDBOX_CONFIG, asAgentId } from '../../src/tools/sandbox/contract.ts';
import {
  createRealSandboxManager,
  lockedForbiddenMounts,
} from '../../src/tools/sandbox/manager.ts';
import { devBaseImage, devSmolvmCli, ROOT_COUNTER, rootSh } from './real-vm.ts';

const [mode, dataDir, runtimeDir, id, scratch] = process.argv.slice(2) as [
  'command' | 'pause' | 'resume',
  string,
  string,
  string,
  string,
];
const agent = asAgentId(id);
const say = (line: string) => {
  process.stdout.write(`${line}\n`);
};

const m = await createRealSandboxManager(
  { config: DEFAULT_SANDBOX_CONFIG, dataDir, runtimeDir, forbiddenMounts: lockedForbiddenMounts() },
  { cliPath: devSmolvmCli(), baseImage: devBaseImage() },
);
await m.reconcileOnBoot();
const needs = {
  network: { allow: [] },
  mounts: [{ hostPath: scratch, guestPath: '/work/scratch', readOnly: false }],
};
const h = await m.ensureRunning(agent, needs);
say('started');

const drain = async (it: AsyncIterable<unknown>) => {
  for await (const _ of it) {
    // keep reading
  }
};

if (mode === 'command') {
  void drain(
    h.exec({
      argv: ['sh', '-c', 'echo ran >> /work/scratch/runs.txt; sleep 300'],
      timeoutMs: 600_000,
      toolCallId: 'tc-crash',
    }),
  );
  // Wait until the command has really started inside the guest.
  for (;;) {
    const f = Bun.file(`${scratch}/runs.txt`);
    if (await f.exists()) break;
    await Bun.sleep(20);
  }
  say('in-command');
} else {
  // Live state, started as root: the agent's own programs end with their step (sandbox-guards G6).
  await rootSh(m, agent, ROOT_COUNTER);
  m.onStatusChange((s) => {
    if (s.agentId === agent && (s.state === 'pausing' || s.state === 'resuming')) say(s.state);
  });
  if (mode === 'pause') {
    await m.pause(agent, 'user');
  } else {
    await m.pause(agent, 'user');
    say('paused');
    await m.ensureRunning(agent, needs);
  }
  say('done');
}
setInterval(() => undefined, 1000); // wait to be killed
