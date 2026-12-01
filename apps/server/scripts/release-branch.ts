#!/usr/bin/env bun
/**
 * `bun run release:branch`: adds the next commits to the local `release` branch, the only branch
 * pushed to the shared repository's `main`. The release branch has its own history, made from `mvp`
 * (or `--from <ref>`) without private files and with design-doc references removed from code
 * comments, and every commit is checked for secrets and personal details.
 *
 * - The first release is one commit with everything ("Annex <version>").
 * - After that, each release adds one commit per step on mvp's main line (first parents) since the
 *   last release: a merged branch becomes one commit with its merge summary, and a commit made on
 *   mvp itself stays one commit. Steps that change only private files are skipped. Each commit
 *   keeps the step's dates; the message loses co-author lines and design-doc references.
 * - The last mvp commit released is kept in a local ref, `refs/alexagent/release-sources/<branch>`,
 *   which is never pushed. If it's missing, the script finds the mvp commit whose public copy
 *   matches the release branch, or takes `--since <commit>`.
 * - The new head gets a lightweight `v<version>` tag from the root package.json.
 *
 * It works on git objects only: the working folder, the index and every other branch stay as they
 * are. It never pushes and never adds a remote. If a check fails, nothing is changed.
 *
 *   bun run release:branch                 # from mvp
 *   bun run release:branch -- --from HEAD  # from another commit
 *   bun run release:branch -- --dry-run    # checks and lists the commits, changes nothing
 *   bun run release:branch -- --check      # also runs `bun run check` on the result
 *   bun run release:branch -- --since <c>  # the mvp commit the release branch already holds
 *   bun run release:branch -- --no-tag     # a change outside the app (say the README): no new version or tag
 *
 * Extra private words to look for (for example a family name or a client), one per line, can be
 * kept in `<git folder>/info/release-private-terms`, outside the repository's files. Rewordings
 * for commit messages go in `<git folder>/info/release-messages` (see parseMessageOverrides).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { SANDBOX_IMAGE_PUBLISHED } from '../src/tools/sandbox/image.ts';
import { gitleaksDir, gitleaksInstalled } from './gitleaks.ts';
import {
  checkReleaseIdentity,
  isPrivatePath,
  parseMessageOverrides,
  personalTerms,
  PUBLIC_CONTACT_LINE,
  PUBLIC_REPOSITORY_URL,
  publicMessage,
  scanPersonal,
  scanSecrets,
  stripDocRefs,
} from './release-check.ts';

export const RELEASE_BRANCH = 'refs/heads/release';

let releaseRef = RELEASE_BRANCH;

type GitOpts = { input?: string | Buffer; env?: Record<string, string>; cwd?: string };

function git(args: string[], opts: GitOpts = {}): string {
  const r = spawnSync('git', args, {
    input: opts.input,
    env: { ...process.env, ...opts.env },
    cwd: opts.cwd,
    maxBuffer: 1 << 30,
  });
  if (r.status !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}
const gitBytes = (args: string[]): Buffer => {
  const r = spawnSync('git', args, { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${r.stderr.toString().trim()}`);
  return r.stdout;
};
const refValue = (ref: string): string => {
  const result = spawnSync('git', ['rev-parse', '--verify', '-q', ref], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : '';
};

type Entry = { mode: string; type: string; sha: string; path: string };

function listTree(ref: string): Entry[] {
  return git(['ls-tree', '-r', '-z', '--full-tree', ref])
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const [meta = '', path = ''] = line.split('\t');
      const [mode = '', type = '', sha = ''] = meta.split(' ');
      return { mode, type, sha, path };
    });
}

const isText = (b: Buffer) => !b.subarray(0, 8000).includes(0);

/** Private words for this Mac: git's name and email, the Mac user, home folder and computer names. */
export function privateTerms(): string[] {
  const read = (args: string[]) => {
    try {
      return git(args).trim();
    } catch {
      return '';
    }
  };
  const extraFile = join(read(['rev-parse', '--git-common-dir']), 'info', 'release-private-terms');
  const extra = existsSync(extraFile)
    ? readFileSync(extraFile, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
    : [];
  const host = hostname().replace(/\.local$/, '');
  const computer = spawnSync('/usr/sbin/scutil', ['--get', 'ComputerName']).stdout.toString();
  return personalTerms([
    read(['config', 'user.name']),
    read(['config', 'user.email']),
    userInfo().username,
    homedir(),
    host,
    computer,
    ...extra,
  ]);
}

/** Exact public strings that may appear even though they hold a private-looking word. */
export function publicStrings(...emails: string[]): string[] {
  return [
    SANDBOX_IMAGE_PUBLISHED,
    ...emails.filter(Boolean),
    `${PUBLIC_REPOSITORY_URL}.git`,
    PUBLIC_REPOSITORY_URL,
    PUBLIC_CONTACT_LINE,
  ];
}

/** One file of a public copy, worked out once per (path, blob) and reused by every step. */
type PublicFile = {
  sha: string;
  size: number;
  bytes: Buffer | null; // new contents, when doc references were removed
  docRefLines: number;
  leftDocRefLines: number;
  problems: string[];
};

type PublicCopy = {
  entries: Entry[];
  problems: string[];
  newBlobs: Buffer[];
  left: number;
  bytes: number;
};

class Copier {
  private cache = new Map<string, PublicFile>();
  private rewritten = new Map<string, Buffer>(); // public blobs not yet in git, by their id
  private docNames: string[];
  private terms: string[];
  private shared: string[];
  constructor(docNames: string[], terms: string[], shared: string[]) {
    this.docNames = docNames;
    this.terms = terms;
    this.shared = shared;
  }

  /** The contents of a file in a public copy. */
  contents(sha: string): Buffer {
    return this.rewritten.get(sha) ?? gitBytes(['cat-file', 'blob', sha]);
  }

  /**
   * gitleaks over every distinct version of every file in the copies, each version once. Without
   * gitleaks: a problem where the commit guard is on (the maintainer's repo), otherwise a note.
   */
  gitleaks(copies: PublicCopy[]): string[] {
    if (!gitleaksInstalled()) {
      const on = /^(true|yes|on|1)$/i.test(
        spawnSync('git', ['config', '--get', 'alexagent.commitGuard'], {
          encoding: 'utf8',
        }).stdout.trim(),
      );
      if (on) return ["gitleaks isn't installed: brew install gitleaks"];
      console.log(
        "gitleaks isn't installed; secrets were checked with the built-in patterns only.",
      );
      return [];
    }
    const dir = mkdtempSync(join(tmpdir(), 'aa-leaks-'));
    try {
      const versions = new Map<string, number>(); // path + blob -> folder number
      const counts = new Map<string, number>(); // path -> versions so far
      for (const c of copies)
        for (const e of c.entries) {
          const key = `${e.sha}\t${e.path}`;
          if (versions.has(key)) continue;
          const n = counts.get(e.path) ?? 0;
          counts.set(e.path, n + 1);
          versions.set(key, n);
          const file = join(dir, String(n), e.path);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, this.contents(e.sha));
        }
      return gitleaksDir(dir).map(
        (l) => `possible secret (${l.rule}): ${l.path.replace(/^\d+\//, '')}:${String(l.line)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The public copy of one commit's files, with every problem found in them. */
  copy(commit: string): PublicCopy {
    const out: PublicCopy = { entries: [], problems: [], newBlobs: [], left: 0, bytes: 0 };
    for (const e of listTree(commit)) {
      if (isPrivatePath(e.path)) {
        out.left++;
        continue;
      }
      if (e.type !== 'blob') throw new Error(`${e.path}: ${e.type} entries aren't supported`);
      const f = this.file(e);
      if (f.bytes) out.newBlobs.push(f.bytes);
      out.problems.push(...f.problems);
      out.bytes += f.size;
      out.entries.push({ ...e, sha: f.sha });
    }
    return out;
  }

  file(e: Entry): PublicFile {
    const key = `${e.mode} ${e.sha}\t${e.path}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    let bytes = gitBytes(['cat-file', 'blob', e.sha]);
    const f: PublicFile = {
      sha: e.sha,
      size: bytes.byteLength,
      bytes: null,
      docRefLines: 0,
      leftDocRefLines: 0,
      problems: [],
    };
    if (e.path.startsWith('docs/') || e.path.startsWith('mockups/'))
      f.problems.push(`private file: ${e.path}`);
    if (isText(bytes) && e.mode !== '120000') {
      const doc = stripDocRefs(e.path, bytes.toString('utf8'), this.docNames);
      if (doc.changedLines) {
        bytes = Buffer.from(doc.text, 'utf8');
        f.bytes = bytes;
        f.size = bytes.byteLength;
        f.sha = git(['hash-object', '--stdin'], { input: bytes }).trim();
        this.rewritten.set(f.sha, bytes);
        f.docRefLines = doc.changedLines;
      }
      f.leftDocRefLines = doc.leftLines;
      for (const s of scanSecrets(e.path, doc.text))
        f.problems.push(`possible ${s.kind}: ${s.path}:${String(s.line)}`);
    }
    // Binary files too (a PDF's author field, for example), read byte for byte.
    const personal = scanPersonal(e.path, bytes.toString('latin1'), this.terms, this.shared);
    if (personal)
      f.problems.push(`personal details: ${personal.path} (${String(personal.count)} matches)`);
    this.cache.set(key, f);
    return f;
  }

  /** Design-doc references: removed from comments, and left outside comments, in a copy. */
  docRefs(commit: string): { removed: number; files: number; left: string[] } {
    const result = { removed: 0, files: 0, left: [] as string[] };
    for (const e of listTree(commit)) {
      if (isPrivatePath(e.path) || e.type !== 'blob') continue;
      const f = this.file(e);
      if (f.docRefLines) {
        result.removed += f.docRefLines;
        result.files++;
      }
      if (f.leftDocRefLines) result.left.push(`${e.path}: ${String(f.leftDocRefLines)} lines`);
    }
    return result;
  }
}

const sameFiles = (a: Entry[], b: Entry[]) =>
  a.length === b.length &&
  a.every((e, i) => {
    const o = b[i];
    return !!o && e.path === o.path && e.mode === o.mode && e.sha === o.sha;
  });

/** Names of the design docs in any of the commits, for finding references to them. */
function docNamesIn(commits: string[]): string[] {
  const names = new Set<string>();
  for (const c of commits)
    for (const p of git(['ls-tree', '-r', '-z', '--name-only', '--full-tree', c, 'docs']).split(
      '\0',
    ))
      if (p.endsWith('.md')) names.add(p.split('/').pop() ?? '');
  names.delete('');
  return [...names];
}

function messageOverrides(): { prefix: string; message: string }[] {
  const file = join(git(['rev-parse', '--git-common-dir']).trim(), 'info', 'release-messages');
  return existsSync(file) ? parseMessageOverrides(readFileSync(file, 'utf8')) : [];
}

type Step = {
  commit: string; // the mvp commit
  short: string;
  message: string;
  authorDate: string;
  commitDate: string;
  copy: PublicCopy;
};

function main() {
  // Validate before writing any objects, temporary files or branch refs. Never use the Mac's defaults.
  const setting = (envName: string, configName: string): string => {
    const value = process.env[envName];
    if (value !== undefined) return value.trim();
    const result = spawnSync('git', ['config', '--get', configName], { encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : '';
  };
  const name = setting('ALEXAGENT_RELEASE_AUTHOR_NAME', 'alexagent.releaseAuthorName');
  const email = setting('ALEXAGENT_RELEASE_AUTHOR_EMAIL', 'alexagent.releaseAuthorEmail');
  if (!name || !email || /[\r\n<>]/.test(name))
    throw new Error(
      'Set ALEXAGENT_RELEASE_AUTHOR_NAME and ALEXAGENT_RELEASE_AUTHOR_EMAIL (or git config alexagent.releaseAuthorName and alexagent.releaseAuthorEmail). Use your GitHub name and noreply email from GitHub > Settings > Emails.',
    );
  checkReleaseIdentity(email, email);
  const identity = {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  };
  const args = process.argv.slice(2);
  const option = (flag: string, fallback: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? (args[i + 1] ?? fallback) : '';
  };
  const from = option('--from', 'mvp') || 'mvp';
  const since = option('--since', '');
  const dryRun = args.includes('--dry-run');
  const runCheck = args.includes('--check');
  // `--no-tag`: release without tagging; the existing version tag stays where it was.
  const noTag = args.includes('--no-tag');
  // `--branch <name>`: another local branch (a trial run); the default is `release`.
  const branchName = option('--branch', 'release') || 'release';
  releaseRef = `refs/heads/${branchName}`;
  const sourceRef = `refs/alexagent/release-sources/${branchName}`;

  // Updating a branch that is checked out somewhere would leave that folder out of step.
  const checkedOut = git(['worktree', 'list', '--porcelain'])
    .split('\n')
    .some((l) => l === `branch ${releaseRef}`);
  if (checkedOut && !dryRun)
    throw new Error(
      'The release branch is checked out in a worktree; switch that folder away first.',
    );

  const source = git(['rev-parse', '--verify', `${from}^{commit}`]).trim();
  const version = (JSON.parse(git(['show', `${source}:package.json`])) as { version: string })
    .version;
  const tag = `v${version}`;
  git(['check-ref-format', `refs/tags/${tag}`]);
  const parent = refValue(releaseRef);
  const recorded = refValue(sourceRef);
  const existingTag = refValue(`refs/tags/${tag}`);
  const terms = privateTerms();
  const shared = publicStrings(email);

  // Which mvp commits to turn into release commits.
  let base = '';
  let found = '';
  let commits: string[];
  if (!parent) {
    commits = [source];
  } else {
    const parentFiles = listTree(parent);
    if (since) base = git(['rev-parse', '--verify', `${since}^{commit}`]).trim();
    else if (recorded) base = recorded;
    else {
      // Find the newest mvp commit whose public copy is exactly what the release branch holds.
      const candidates = git(['rev-list', '--first-parent', '-n', '400', source])
        .split('\n')
        .filter(Boolean);
      const copiers = new Map<string, Copier>(); // one per set of doc names
      for (const c of candidates) {
        const names = docNamesIn([c]);
        const key = names.sort().join('\n');
        const copier = copiers.get(key) ?? new Copier(names, terms, shared);
        copiers.set(key, copier);
        if (sameFiles(copier.copy(c).entries, parentFiles)) {
          base = c;
          found = c;
          break;
        }
      }
      if (!base)
        throw new Error(
          `Can't tell which ${from} commit ${branchName} was made from. Run again with --since <commit>. Nothing was changed.`,
        );
    }
    if (spawnSync('git', ['merge-base', '--is-ancestor', base, source]).status !== 0)
      throw new Error(`${base.slice(0, 7)} is not part of ${from}'s history. Nothing was changed.`);
    commits = git(['rev-list', '--first-parent', '--reverse', `${base}..${source}`])
      .split('\n')
      .filter(Boolean);
  }

  // Work out every public copy and message before writing anything.
  const docNames = docNamesIn(commits.length ? commits : [source]);
  const copier = new Copier(docNames, terms, shared);
  const overrides = messageOverrides();
  const problems: string[] = [];
  const seen = new Set<string>();
  const steps: Step[] = [];
  let previous = parent ? listTree(parent) : [];
  let lastCopy: PublicCopy | null = null;
  for (const commit of commits) {
    const short = commit.slice(0, 7);
    const copy = copier.copy(commit);
    lastCopy = copy;
    for (const p of copy.problems) {
      if (seen.has(p)) continue;
      seen.add(p);
      problems.push(commits.length > 1 ? `${p} (in ${short})` : p);
    }
    if (sameFiles(copy.entries, previous)) continue; // only private files changed
    previous = copy.entries;
    const [authorDate = '', commitDate = ''] = git(['show', '-s', '--format=%aI%n%cI', commit])
      .trim()
      .split('\n');
    let message: string;
    if (!parent) {
      message = `Annex ${version}\n\nRelease made ${new Date().toISOString().slice(0, 10)}.`;
    } else {
      const override = overrides.find((o) => commit.startsWith(o.prefix));
      message =
        override?.message ?? publicMessage(git(['show', '-s', '--format=%B', commit]), docNames);
    }
    for (const s of scanSecrets('message', message))
      problems.push(`possible ${s.kind} in the message of ${short}`);
    const personal = scanPersonal('message', message, terms, shared);
    if (personal)
      problems.push(
        `personal details in the message of ${short} (${String(personal.count)} matches); reword it in <git folder>/info/release-messages`,
      );
    steps.push({ commit, short, message, authorDate, commitDate, copy });
  }

  if (!noTag && existingTag && (steps.length > 0 || existingTag !== parent))
    problems.push(
      `${tag} already exists on a different commit. Raise the version in package.json first.`,
    );

  // What will be released.
  if (found)
    console.log(`${branchName} matches ${from} at ${found.slice(0, 7)}; releasing after it.`);
  const last = lastCopy ?? copier.copy(source);
  console.log(
    `Release copy of ${from} (${source.slice(0, 7)}): ${String(last.entries.length)} files, ${(last.bytes / 1e6).toFixed(2)} MB (left out: ${String(last.left)} private files)`,
  );
  const refs = copier.docRefs(source);
  console.log(
    `Design-doc references removed from comments: ${String(refs.removed)} lines in ${String(refs.files)} files`,
  );
  if (refs.left.length) {
    console.log('Design-doc references left outside comments (reword them in mvp):');
    for (const l of refs.left) console.log(`  ${l}`);
  }
  if (steps.length) {
    console.log(`\nNew commits on ${branchName} (${String(steps.length)}):`);
    for (const s of steps)
      console.log(
        `  ${s.commitDate.slice(0, 10)}  ${s.message.split('\n')[0] ?? ''}   [from ${s.short}]`,
      );
  }
  const skipped = commits.length - steps.length;
  if (parent && skipped)
    console.log(`Skipped ${String(skipped)} step(s) that change only private files.`);
  problems.push(...copier.gitleaks(steps.length ? steps.map((s) => s.copy) : [last]));

  if (problems.length) {
    console.error('\nNOT RELEASED. Fix these in mvp first (nothing was changed):');
    for (const p of problems) console.error(`  - ${p}`);
    process.exitCode = 1;
    return;
  }
  console.log('\nChecks passed: no private files, no secrets, no personal details.');
  if (dryRun) {
    console.log('Dry run: no branch or tag created. Nothing was pushed.');
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), 'aa-release-'));
  try {
    let head = parent;
    for (const [i, s] of steps.entries()) {
      for (const bytes of s.copy.newBlobs) git(['hash-object', '-w', '--stdin'], { input: bytes });
      const env = { GIT_INDEX_FILE: join(tmp, `index-${String(i)}`) };
      const lines = s.copy.entries.map((e) => `${e.mode} ${e.sha}\t${e.path}`);
      git(['update-index', '--add', '--index-info'], { input: `${lines.join('\n')}\n`, env });
      const tree = git(['write-tree'], { env }).trim();
      const dates = parent
        ? { GIT_AUTHOR_DATE: s.authorDate, GIT_COMMITTER_DATE: s.commitDate }
        : {};
      head = git(['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', s.message], {
        env: { ...identity, ...dates },
      }).trim();
    }
    // Publish the refs together; a concurrent change to any of them aborts the transaction.
    const zero = '0'.repeat(40);
    const updates = ['start'];
    if (head !== parent) updates.push(`update ${releaseRef} ${head} ${parent || zero}`);
    if (steps.length && !noTag) updates.push(`create refs/tags/${tag} ${head}`);
    if (source !== recorded) updates.push(`update ${sourceRef} ${source} ${recorded || zero}`);
    git(['update-ref', '--stdin'], { input: `${[...updates, 'prepare', 'commit'].join('\n')}\n` });
    if (steps.length) {
      console.log(
        `${branchName} is now ${head.slice(0, 7)} (${parent ? `${String(steps.length)} more commit${steps.length > 1 ? 's' : ''}` : 'first commit'}). Nothing was pushed.`,
      );
      console.log(noTag ? 'No tag created (--no-tag).' : `Created lightweight tag ${tag}.`);
    } else {
      console.log('The release branch already has exactly this code; no new commit.');
    }
    if (runCheck) {
      const wt = join(tmp, 'check');
      git(['worktree', 'add', '--detach', wt, releaseRef]);
      try {
        for (const cmd of [
          ['bun', 'install', '--ignore-scripts', '--frozen-lockfile'],
          ['bun', 'run', 'check'],
        ]) {
          const r = spawnSync(cmd[0] ?? 'bun', cmd.slice(1), { cwd: wt, stdio: 'inherit' });
          if (r.status !== 0) throw new Error(`${cmd.join(' ')} failed on the release copy`);
        }
        console.log('bun run check passed on the release copy.');
      } finally {
        git(['worktree', 'remove', '--force', wt]);
      }
    }
    console.log(
      `To share it: git push preview ${branchName}:main${!noTag && refValue(`refs/tags/${tag}`) ? ` ${tag}` : ''}`,
    );
    console.log('Nothing was pushed.');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(
      `release:branch stopped: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
