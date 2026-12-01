import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
} from '../../scripts/release-check.ts';
import { messageText } from '../../scripts/commit-guard.ts';
import { publicStrings } from '../../scripts/release-branch.ts';
import { gitleaksInstalled } from '../../scripts/gitleaks.ts';
import { install, uninstall, MARKER } from '../../scripts/install-push-guard.ts';

const scripts = join(import.meta.dir, '..', '..', 'scripts');
const publicIdentity = {
  ALEXAGENT_RELEASE_AUTHOR_NAME: 'Example Release',
  ALEXAGENT_RELEASE_AUTHOR_EMAIL: '12345+example-release@users.noreply.github.com',
};
const fakeGitIdentity = {
  GIT_AUTHOR_NAME: 'Test Builder',
  GIT_AUTHOR_EMAIL: 'builder@example.test',
  GIT_COMMITTER_NAME: 'Test Builder',
  GIT_COMMITTER_EMAIL: 'builder@example.test',
};
const temps: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'aa-rel-'));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

// Made-up values only. Built at run time so this file itself doesn't look like it holds a key.
const realShaped = `sk-or-v1-${'9f3a'.repeat(16)}`;

test('private paths: docs, mock-ups and local files stay out', () => {
  for (const p of ['docs/design.md', 'mockups/release/setup.html', '.claude/x', 'a/app.sqlite-wal'])
    expect(isPrivatePath(p)).toBe(true);
  for (const p of ['README.md', 'apps/server/src/app.ts', 'apps/web/docs.ts'])
    expect(isPrivatePath(p)).toBe(false);
});

test('secret scan: a real-looking key is found; the made-up test keys are not', () => {
  expect(scanSecrets('a.ts', `const k = '${realShaped}';`)).toEqual([
    { path: 'a.ts', line: 1, kind: 'OpenRouter key' },
  ]);
  expect(scanSecrets('a.ts', "const k = 'sk-or-v1-FAKEKEY-0000111122223333444455556666';")).toEqual(
    [],
  );
  expect(scanSecrets('a.ts', "'sk-ant-api03-abcdefghijklmnopqrstuvwxyz'")).toEqual([]);
  expect(scanSecrets('k.pem', ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '))).toHaveLength(1);
});

test('personal details: terms come from values given at run time; only counts are reported', () => {
  const terms = personalTerms(['Pat Example-Person', 'pat.person@mail.test', '/Users/patp']);
  expect(terms).toContain('person');
  expect(terms).toContain('/users/patp');
  expect(terms).not.toContain('users');
  expect(scanPersonal('x.ts', 'see /Users/patp/x', terms)).toEqual({ path: 'x.ts', count: 2 });
  expect(scanPersonal('y.ts', 'nothing here', terms)).toBeNull();
});

test('personal details: exact public image refs and the configured noreply email pass', () => {
  const terms = personalTerms(['jdoe@example.com', 'jdoe', '/Users/jdoe', 'jdoe-laptop']);
  const image = 'ghcr.io/jdoe42/alexagent-sandbox';
  const email = '12345+jdoe42@users.noreply.github.com';
  const text = [image, `https://${image}`, `${image}:latest`, email, image].join('\n');
  expect(scanPersonal('public.md', text, terms)).not.toBeNull();
  expect(scanPersonal('public.md', text, terms, [image, email])).toBeNull();
});

test('personal details: only the exact README contact line is public', () => {
  const name = /\[([^\]]+)\]/.exec(PUBLIC_CONTACT_LINE)?.[1] ?? '';
  const terms = personalTerms([name]);
  const allowed = publicStrings();
  expect(
    scanPersonal('README.md', `## Contact\n\n${PUBLIC_CONTACT_LINE}\n`, terms, allowed),
  ).toBeNull();
  expect(scanPersonal('notes.md', `Ask ${name} first.`, terms, allowed)).not.toBeNull();
});

test('personal details: public exceptions do not exempt private values elsewhere or similar refs', () => {
  const terms = personalTerms(['jdoe@example.com', 'jdoe', '/Users/jdoe', 'jdoe-laptop']);
  const image = 'ghcr.io/jdoe42/alexagent-sandbox';
  const email = '12345+jdoe42@users.noreply.github.com';
  for (const privateText of [
    'jdoe@example.com',
    '/Users/jdoe',
    'jdoe',
    'jdoe-laptop',
    'jdoe42',
    'ghcr.io/jdoe42/other-image',
    'https://other.test/jdoe42/alexagent-sandbox',
    'other+jdoe42@users.noreply.github.com',
    image.toUpperCase(),
  ]) {
    const finding = scanPersonal('private.md', `${image}\n${email}\n${privateText}`, terms, [
      image,
      email,
    ]);
    expect(finding?.path).toBe('private.md');
    expect(finding?.count).toBeGreaterThan(0);
  }
});

test('doc references: removed from comments, tidily; strings are left and counted', () => {
  const docs = ['design.md', 'harness.md', 'first-run-setup.md'];
  const src = [
    '/**',
    ' * Keys (design.md R8, invariant 8; first-run-setup.md §8, §9). Bun-only.',
    ' * harness.md §17.2: everything the text depends on.',
    ' */',
    'const x = 1; // design.md R15: loopback only',
    "test('harness.md §17.1 text', () => {});",
    'const y = 2; // plain comment',
  ].join('\n');
  const out = stripDocRefs('a.ts', src, docs);
  expect(out.text.split('\n')).toEqual([
    '/**',
    ' * Keys (R8, invariant 8). Bun-only.',
    ' * everything the text depends on.',
    ' */',
    'const x = 1; // R15: loopback only',
    "test('harness.md §17.1 text', () => {});",
    'const y = 2; // plain comment',
  ]);
  expect(out.changedLines).toBe(3);
  expect(out.leftLines).toBe(1);
  // Markdown and other non-code files are only counted.
  expect(stripDocRefs('README.md', 'See design.md §3.', docs)).toEqual({
    text: 'See design.md §3.',
    changedLines: 0,
    leftLines: 1,
  });
});

function repo() {
  const dir = temp();
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, ...fakeGitIdentity },
    });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'mvp');
  git('config', 'user.name', 'Test Builder');
  git('config', 'user.email', 'builder@example.test');
  mkdirSync(join(dir, 'docs'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'docs', 'design.md'), '# private design\n');
  writeFileSync(join(dir, 'package.json'), '{ "version": "0.1.0" }\n');
  writeFileSync(join(dir, 'src', 'a.ts'), '// The loop (design.md §3).\nexport const a = 1;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'mvp');
  return { dir, git };
}

