import { expect, test } from 'bun:test';
import { Folder } from '@alexagent/protocol';

test('folder protocol preserves absolute operation paths and optional display labels', () => {
  for (const [path, displayPath] of [
    ['/Users/person/Documents/Receipts', '~/Documents/Receipts'],
    ['/Users/person', '~'],
    ['/Volumes/Receipts', '/Volumes/Receipts'],
    ['/Users/person2/Receipts', '/Users/person2/Receipts'],
  ] as const) {
    const folder = { path, guestPath: '/work/Receipts', grantedAt: '2026-11-14T12:00:00Z' };
    expect(Folder.parse(folder)).toEqual(folder);
    expect(Folder.parse({ ...folder, displayPath })).toEqual({ ...folder, displayPath });
  }
});
