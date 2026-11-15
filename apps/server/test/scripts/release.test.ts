import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkReleaseIdentity,
  isPrivatePath,
  personalTerms,
  PUBLIC_REPOSITORY_URL,
  scanPersonal,
  scanSecrets,
  stripDocRefs,
} from '../../scripts/release-check.ts';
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