const releaseWithEnv = (cwd: string, env: Record<string, string>, ...args: string[]) =>
  spawnSync(process.execPath, [join(scripts, 'release-branch.ts'), ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...fakeGitIdentity, ...publicIdentity, ...env },
  });
const release = (cwd: string, ...args: string[]) => releaseWithEnv(cwd, {}, ...args);

test('release dry run: configured noreply is public but private details still fail without changing refs', () => {
  const { dir, git } = repo();
  git('config', 'user.email', 'jdoe@example.com');
  const email = '12345+jdoe42@users.noreply.github.com';
  const env = { ALEXAGENT_RELEASE_AUTHOR_EMAIL: email };
  const path = join(dir, 'src', 'public.ts');
  writeFileSync(path, `// ${email}\n`);
  git('add', '.');
  git('commit', '-q', '-m', 'Public identity');
  const refs = git('show-ref');
  expect(releaseWithEnv(dir, env, '--from', 'HEAD', '--dry-run').status).toBe(0);
  expect(git('show-ref')).toBe(refs);

  for (const privateText of ['jdoe@example.com', '/Users/jdoe', 'jdoe']) {
    writeFileSync(path, `// ${email}\n// ${privateText}\n`);
    git('add', '.');
    git('commit', '-q', '-m', 'Private detail');
    const before = git('show-ref');
    const result = releaseWithEnv(dir, env, '--from', 'HEAD', '--dry-run');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/personal details: src\/public\.ts \(\d+ matches\)/);
    expect(result.stderr).not.toContain(privateText);
    expect(git('show-ref')).toBe(before);
  }
});

test('release scan masks the public repository URL and .git, but never its bare owner or private terms elsewhere', () => {
  const { dir, git } = repo();
  const owner = PUBLIC_REPOSITORY_URL.split('/')[3] ?? '';
  writeFileSync(
    join(dir, '.git', 'info', 'release-private-terms'),
    `${owner}\nprivate-example-person\n`,
  );
  const path = join(dir, 'src', 'public.ts');
  const publicText = `// ${PUBLIC_REPOSITORY_URL}\n// ${PUBLIC_REPOSITORY_URL}.git\n`;
  writeFileSync(path, publicText);
  git('add', '.');
  git('commit', '-q', '-m', 'Public repository');
  expect(release(dir, '--dry-run').status).toBe(0);
  for (const privateText of [owner, 'private-example-person']) {
    writeFileSync(path, `${publicText}// ${privateText}\n`);
    git('add', '.');
    git('commit', '-q', '-m', 'Private text');
    const result = release(dir, '--dry-run');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('personal details: src/public.ts');
  }
});

test('release identity: both raw emails must be GitHub noreply addresses', () => {
  const good = publicIdentity.ALEXAGENT_RELEASE_AUTHOR_EMAIL;
  expect(() => checkReleaseIdentity(good, good)).not.toThrow();
  for (const bad of [
    '',
    'example@example.test',
    '@users.noreply.github.com',
    `${good}.test`,
    `x\n${good}`,
  ]) {
    expect(() => checkReleaseIdentity(bad, good)).toThrow('GitHub > Settings > Emails');
    expect(() => checkReleaseIdentity(good, bad)).toThrow('GitHub > Settings > Emails');
  }
});

