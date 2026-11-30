#!/usr/bin/env bun
/**
 * `bun run preview` (Annex Preview): builds the web page, starts Annex and opens the browser
 * already signed in. Ctrl-C quits. If it's already running, it just opens the browser
 * (`bun run open` does the same). `--print` prints the sign-in link instead of opening the browser.
 *
 * Keys: the Mac's Keychain, only the items Annex saved itself (`ALEXAGENT_SECRETS=app`). No
 * environment variable or other Keychain item is read.
 */
import { join } from 'node:path';
import { loadConfig, type Config } from '../src/config.ts';
import { openAlexAgent } from '../src/cli/open.ts';
import { findLocalRuntime } from '../src/tools/sandbox/local-runtime.ts';

const root = join(import.meta.dir, '..', '..', '..');

/** The environment the Preview's server runs with. */
export function previewEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  out.ALEXAGENT_SECRETS = 'app';
  out.ALEXAGENT_SANDBOX = env.ALEXAGENT_SANDBOX ?? 'real';
  // The Preview never uses the pretend sandbox: Alex's computer is real, or setup isn't done.
  out.ALEXAGENT_WEB_DIST = join(root, 'apps', 'web', 'dist');
  // The keys are never read from the environment here; don't pass them to the server either.
  delete out.OPENROUTER_API_KEY;
  delete out.TINYFISH_API_KEY;
  return out;
}

/** The server prints this line once it is listening (main.ts). */
export const READY_LINE = /"msg":"AlexAgent listening"/;
/** The sign-in link the server prints: the Preview opens the browser instead. */
export const LINK_LINE = /^\s*Open Annex: http/;

if (import.meta.main) {
  const env = previewEnv(process.env);
  let config: Config;
  try {
    config = loadConfig(env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not open Annex.');
    process.exit(1);
  }
  // `--print`: print the sign-in link instead of opening the default browser (testing).
  const printOnly = process.argv.includes('--print');
  if (printOnly) env.ALEXAGENT_OPEN_PRINT = '1';
  if (env.ALEXAGENT_SANDBOX === 'real') {
    const rt = await findLocalRuntime(env);
    if (!rt.ok) {
      console.error("Alex's computer isn't set up on this Mac yet (or part of it was removed).");
      console.error('Run this first, then start again:  bun run setup');
      process.exit(1);
    }
  }
  console.log('Building the web page…');
  const build = Bun.spawnSync([process.execPath, 'run', '--filter', '@alexagent/web', 'build'], {
    cwd: root,
    env,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  if (build.exitCode !== 0) {
    console.error(
      'Building the web page failed (see above). Try: bun install, then bun run preview',
    );
    process.exit(1);
  }
  console.log('Starting Annex…');
  // Ctrl-C reaches the server too; wait for it to stop cleanly instead of quitting first.
  process.on('SIGINT', () => undefined);
  process.on('SIGTERM', () => server.kill('SIGTERM'));
  const server = Bun.spawn([process.execPath, join(root, 'apps', 'server', 'src', 'cli.ts')], {
    cwd: join(root, 'apps', 'server'),
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'inherit',
  });
  let opened = false;
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of server.stdout) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      if (!printOnly && LINK_LINE.test(line)) continue;
      console.log(line);
      if (!opened && READY_LINE.test(line)) {
        opened = true;
        try {
          await openAlexAgent(config, printOnly, { quiet: true });
          console.log(
            printOnly
              ? '\nOpen the link above in a browser. To quit, press Ctrl-C here.\n'
              : '\nAnnex is open in your browser. To quit, press Ctrl-C here.\n',
          );
        } catch (error) {
          console.error(
            `Couldn't open the browser (${error instanceof Error ? error.message : String(error)}). Run: bun run open`,
          );
        }
      }
    }
  }
  process.exit(await server.exited);
}
