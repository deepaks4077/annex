#!/usr/bin/env bun
/**
 * `bun run release:branch`: makes the next commit of the local `release` branch, the only branch
 * pushed to the shared repository's `main`. It copies `mvp` (or `--from <ref>`) without private files,
 * removes design-doc references from code comments, checks that no secret or personal detail is
 * left, and adds one commit with its own history (the previous release is its only parent).
 *
 * It works on git objects only: the working folder, the index and every other branch stay as they
 * are. It never pushes and never adds a remote. If a check fails, the branch isn't changed.
 *
 *   bun run release:branch                 # from mvp
 *   bun run release:branch -- --from HEAD  # from another commit
 *   bun run release:branch -- --dry-run    # checks and lists, no commit
 *   bun run release:branch -- --check      # also runs `bun run check` on the result
 *
 * Extra private words to look for (for example a family name or a client), one per line, can be
 * kept in `<git folder>/info/release-private-terms`, outside the repository's files.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { SANDBOX_IMAGE_PUBLISHED } from '../src/tools/sandbox/image.ts';
import {
  checkReleaseIdentity,
  isPrivatePath,
  personalTerms,
  PUBLIC_REPOSITORY_URL,
  scanPersonal,
  scanSecrets,
  stripDocRefs,
  type PersonalFinding,
  type SecretFinding,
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

export type ReleaseReport = {
  files: { path: string; bytes: number }[];
  secrets: SecretFinding[];
  personal: PersonalFinding[];
  docRefs: { changedLines: number; changedFiles: number; left: { path: string; lines: number }[] };
  leftPrivate: string[];
};

function privateTerms(): string[] {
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
  const fromIdx = args.indexOf('--from');
  const from = fromIdx >= 0 ? (args[fromIdx + 1] ?? 'mvp') : 'mvp';
  const dryRun = args.includes('--dry-run');
  const runCheck = args.includes('--check');
  // `--branch <name>`: another local branch (a trial run); the default is `release`.
  const branchIdx = args.indexOf('--branch');
  if (branchIdx >= 0) releaseRef = `refs/heads/${args[branchIdx + 1] ?? 'release'}`;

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
  const refValue = (ref: string): string => {
    const result = spawnSync('git', ['rev-parse', '--verify', '-q', ref], { encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : '';
  };
  const parent = refValue(releaseRef);
  const existingTag = refValue(`refs/tags/${tag}`);
  const entries = listTree(source);
  const docNames = [
    ...new Set(
      entries
        .filter((e) => e.path.startsWith('docs/') && e.path.endsWith('.md'))
        .map((e) => e.path.split('/').pop() ?? ''),
    ),
  ];
  const terms = privateTerms();
  const publicStrings = [
    SANDBOX_IMAGE_PUBLISHED,
    email,
    `${PUBLIC_REPOSITORY_URL}.git`,
    PUBLIC_REPOSITORY_URL,
  ];
  const report: ReleaseReport = {
    files: [],
    secrets: [],
    personal: [],
    docRefs: { changedLines: 0, changedFiles: 0, left: [] },
    leftPrivate: [],
  };
  const indexLines: string[] = [];
  const changedBlobs: Buffer[] = [];
  const releaseEntries: Entry[] = [];
  for (const e of entries) {
    if (isPrivatePath(e.path)) continue;
    if (e.type !== 'blob') throw new Error(`${e.path}: ${e.type} entries aren't supported`);
    let bytes = gitBytes(['cat-file', 'blob', e.sha]);
    let sha = e.sha;
    if (isText(bytes) && e.mode !== '120000') {
      const doc = stripDocRefs(e.path, bytes.toString('utf8'), docNames);
      if (doc.changedLines) {
        bytes = Buffer.from(doc.text, 'utf8');
        sha = git(['hash-object', '--stdin'], { input: bytes }).trim();
        changedBlobs.push(bytes);
        report.docRefs.changedLines += doc.changedLines;
        report.docRefs.changedFiles++;
      }
      if (doc.leftLines) report.docRefs.left.push({ path: e.path, lines: doc.leftLines });
      report.secrets.push(...scanSecrets(e.path, doc.text));
    }
    // Binary files too (a PDF's author field, for example), read byte for byte.
    const personal = scanPersonal(e.path, bytes.toString('latin1'), terms, publicStrings);
    if (personal) report.personal.push(personal);
    report.files.push({ path: e.path, bytes: bytes.byteLength });
    indexLines.push(`${e.mode} ${sha}\t${e.path}`);
    releaseEntries.push({ ...e, sha });
  }
  const unchanged = !!parent && JSON.stringify(listTree(parent)) === JSON.stringify(releaseEntries);
  if (existingTag && (!unchanged || existingTag !== parent))
    throw new Error(
      `${tag} already exists on a different commit. Raise the version in package.json first. Nothing was changed.`,
    );
  report.leftPrivate = report.files
    .map((f) => f.path)
    .filter((p) => p.startsWith('docs/') || p.startsWith('mockups/'));

  const total = report.files.reduce((n, f) => n + f.bytes, 0);
  console.log(`Release copy of ${from} (${source.slice(0, 7)}):`);
  for (const f of report.files) console.log(`  ${f.path}  ${String(f.bytes)}`);
  console.log(
    `${String(report.files.length)} files, ${(total / 1e6).toFixed(2)} MB (left out: ${String(entries.length - report.files.length)} private files)`,
  );
  console.log(
    `Design-doc references removed from comments: ${String(report.docRefs.changedLines)} lines in ${String(report.docRefs.changedFiles)} files`,
  );
  if (report.docRefs.left.length) {
    console.log('Design-doc references left outside comments (reword them in mvp):');
    for (const l of report.docRefs.left) console.log(`  ${l.path}: ${String(l.lines)} lines`);
  }

  const problems: string[] = [];
  if (report.leftPrivate.length) problems.push(`private files: ${report.leftPrivate.join(', ')}`);
  for (const s of report.secrets) problems.push(`possible ${s.kind}: ${s.path}:${String(s.line)}`);
  for (const p of report.personal)
    problems.push(`personal details: ${p.path} (${String(p.count)} matches)`);
  if (problems.length) {
    console.error('\nNOT RELEASED. Fix these in mvp first (nothing was changed):');
    for (const p of problems) console.error(`  - ${p}`);
    process.exitCode = 1;
    return;
  }
  console.log('Checks passed: no private files, no secrets, no personal details.');
  if (dryRun) {
    console.log('Dry run: no branch or tag created. Nothing was pushed.');
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), 'aa-release-'));
  try {
    const env = { GIT_INDEX_FILE: join(tmp, 'index') };
    for (const bytes of changedBlobs) git(['hash-object', '-w', '--stdin'], { input: bytes });
    git(['update-index', '--add', '--index-info'], { input: `${indexLines.join('\n')}\n`, env });
    const tree = git(['write-tree'], { env }).trim();
    if (unchanged) {
      console.log('The release branch already has exactly this code; no new commit.');
    } else {
      const message = `Annex ${version}\n\nRelease made ${new Date().toISOString().slice(0, 10)}.`;
      const commit = git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message], {
        env: identity,
      }).trim();
      // Publish both local refs together; a concurrent tag/branch change aborts the transaction.
      git(['update-ref', '--stdin'], {
        input: `start\nupdate ${releaseRef} ${commit} ${parent || '0'.repeat(40)}\ncreate refs/tags/${tag} ${commit}\nprepare\ncommit\n`,
      });
      console.log(
        `${releaseRef.replace('refs/heads/', '')} is now ${commit.slice(0, 7)} (${parent ? 'one more commit' : 'first commit'}). Nothing was pushed.`,
      );
      console.log(`Created lightweight tag ${tag}.`);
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
      `To share it: git push preview ${releaseRef.replace('refs/heads/', '')}:main${refValue(`refs/tags/${tag}`) ? ` ${tag}` : ''}`,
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