test('release identity: missing or private settings fail before writing any objects or refs', () => {
  const { dir, git } = repo();
  const before = git('count-objects', '-v');
  const refs = git('show-ref');
  for (const env of [
    { ALEXAGENT_RELEASE_AUTHOR_NAME: '' },
    { ALEXAGENT_RELEASE_AUTHOR_EMAIL: '' },
    { ALEXAGENT_RELEASE_AUTHOR_EMAIL: 'example@example.test' },
  ]) {
    const result = releaseWithEnv(dir, env, '--dry-run');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('GitHub > Settings > Emails');
    expect(result.stderr).not.toContain('example@example.test');
    expect(git('count-objects', '-v')).toBe(before);
    expect(git('show-ref')).toBe(refs);
  }
});

test('release identity: git settings work and environment overrides both identities', () => {
  const { dir, git } = repo();
  git('config', 'alexagent.releaseAuthorName', 'Config Example');
  git('config', 'alexagent.releaseAuthorEmail', 'config-example@users.noreply.github.com');
  const env: NodeJS.ProcessEnv = { ...process.env, ...fakeGitIdentity };
  delete env.ALEXAGENT_RELEASE_AUTHOR_NAME;
  delete env.ALEXAGENT_RELEASE_AUTHOR_EMAIL;
  const result = spawnSync(process.execPath, [join(scripts, 'release-branch.ts')], {
    cwd: dir,
    env,
  });
  expect(result.status).toBe(0);
  expect(git('show', '-s', '--format=%an%n%ae%n%cn%n%ce', 'release')).toBe(
    'Config Example\nconfig-example@users.noreply.github.com\nConfig Example\nconfig-example@users.noreply.github.com',
  );
  const trial = repo();
  expect(release(trial.dir, '--branch', 'trial-identity').status).toBe(0);
  expect(trial.git('show', '-s', '--format=%an%n%ae%n%cn%n%ce', 'trial-identity')).toBe(
    'Example Release\n12345+example-release@users.noreply.github.com\nExample Release\n12345+example-release@users.noreply.github.com',
  );
});

test('release branch: own history, no docs, comments reworded, mvp and the working folder untouched', () => {
  const { dir, git } = repo();
  const mvpBefore = git('rev-parse', 'mvp');
  const r = release(dir);
  expect(r.status).toBe(0);
  expect(git('rev-parse', 'v0.1.0')).toBe(git('rev-parse', 'release'));
  expect(git('cat-file', '-t', 'v0.1.0')).toBe('commit');
  expect(r.stdout).toContain('git push preview release:main v0.1.0');
  expect(r.stdout).toContain('Nothing was pushed.');
  expect(git('ls-tree', '-r', '--name-only', 'release').split('\n')).toEqual([
    'package.json',
    'src/a.ts',
  ]);
  expect(git('show', 'release:src/a.ts')).toBe('// The loop.\nexport const a = 1;');
  // Its own history: one root commit, not related to mvp.
  expect(git('rev-list', '--count', 'release')).toBe('1');
  expect(spawnSync('git', ['merge-base', 'mvp', 'release'], { cwd: dir }).status).not.toBe(0);
  expect(git('rev-parse', 'mvp')).toBe(mvpBefore);
  expect(git('status', '--porcelain')).toBe('');
  expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('mvp');
  // Same code again: no new commit. Changed code: one more commit on top.
  expect(release(dir).stdout).toContain('no new commit');
  writeFileSync(join(dir, 'src', 'b.ts'), 'export const b = 2;\n');
  writeFileSync(join(dir, 'package.json'), '{ "version": "0.1.1" }\n');
  git('add', '.');
  git('commit', '-q', '-m', 'more');
  expect(release(dir).status).toBe(0);
  expect(git('rev-list', '--count', 'release')).toBe('2');
  expect(git('rev-parse', 'v0.1.1')).toBe(git('rev-parse', 'release'));
});

