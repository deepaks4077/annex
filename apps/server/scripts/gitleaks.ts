/**
 * Secret scanning with gitleaks (https://github.com/gitleaks/gitleaks, MIT), on top of the key
 * patterns in release-check.ts. Used by the commit hooks and the release script when it is
 * installed (`brew install gitleaks`); required in the maintainer's repository (see
 * commit-guard.ts). The rules are gitleaks' own plus `.gitleaks.toml` at the repository root.
 *
 * Findings are paths, lines and rule names only: gitleaks runs with --redact.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export type Leak = { path: string; line: number; rule: string };

export function gitleaksInstalled(): boolean {
  return spawnSync('gitleaks', ['version'], { encoding: 'utf8' }).status === 0;
}

/** The repository's own rules file, if any. */
function configArgs(): string[] {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  const file = top.status === 0 ? join(top.stdout.trim(), '.gitleaks.toml') : '';
  return file && existsSync(file) ? ['--config', file] : [];
}

function run(args: string[], input?: string, cwd?: string): Leak[] {
  const r = spawnSync(
    'gitleaks',
    [
      ...args,
      ...configArgs(),
      '--no-banner',
      '--redact',
      '--log-level',
      'error',
      '--exit-code',
      '0',
      '--report-format',
      'json',
      '--report-path',
      '-',
    ],
    { input, cwd, encoding: 'utf8', maxBuffer: 1 << 28 },
  );
  if (r.status !== 0) throw new Error(`gitleaks failed: ${r.stderr.trim()}`);
  const found = JSON.parse(r.stdout.trim() || '[]') as {
    File: string;
    StartLine: number;
    RuleID: string;
  }[];
  return found.map((f) => ({ path: f.File, line: f.StartLine, rule: f.RuleID }));
}

/** The staged changes of the repository in the current folder (pre-commit). */
export const gitleaksStaged = (): Leak[] => run(['git', '--pre-commit', '--staged', '.']);

/** Every file under a folder; paths come back relative to it. */
export function gitleaksDir(dir: string): Leak[] {
  return run(['dir', '.'], undefined, dir).map((l) => ({
    ...l,
    path: l.path.replace(/^\.\//, ''),
  }));
}

/** One piece of text, such as a commit message. */
export const gitleaksText = (text: string): Leak[] => run(['stdin'], text);
