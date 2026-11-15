import { expect, test } from 'bun:test';
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { folderDisplayPath } from '../src/conversations/workspace.ts';
import { tempDir } from './helpers.ts';

test('folder labels abbreviate only home and its descendants, at a path boundary', () => {
  const home = '/Users/person';
  expect(folderDisplayPath(`${home}/Documents/Receipts`, home)).toBe('~/Documents/Receipts');
  expect(folderDisplayPath(home, home)).toBe('~');
  expect(folderDisplayPath('/Volumes/Receipts', home)).toBe('/Volumes/Receipts');
  expect(folderDisplayPath(`${home}2/Documents/Receipts`, home)).toBe(
    `${home}2/Documents/Receipts`,
  );
  expect(folderDisplayPath('/Users', home)).toBe('/Users');
  expect(folderDisplayPath(`${home}/..notes`, home)).toBe('~/..notes');
});

test('a symlinked throwaway home matches the canonical paths stored for granted folders', () => {
  const base = tempDir('annex-folder-display-');
  const home = join(base, 'home');
  const alias = join(base, 'alias');
  const folder = join(home, 'Documents', 'Receipts');
  mkdirSync(folder, { recursive: true });
  symlinkSync(home, alias);
  const path = realpathSync(folder);
  expect(folderDisplayPath(path, alias)).toBe('~/Documents/Receipts');
});