test('release tag clashes stop before writing objects, refs, or files', () => {
  const { dir, git } = repo();
  git('tag', 'v0.1.0');
  const objects = git('count-objects', '-v');
  const refs = git('show-ref');
  for (const args of [[], ['--dry-run']]) {
    const result = release(dir, ...args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Raise the version in package.json first');
    expect(git('count-objects', '-v')).toBe(objects);
    expect(git('show-ref')).toBe(refs);
    expect(git('status', '--porcelain')).toBe('');
  }
});

test('release --no-tag: a change outside the app keeps the version and its tag where they were', () => {
  const { dir, git } = repo();
  expect(release(dir).status).toBe(0);
  const tagged = git('rev-parse', 'v0.1.0');
  writeFileSync(join(dir, 'README.md'), '# Annex\n');
  git('add', '.');
  git('commit', '-q', '-m', 'README wording');
  expect(release(dir, '--dry-run').stderr).toContain('Raise the version in package.json first');
  const r = release(dir, '--no-tag');
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('git push preview release:main\n');
  expect(git('rev-list', '--count', 'release')).toBe('2');
  expect(git('show', 'release:README.md')).toBe('# Annex');
  expect(git('rev-parse', 'v0.1.0')).toBe(tagged);
  expect(git('tag', '--list')).toBe('v0.1.0');
});

test('release creates no tag on dry-run or when the release tree is unchanged', () => {
  const { dir, git } = repo();
  expect(release(dir, '--dry-run').status).toBe(0);
  expect(git('tag', '--list')).toBe('');
  expect(release(dir).status).toBe(0);
  git('tag', '-d', 'v0.1.0');
  const refs = git('show-ref');
  const result = release(dir);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('no new commit');
  expect(git('tag', '--list')).toBe('');
  expect(git('show-ref')).toBe(refs);
});

test('release branch: a secret or a personal detail fails loudly and changes nothing', () => {
  const { dir, git } = repo();
  writeFileSync(join(dir, 'src', 'k.ts'), `export const k = '${realShaped}';\n`);
  git('add', '.');
  git('commit', '-q', '-m', 'oops');
  let r = release(dir);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('NOT RELEASED');
  expect(r.stderr).toContain('src/k.ts:1');
  expect(r.stderr).not.toContain(realShaped);
  expect(spawnSync('git', ['rev-parse', '--verify', 'release'], { cwd: dir }).status).not.toBe(0);

  git('rm', '-q', 'src/k.ts');
  writeFileSync(join(dir, 'src', 'p.ts'), '// written by Test Builder\n');
  git('add', '.');
  git('commit', '-q', '-m', 'name');
  r = release(dir);
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/personal details: src\/p\.ts \(\d+ matches\)/);
  expect(r.stderr).not.toContain('Test Builder');
});

test('pre-push guard: release to main, and never docs/ or private commit identities', () => {
  const { dir, git } = repo();
  expect(release(dir).status).toBe(0);
  const zero = '0'.repeat(40);
  const guard = (line: string) =>
    spawnSync('sh', [join(scripts, 'pre-push-guard.sh'), 'origin'], {
      cwd: dir,
      input: `${line}\n`,
      encoding: 'utf8',
    });
  const rel = git('rev-parse', 'release');
  const mvp = git('rev-parse', 'mvp');
  expect(guard(`refs/heads/release ${rel} refs/heads/main ${zero}`).status).toBe(0);
  expect(guard(`refs/heads/mvp ${mvp} refs/heads/mvp ${zero}`).status).toBe(1);
  // mvp's commit pushed under the release name still carries docs/.
  const sneaky = guard(`refs/heads/release ${mvp} refs/heads/main ${zero}`);
  expect(sneaky.status).toBe(1);
  expect(sneaky.stderr).toContain('docs/ or mockups/');
  const tree = git('rev-parse', 'release^{tree}');
  for (const field of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) {
    const commit = spawnSync('git', ['commit-tree', tree, '-p', rel, '-m', 'Identity test'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...fakeGitIdentity,
        GIT_AUTHOR_EMAIL: publicIdentity.ALEXAGENT_RELEASE_AUTHOR_EMAIL,
        GIT_COMMITTER_EMAIL: publicIdentity.ALEXAGENT_RELEASE_AUTHOR_EMAIL,
        [field]: 'private-example@example.test',
      },
    }).stdout.trim();
    for (const remote of [zero, rel]) {
      const refused = guard(`refs/heads/release ${commit} refs/heads/main ${remote}`);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('GitHub > Settings > Emails');
      expect(refused.stderr).not.toContain('private-example@example.test');
    }
  }
});

