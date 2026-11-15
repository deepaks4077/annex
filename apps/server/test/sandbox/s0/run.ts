/**
 * The one command that reproduces 's measurements:
 *
 *   bun apps/server/test/sandbox/s0/run.ts [smolvm|microsandbox|all] [--keep]
 *
 * 1. fetch.ts: download the pinned runtimes into $TMPDIR/alexagent-s0/ and verify sha256.
 * 2. probe.ts: run every probe; the Markdown table goes to stdout.
 * 3. cleanup.ts --all: remove every VM, the runtime folder and the scratch folder.
 *    `--keep` keeps the downloaded binaries (cleanup.ts without --all).
 */
import { join } from 'node:path';

const here = import.meta.dir;
const args = process.argv.slice(2);
const runtime = args.find((a) => !a.startsWith('--')) ?? 'all';
const keep = args.includes('--keep');

async function step(script: string, extra: string[]) {
  const proc = Bun.spawn([process.execPath, join(here, script), ...extra], {
    stdout: 'inherit',
    stderr: 'inherit',
  });
  return proc.exited;
}

let code = await step('fetch.ts', []);
if (code === 0) code = await step('probe.ts', [runtime]);
const cleaned = await step('cleanup.ts', keep ? [] : ['--all']);
process.exit(code || cleaned);
