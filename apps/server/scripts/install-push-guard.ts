#!/usr/bin/env bun
/**
 * `bun run release:install-guard`: installs the release guard as this repository's git pre-push
 * hook (shared by every worktree). A hook that is already there (for example lefthook's) is kept
 * as `pre-push.before-guard` and still runs after the guard passes.
 *
 * `lefthook install` rewrites the pre-push hook, so `bun install` (the root `prepare` script) runs
 * this again with `--if-installed`: it puts the guard back only where it was installed before, and
 * does nothing in other clones or outside a git repository.
 *
 *   bun run release:install-guard              # install
 *   bun run release:install-guard -- --remove  # put the earlier hook back
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

export const MARKER = '# AlexAgent release guard wrapper';

/** The hook git runs: the guard first, then the earlier hook, both given the same input. */
export function wrapperScript(): string {
  return `#!/bin/sh
${MARKER}
input=$(cat)
dir=$(dirname "$0")
printf '%s\\n' "$input" | sh "$dir/pre-push-release-guard" "$@" || exit 1
if [ -x "$dir/pre-push.before-guard" ]; then
  printf '%s\\n' "$input" | "$dir/pre-push.before-guard" "$@" || exit 1
fi
exit 0
`;
}

export function install(hooksDir: string, guardSource: string): string {
  const hook = join(hooksDir, 'pre-push');
  const before = join(hooksDir, 'pre-push.before-guard');
  if (existsSync(hook) && !readFileSync(hook, 'utf8').includes(MARKER)) renameSync(hook, before);
  copyFileSync(guardSource, join(hooksDir, 'pre-push-release-guard'));
  writeFileSync(hook, wrapperScript());
  chmodSync(hook, 0o755);
  return hook;
}

export function uninstall(hooksDir: string): void {
  const hook = join(hooksDir, 'pre-push');
  const before = join(hooksDir, 'pre-push.before-guard');
  if (existsSync(hook) && readFileSync(hook, 'utf8').includes(MARKER)) rmSync(hook);
  if (existsSync(before)) renameSync(before, hook);
  rmSync(join(hooksDir, 'pre-push-release-guard'), { force: true });
}

if (import.meta.main) {
  const ifInstalled = process.argv.includes('--if-installed');
  const r = spawnSync('git', ['rev-parse', '--git-path', 'hooks'], { encoding: 'utf8' });
  if (r.status !== 0 && !ifInstalled) throw new Error('Run this inside the repository.');
  const hooksDir = resolve(r.stdout.trim());
  if (ifInstalled) {
    // After `lefthook install`: refresh the guard only where it was installed before.
    if (r.status === 0 && existsSync(join(hooksDir, 'pre-push-release-guard'))) {
      install(hooksDir, join(import.meta.dir, 'pre-push-guard.sh'));
      console.log('Release guard kept installed.');
    }
  } else if (process.argv.includes('--remove')) {
    uninstall(hooksDir);
    console.log(`Release guard removed from ${hooksDir}.`);
  } else {
    const hook = install(hooksDir, join(import.meta.dir, 'pre-push-guard.sh'));
    console.log(
      `Release guard installed: ${hook}. Only release:main and v-tags on release can be pushed now.`,
    );
  }
}