test('installed guard against a temporary bare remote enforces branch, tag, identity, history and deletion rules', () => {
  const { dir, git } = repo();
  const remote = join(temp(), 'preview.git');
  expect(spawnSync('git', ['init', '--bare', '-q', remote]).status).toBe(0);
  git('remote', 'add', 'preview', remote);
  const installation = spawnSync(process.execPath, [join(scripts, 'install-push-guard.ts')], {
    cwd: dir,
    encoding: 'utf8',
  });
  expect(installation.status).toBe(0);
  expect(installation.stdout).toContain('release:main');
  expect(release(dir).status).toBe(0);
  const push = (...refs: string[]) =>
    spawnSync('git', ['push', 'preview', ...refs], {
      cwd: dir,
      encoding: 'utf8',
    });
  const remoteMain = () => git('ls-remote', 'preview', 'refs/heads/main');
  expect(push('release:main', 'v0.1.0').status).toBe(0);
  const main = remoteMain();
  expect(main).toContain(git('rev-parse', 'release'));
  expect(git('ls-remote', 'preview', 'refs/tags/v0.1.0')).toContain(git('rev-parse', 'release'));
  expect(push('--force', 'mvp:main').stderr).toContain('Push only release:main');
  expect(push('release:release').status).not.toBe(0);
  expect(push('mvp:other').status).not.toBe(0);
  git('branch', 'main', 'mvp');
  expect(push('--force', 'main:main').stderr).toContain('Push only release:main');
  expect(push('main:other').status).not.toBe(0);
  git('tag', 'v-off-release', 'mvp');
  expect(push('v-off-release').stderr).toContain('commit on local release');
  git('tag', 'other-tag', 'release');
  expect(push('other-tag').status).not.toBe(0);
  git(
    'tag',
    '-a',
    'v-private-tagger',
    'release',
    '-m',
    `Made-up tagger\n\ntagger Example <${publicIdentity.ALEXAGENT_RELEASE_AUTHOR_EMAIL}> 0 +0000`,
  );
  expect(push('v-private-tagger').stderr).toContain('annotated taggers');
  // A noreply annotated tag is allowed, too; only the tagger email is checked.
  expect(
    spawnSync('git', ['tag', '-a', 'v-public-tagger', 'release', '-m', 'Public tagger'], {
      cwd: dir,
      env: {
        ...process.env,
        ...fakeGitIdentity,
        GIT_COMMITTER_EMAIL: publicIdentity.ALEXAGENT_RELEASE_AUTHOR_EMAIL,
      },
    }).status,
  ).toBe(0);
  expect(push('v-public-tagger').status).toBe(0);
  expect(push(':main').stderr).toContain('deleting remote refs');
  expect(remoteMain()).toBe(main);

  // Put a docs commit under the release name with otherwise valid identities.
  git('switch', '-q', 'release');
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, 'docs', 'private.md'), '# Made-up private design\n');
  git('add', '.');
  expect(
    spawnSync('git', ['commit', '-q', '-m', 'Private files'], {
      cwd: dir,
      env: {
        ...process.env,
        ...fakeGitIdentity,
        GIT_AUTHOR_EMAIL: publicIdentity.ALEXAGENT_RELEASE_AUTHOR_EMAIL,
        GIT_COMMITTER_EMAIL: publicIdentity.ALEXAGENT_RELEASE_AUTHOR_EMAIL,
      },
    }).status,
  ).toBe(0);
  expect(push('release:main').stderr).toContain('docs/ or mockups/');
  git('tag', 'v-docs', 'release');
  expect(push('v-docs').stderr).toContain('docs/ or mockups/');
  expect(remoteMain()).toBe(main);
});

test('guard install: keeps the earlier hook and puts it back on remove', () => {
  const hooks = temp();
  writeFileSync(join(hooks, 'pre-push'), '#!/bin/sh\necho earlier\n');
  install(hooks, join(scripts, 'pre-push-guard.sh'));
  expect(readFileSync(join(hooks, 'pre-push'), 'utf8')).toContain(MARKER);
  expect(readFileSync(join(hooks, 'pre-push.before-guard'), 'utf8')).toContain('earlier');
  expect(existsSync(join(hooks, 'pre-push-release-guard'))).toBe(true);
  install(hooks, join(scripts, 'pre-push-guard.sh')); // twice is fine
  expect(readFileSync(join(hooks, 'pre-push.before-guard'), 'utf8')).toContain('earlier');
  uninstall(hooks);
  expect(readFileSync(join(hooks, 'pre-push'), 'utf8')).toContain('earlier');
  expect(existsSync(join(hooks, 'pre-push-release-guard'))).toBe(false);
});

// ---------- Shared history: one public commit per step on mvp's main line ----------

test('public messages: merge summaries, no co-author lines or design-doc references', () => {
  const docs = ['design.md', 'harness.md'];
  expect(
    publicMessage(
      "Merge branch 'sandbox-s1': real SandboxManager (design.md §11.1)\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n",
      docs,
    ),
  ).toBe('Real SandboxManager');
  expect(publicMessage('Merge image-published + release-scan-public: Preview image', docs)).toBe(
    'Preview image',
  );
  expect(publicMessage("Merge branch 'ui-sidebar'", docs)).toBe('Merge ui-sidebar');
  expect(
    publicMessage(
      'feat(server): tool bridge\n\nSee harness.md §7.1 for why.\n\n\n\nMore detail.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nSigned-off-by: Someone <a@b.c>',
      docs,
    ),
  ).toBe('feat(server): tool bridge\n\nSee for why.\n\nMore detail.');
  expect(publicMessage('Co-Authored-By: Claude <noreply@anthropic.com>', docs)).toBe('Update');
});

