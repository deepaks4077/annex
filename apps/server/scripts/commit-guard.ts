#!/usr/bin/env bun
/**
 * Commit hooks (run by lefthook): stop secrets and personal details before they are committed.
 *
 *   bun apps/server/scripts/commit-guard.ts staged          # pre-commit: staged files, identity
 *   bun apps/server/scripts/commit-guard.ts message <file>  # commit-msg: the commit message
 *
 * - Secrets (anything shaped like a real key) are refused in every file and message, for everyone:
 *   our own key patterns, plus gitleaks when it's installed (required in the maintainer's repo).
 * - Where `git config alexagent.commitGuard true` is set (the maintainer's private repository),
 *   also: personal details in shared files (not docs/ or mock-ups, which never leave) and in
 *   messages, and commits whose author or committer isn't a GitHub noreply address. The private
 *   words come from this Mac at run time, as in the release scan, plus
 *   `<git folder>/info/release-private-terms`.
 *
 * Findings are reported as paths and counts only, never the matched words.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { gitleaksInstalled, gitleaksStaged, gitleaksText, type Leak } from './gitleaks.ts';
import { privateTerms, publicStrings } from './release-branch.ts';
import { isGitHubNoreplyEmail, isPrivatePath, scanPersonal, scanSecrets } from './release-check.ts';

const git = (args: string[]): string => {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${r.stderr.trim()}`);
  return r.stdout;
};
const config = (key: string): string =>
  spawnSync('git', ['config', '--get', key], { encoding: 'utf8' }).stdout.trim();

const guardOn = () => /^(true|yes|on|1)$/i.test(config('alexagent.commitGuard'));

/** Emails that are public on purpose: the configured noreply identities. */
function sharedStrings(): string[] {
  const emails = [config('user.email'), config('alexagent.releaseAuthorEmail')].filter((e) =>
    isGitHubNoreplyEmail(e),
  );
  return publicStrings(...emails);
}

const emailOf = (ident: string) => /<([^<>]*)>/.exec(ident)?.[1] ?? '';

/** gitleaks findings, or why it couldn't run; it's required only where the guard is on. */
function withGitleaks(scan: () => Leak[], describe: (l: Leak) => string): string[] {
  if (!gitleaksInstalled())
    return guardOn() ? ["gitleaks isn't installed: brew install gitleaks"] : [];
  return scan().map(describe);
}

/** Problems in the staged files and the commit identity. */
export function checkStaged(): string[] {
  const problems: string[] = [];
  const on = guardOn();
  if (on) {
    const author = emailOf(git(['var', 'GIT_AUTHOR_IDENT']));
    const committer = emailOf(git(['var', 'GIT_COMMITTER_IDENT']));
    if (!isGitHubNoreplyEmail(author) || !isGitHubNoreplyEmail(committer))
      problems.push(
        'author and committer must use your GitHub noreply email: git config user.email <noreply address> (GitHub > Settings > Emails)',
      );
  }
  const terms = on ? privateTerms() : [];
  const shared = on ? sharedStrings() : [];
  const staged = git(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMRT'])
    .split('\0')
    .filter(Boolean);
  if (staged.length)
    problems.push(
      ...withGitleaks(
        gitleaksStaged,
        (l) => `possible secret (${l.rule}): ${l.path}:${String(l.line)}`,
      ),
    );
  for (const path of staged) {
    const r = spawnSync('git', ['cat-file', 'blob', `:${path}`], { maxBuffer: 1 << 30 });
    if (r.status !== 0) continue; // a submodule or an entry that isn't a file
    const bytes = r.stdout;
    if (!bytes.subarray(0, 8000).includes(0))
      for (const s of scanSecrets(path, bytes.toString('utf8')))
        problems.push(`possible ${s.kind}: ${s.path}:${String(s.line)}`);
    if (on && !isPrivatePath(path)) {
      const p = scanPersonal(path, bytes.toString('latin1'), terms, shared);
      if (p) problems.push(`personal details: ${p.path} (${String(p.count)} matches)`);
    }
  }
  return problems;
}

/** The message git will keep: without comment lines or anything below the scissors line. */
export function messageText(raw: string, commentChar = '#'): string {
  const lines: string[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith(`${commentChar} `) && line.includes('>8')) break;
    if (!line.startsWith(commentChar)) lines.push(line);
  }
  return lines.join('\n');
}

/** Problems in a commit message file. */
export function checkMessage(file: string): string[] {
  const commentChar = config('core.commentChar') || '#';
  const text = messageText(readFileSync(file, 'utf8'), commentChar === 'auto' ? '#' : commentChar);
  const problems = scanSecrets('message', text).map(
    (s) => `possible ${s.kind} in the commit message (line ${String(s.line)})`,
  );
  problems.push(
    ...withGitleaks(
      () => gitleaksText(text),
      (l) => `possible secret (${l.rule}) in the commit message (line ${String(l.line)})`,
    ),
  );
  if (guardOn()) {
    const p = scanPersonal('message', text, privateTerms(), sharedStrings());
    if (p) problems.push(`personal details in the commit message (${String(p.count)} matches)`);
  }
  return problems;
}

if (import.meta.main) {
  const [mode, file] = process.argv.slice(2);
  try {
    const problems =
      mode === 'staged' ? checkStaged() : mode === 'message' && file ? checkMessage(file) : null;
    if (!problems) {
      console.error('Usage: commit-guard.ts staged | message <file>');
      process.exitCode = 2;
    } else if (problems.length) {
      console.error('COMMIT STOPPED: nothing was committed. Fix these first:');
      for (const p of problems) console.error(`  - ${p}`);
      console.error(
        'Keep private notes in docs/; add more private words to <git folder>/info/release-private-terms.',
      );
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`commit guard: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
