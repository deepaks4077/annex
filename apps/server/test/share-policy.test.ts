import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { canBrowse, canShare, type SharePolicy } from '../src/files/share-policy.ts';
import { tempDir } from './helpers.ts';

function policyFixture(): SharePolicy {
  const root = tempDir('annex-share-policy-');
  const home = join(root, 'Home');
  return {
    home,
    ownData: [join(home, 'Annex', 'data'), join(root, 'staging'), join(root, 'runtime')],
    forbidden: [join(home, '.ssh'), join(home, 'Library', 'Keychains')],
    system: [join(root, 'System')],
  };
}

test('Home and folders containing private folders can be browsed but cannot be shared', () => {
  const policy = policyFixture();
  const library = join(policy.home, 'Library');
  expect(canBrowse(policy.home, policy)).toBe(true);
  expect(canShare(policy.home, policy)).toBe(
    'your whole home folder is too much to share; pick a folder inside it',
  );
  expect(canBrowse(library, policy)).toBe(true);
  expect(canShare(library, policy)).toBe('it holds passwords, keys or other private settings');
});

test('private, own-data, and system folders and their children cannot be browsed or shared', () => {
  const policy = policyFixture();
  const groups = [
    [policy.forbidden, 'it holds passwords, keys or other private settings'],
    [policy.ownData, "it holds Annex's own data"],
    [policy.system, "it's a system folder"],
  ] as const;
  for (const [paths, reason] of groups) {
    for (const folder of paths) {
      for (const path of [folder, join(folder, 'child'), join(folder, '..hidden')]) {
        expect(canBrowse(path, policy)).toBe(false);
        expect(canShare(path, policy)).toBe(reason);
      }
    }
  }
});

test('browse and share compare whole path components', () => {
  const policy = policyFixture();
  for (const root of [...policy.forbidden, ...policy.ownData, ...policy.system]) {
    const path = `${root}-notes`;
    expect(canBrowse(path, policy)).toBe(true);
    expect(canShare(path, policy)).toBeUndefined();
  }
  expect(canShare(join(policy.home, 'Documents', 'receipt.pdf'), policy)).toBeUndefined();
});

test('share preserves the refusal reasons for wide folders and ancestors of Home or own data', () => {
  const policy = policyFixture();
  expect(canShare('/', policy)).toBe('that folder is too wide to share; pick a folder inside it');
  expect(canShare(join(policy.home, 'Annex'), policy)).toBe("it holds Annex's own data");
  const home = join(tempDir(), 'Home');
  expect(canShare(home, { ...policy, home: join(home, 'alex') })).toBe(
    'it contains your whole home folder',
  );
});