test('message rewordings: commit id, then the new message; notes and bad lines', () => {
  expect(parseMessageOverrides('# notes\nABCDEF1 Better words here\n\n')).toEqual([
    { prefix: 'abcdef1', message: 'Better words here' },
  ]);
  expect(() => parseMessageOverrides('abc Too short an id')).toThrow('release-messages');
});

/** A side branch merged into mvp with --no-ff, like the build coordinator's merges. */
function mergeBranch(
  git: (...args: string[]) => string,
  dir: string,
  branch: string,
  file: string,
  text: string,
  message: string,
) {
  git('checkout', '-q', '-b', branch);
  writeFileSync(join(dir, file), text);
  git('add', '.');
  git('commit', '-q', '-m', `wip on ${branch}`);
  git('commit', '-q', '--allow-empty', '-m', `fixup on ${branch}`);
  git('checkout', '-q', 'mvp');
  git('merge', '-q', '--no-ff', branch, '-m', message);
}

test('release history: one commit per mvp step, private-only steps skipped, dates kept, messages cleaned', () => {
  const { dir, git } = repo();
  expect(release(dir).status).toBe(0);
  const first = git('rev-parse', 'release');
  expect(git('rev-parse', 'refs/alexagent/release-sources/release')).toBe(git('rev-parse', 'mvp'));

  // A step that changes only docs, a merged branch, and a commit made on mvp itself.
  writeFileSync(join(dir, 'docs', 'design.md'), '# private design, rev 2\n');
  git('commit', '-qam', 'docs: design rev 2');
  mergeBranch(
    git,
    dir,
    'feat-b',
    'src/b.ts',
    '// Adds b (design.md §4).\nexport const b = 2;\n',
    'Merge feat-b: adds b (design.md §4)\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>',
  );
  const merge = git('rev-parse', 'mvp');
  writeFileSync(join(dir, 'package.json'), '{ "version": "0.2.0" }\n');
  git('commit', '-qam', 'Raise the version to 0.2.0');

  const dry = release(dir, '--dry-run');
  expect(dry.status).toBe(0);
  expect(dry.stdout).toContain('New commits on release (2)');
  expect(dry.stdout).toContain('Skipped 1 step(s) that change only private files.');
  expect(git('rev-parse', 'release')).toBe(first);

  const r = release(dir);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('2 more commits');
  expect(git('log', '--format=%s', 'release')).toBe(
    'Raise the version to 0.2.0\nAdds b\nAnnex 0.1.0',
  );
  expect(git('show', '-s', '--format=%B', 'release~1')).toBe('Adds b');
  expect(git('show', '-s', '--format=%aI|%cI', 'release~1')).toBe(
    git('show', '-s', '--format=%aI|%cI', merge),
  );
  expect(git('show', '-s', '--format=%ae %ce', 'release~1')).toBe(
    `${publicIdentity.ALEXAGENT_RELEASE_AUTHOR_EMAIL} ${publicIdentity.ALEXAGENT_RELEASE_AUTHOR_EMAIL}`,
  );
  expect(git('show', 'release~1:src/b.ts')).toBe('// Adds b.\nexport const b = 2;');
  expect(git('rev-parse', 'v0.2.0')).toBe(git('rev-parse', 'release'));
  expect(git('rev-list', '--count', 'release')).toBe('3');
  expect(spawnSync('git', ['merge-base', 'mvp', 'release'], { cwd: dir }).status).not.toBe(0);
  expect(git('rev-parse', 'refs/alexagent/release-sources/release')).toBe(git('rev-parse', 'mvp'));
  // Nothing new: no commit, no tag.
  expect(release(dir).stdout).toContain('no new commit');

  // A reworded message from <git folder>/info/release-messages.
  writeFileSync(join(dir, 'src', 'c.ts'), 'export const c = 3;\n');
  writeFileSync(join(dir, 'package.json'), '{ "version": "0.3.0" }\n');
  git('add', '.');
  git('commit', '-q', '-m', 'adds c, badly worded');
  writeFileSync(
    join(dir, '.git', 'info', 'release-messages'),
    `${git('rev-parse', '--short=9', 'mvp')} Add c\n`,
  );
  expect(release(dir).status).toBe(0);
  expect(git('show', '-s', '--format=%s', 'release')).toBe('Add c');
});

