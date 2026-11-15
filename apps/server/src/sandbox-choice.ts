/**
 * Picks the SandboxManager implementation ("one setting picks the fake or the real one").
 *
 * `ALEXAGENT_SANDBOX`:
 * - `real`: the real manager on smolvm, with smolvm and the sandbox image from the folder
 *   `bun run setup` fills (tools/sandbox/local-runtime.ts `runtimeFilesFolder`). It
 *   fails to start if they're missing or don't verify.
 * - `fake`: the in-memory fake (tools/sandbox/fake.ts). Runs nothing real; it pretends to run a few
 *   commands.
 * - unset (`auto`): `real` when smolvm and the image are found and verify, otherwise `fake`, with one
 *   startup log line saying why and how to fetch them.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CreateSandboxManager } from './tools/sandbox/contract.ts';
import { createFakeSandboxManager, type FakeCommand } from './tools/sandbox/fake.ts';
import {
  findLocalRuntime,
  previewCacheFolder,
  runtimeFilesFolder,
  sharedDevFolder,
} from './tools/sandbox/local-runtime.ts';
import { createRealSandboxManager, lockedForbiddenMounts } from './tools/sandbox/manager.ts';

export const SANDBOX_IMPLEMENTATIONS = ['real', 'fake', 'auto'] as const;
export type SandboxImplementation = (typeof SANDBOX_IMPLEMENTATIONS)[number];

/**
 * Locked: folders no sandbox may ever attach. The real manager also always adds `DATA_DIR` and the
 * runtime folder; the folders holding smolvm and the image are added here.
 */
export const LOCKED_FORBIDDEN_MOUNTS = [
  ...new Set([
    ...lockedForbiddenMounts(),
    join(homedir(), 'Library', 'Application Support', 'Firefox'),
    sharedDevFolder(),
    previewCacheFolder(),
    runtimeFilesFolder(),
  ]),
];

/** A pretend Linux root, so `run ls /` shows something in the fake. */
const FAKE_ROOT = ['bin', 'dev', 'etc', 'home', 'proc', 'root', 'tmp', 'usr', 'var', 'work'];

/** Extra pretend commands for the fake in the app (the fake itself has echo, sleep, cat, ls, true, false). */
export const FAKE_DEV_COMMANDS: Record<string, FakeCommand> = {
  ls: async (args, ctx) => {
    const path = args.find((a) => !a.startsWith('-')) ?? ctx.cwd;
    const names = path === '/' ? FAKE_ROOT : await ctx.list(path);
    return names.length ? [{ type: 'stdout', data: `${names.join('\n')}\n` }] : [];
  },
  /** `seq N`: prints 1 to N, one per line. Handy to see the 32 KB output cap. */
  seq: (args) => {
    const n = Math.min(Number(args[0] ?? 0) || 0, 1_000_000);
    const lines: string[] = [];
    for (let i = 1; i <= n; i++) lines.push(String(i));
    return Promise.resolve(n > 0 ? [{ type: 'stdout', data: `${lines.join('\n')}\n` }] : []);
  },
};

const fake: CreateSandboxManager = (deps) =>
  Promise.resolve(createFakeSandboxManager({ ...deps, commands: FAKE_DEV_COMMANDS }));

export type SandboxPick = {
  kind: 'real' | 'fake';
  create: CreateSandboxManager;
  /** Why the fake was picked, with the command that fixes it (auto only). */
  reason?: string;
};

/** Resolves the setting. `env` is where the shared folder overrides are read (tests). */
export async function pickSandbox(
  choice: SandboxImplementation,
  env: Record<string, string | undefined> = process.env,
  log?: (msg: string, extra?: Record<string, unknown>) => void,
): Promise<SandboxPick> {
  if (choice === 'fake') return { kind: 'fake', create: fake };
  const local = await findLocalRuntime(env);
  if (!local.ok) {
    if (choice === 'real')
      throw new Error(
        `ALEXAGENT_SANDBOX=real, but the sandbox runtime isn't ready: ${local.reason}`,
      );
    return { kind: 'fake', create: fake, reason: local.reason };
  }
  return {
    kind: 'real',
    create: (deps) =>
      createRealSandboxManager(deps, {
        cliPath: local.cliPath,
        baseImage: local.image,
        ...(log ? { log } : {}),
      }),
  };
}