test('release history: a secret or personal detail in any step, or in a message, stops it all', () => {
  const { dir, git } = repo();
  expect(release(dir).status).toBe(0);
  // Added and removed again: it would still be in the shared history.
  writeFileSync(join(dir, 'src', 'k.ts'), `export const k = '${realShaped}';\n`);
  git('add', '.');
  git('commit', '-q', '-m', 'oops');
  git('rm', '-q', 'src/k.ts');
  git('commit', '-q', '-m', 'remove it');
  git('commit', '-q', '--allow-empty', '-m', 'Thanks to Test Builder for the idea');
  writeFileSync(join(dir, 'package.json'), '{ "version": "0.2.0" }\n');
  git('commit', '-qam', 'version');
  const before = git('show-ref');
  const r = release(dir);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('NOT RELEASED');
  expect(r.stderr).toMatch(/possible OpenRouter key: src\/k\.ts:1 \(in [0-9a-f]{7}\)/);
  expect(r.stderr).not.toContain(realShaped);
  expect(git('show-ref')).toBe(before);
});

test('release history: finds where the release branch came from, or takes --since', () => {
  const { dir, git } = repo();
  expect(release(dir).status).toBe(0);
  git('update-ref', '-d', 'refs/alexagent/release-sources/release');
  writeFileSync(join(dir, 'docs', 'design.md'), '# private design, rev 2\n');
  git('commit', '-qam', 'docs only');
  writeFileSync(join(dir, 'src', 'b.ts'), 'export const b = 2;\n');
  writeFileSync(join(dir, 'package.json'), '{ "version": "0.2.0" }\n');
  git('add', '.');
  git('commit', '-q', '-m', 'adds b');
  const dry = release(dir, '--dry-run');
  expect(dry.status).toBe(0);
  // The newest mvp commit with the same public files: the docs-only step.
  expect(dry.stdout).toContain(`release matches mvp at ${git('rev-parse', '--short', 'mvp~1')}`);
  expect(dry.stdout).toContain('New commits on release (1)');

  // A release branch that matches no mvp commit needs --since.
  const trial = repo();
  trial.git('checkout', '-q', '--orphan', 'other');
  trial.git('commit', '-q', '-m', 'unrelated');
  trial.git('branch', '-q', 'release');
  trial.git('checkout', '-q', 'mvp');
  const stuck = release(trial.dir, '--dry-run');
  expect(stuck.status).toBe(1);
  expect(stuck.stderr).toContain('--since');
  const withSince = release(trial.dir, '--dry-run', '--since', 'mvp');
  expect(withSince.status).toBe(0);
  expect(withSince.stdout).not.toContain('New commits');
});

// ---------- Commit hooks ----------

const noreply = '12345+example-release@users.noreply.github.com';
const noreplyIdentity = {
  GIT_AUTHOR_NAME: 'Example Release',
  GIT_AUTHOR_EMAIL: noreply,
  GIT_COMMITTER_NAME: 'Example Release',
  GIT_COMMITTER_EMAIL: noreply,
};
const guard = (cwd: string, env: Record<string, string>, ...args: string[]) =>
  spawnSync(process.execPath, [join(scripts, 'commit-guard.ts'), ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });

test('commit guard: secrets are stopped everywhere, for everyone', () => {
  const { dir, git } = repo();
  writeFileSync(join(dir, 'docs', 'notes.md'), `key: ${realShaped}\n`);
  git('add', '.');
  const r = guard(dir, fakeGitIdentity, 'staged');
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('COMMIT STOPPED');
  expect(r.stderr).toContain('possible OpenRouter key: docs/notes.md:1');
  expect(r.stderr).not.toContain(realShaped);
  // Without alexagent.commitGuard, personal words and identities aren't checked.
  git('reset', '-q');
  writeFileSync(join(dir, 'src', 'p.ts'), '// written by Test Builder\n');
  git('add', 'src/p.ts');
  expect(guard(dir, fakeGitIdentity, 'staged').status).toBe(0);
  const msg = join(dir, 'msg.txt');
  writeFileSync(msg, `Add the key ${realShaped}\n`);
  expect(guard(dir, fakeGitIdentity, 'message', msg).status).toBe(1);
});

// The maintainer's repository requires gitleaks; CI has none, so these run only where it's installed.
const withGitleaks = gitleaksInstalled();

test.skipIf(!withGitleaks)(
  'commit guard (maintainer repo): noreply identity, no personal details in shared files or messages',
  () => {
    const { dir, git } = repo();
    git('config', 'alexagent.commitGuard', 'true');
    writeFileSync(join(dir, 'src', 'ok.ts'), `// ${PUBLIC_REPOSITORY_URL}\nexport const ok = 1;\n`);
    git('add', '.');
    const identity = guard(dir, fakeGitIdentity, 'staged');
    expect(identity.status).toBe(1);
    expect(identity.stderr).toContain('GitHub noreply email');
    expect(guard(dir, noreplyIdentity, 'staged').status).toBe(0);

    writeFileSync(join(dir, 'src', 'p.ts'), '// written by Test Builder\n');
    writeFileSync(join(dir, '.git', 'info', 'release-private-terms'), 'private-example-person\n');
    writeFileSync(join(dir, 'src', 'q.ts'), '// thanks, private-example-person\n');
    git('add', '.');
    const personal = guard(dir, noreplyIdentity, 'staged');
    expect(personal.status).toBe(1);
    expect(personal.stderr).toMatch(/personal details: src\/p\.ts \(\d+ matches\)/);
    expect(personal.stderr).toMatch(/personal details: src\/q\.ts \(\d+ matches\)/);
    expect(personal.stderr).not.toContain('Test Builder');
    expect(personal.stderr).not.toContain('private-example-person');

    // Private notes may hold them: docs/ never leaves.
    git('reset', '-q');
    writeFileSync(join(dir, 'docs', 'notes.md'), 'Ask Test Builder\n');
    git('add', 'docs/notes.md');
    expect(guard(dir, noreplyIdentity, 'staged').status).toBe(0);

    const msg = join(dir, 'msg.txt');
    writeFileSync(msg, 'Idea from Test Builder\n');
    expect(guard(dir, noreplyIdentity, 'message', msg).stderr).toContain(
      'personal details in the commit message',
    );
    writeFileSync(msg, 'A plain message\n# Test Builder is only in a comment line\n');
    expect(guard(dir, noreplyIdentity, 'message', msg).status).toBe(0);
  },
);

test('commit message text: comment lines and the scissors part are left out', () => {
  expect(messageText('Subject\n\nBody\n# a comment\n# ------ >8 ------\ndiff text', '#')).toBe(
    'Subject\n\nBody',
  );
  expect(messageText('Subject\n; note', ';')).toBe('Subject');
});

test('guard after bun install: put back only where it was installed, never elsewhere', () => {
  const run = (cwd: string) =>
    spawnSync(process.execPath, [join(scripts, 'install-push-guard.ts'), '--if-installed'], {
      cwd,
      encoding: 'utf8',
    });
  // Not a git repository (a downloaded copy): nothing happens, no error.
  expect(run(temp()).status).toBe(0);
  const { dir } = repo();
  const hooks = join(dir, '.git', 'hooks');
  expect(run(dir).status).toBe(0);
  expect(existsSync(join(hooks, 'pre-push-release-guard'))).toBe(false);
  // Installed, then lefthook replaces pre-push: it comes back, and lefthook's hook runs after it.
  install(hooks, join(scripts, 'pre-push-guard.sh'));
  writeFileSync(join(hooks, 'pre-push'), '#!/bin/sh\necho lefthook\n');
  expect(run(dir).status).toBe(0);
  expect(readFileSync(join(hooks, 'pre-push'), 'utf8')).toContain(MARKER);
  expect(readFileSync(join(hooks, 'pre-push.before-guard'), 'utf8')).toContain('lefthook');
});

// A live-payment-key shape that gitleaks knows and the built-in patterns don't. Built at run time.
const stripeShaped = ['sk', 'live', 'Zq81Lm2Xc7Vb0Np4Rt6Yw9Kd'].join('_');

test.skipIf(!withGitleaks)(
  'gitleaks: finds keys the built-in patterns miss, in commits and releases',
  () => {
    const { dir, git } = repo();
    expect(release(dir).status).toBe(0);
    writeFileSync(join(dir, 'src', 'pay.ts'), `export const stripe = '${stripeShaped}';\n`);
    git('add', '.');
    const staged = guard(dir, fakeGitIdentity, 'staged');
    expect(staged.status).toBe(1);
    expect(staged.stderr).toMatch(/possible secret \([\w-]+\): src\/pay\.ts:1/);
    expect(staged.stderr).not.toContain(stripeShaped);
    const msg = join(dir, 'msg.txt');
    writeFileSync(msg, `Use ${stripeShaped}\n`);
    expect(guard(dir, fakeGitIdentity, 'message', msg).stderr).toContain(
      'in the commit message (line 1)',
    );

    git('commit', '-q', '--no-verify', '-m', 'pay');
    writeFileSync(join(dir, 'package.json'), '{ "version": "0.2.0" }\n');
    git('commit', '-qam', 'version');
    const r = release(dir, '--dry-run');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/possible secret \([\w-]+\): src\/pay\.ts:1/);
    expect(r.stderr).not.toContain(stripeShaped);
  },
);

test('gitleaks missing: required in the maintainer repo, skipped elsewhere', () => {
  const { dir, git } = repo();
  // A PATH with git but without gitleaks.
  const env = { ...fakeGitIdentity, ...noreplyIdentity, PATH: '/usr/bin:/bin' };
  writeFileSync(join(dir, 'src', 'b.ts'), 'export const b = 2;\n');
  git('add', '.');
  expect(guard(dir, env, 'staged').status).toBe(0);
  git('config', 'alexagent.commitGuard', 'true');
  const r = guard(dir, env, 'staged');
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("gitleaks isn't installed: brew install gitleaks");
});
