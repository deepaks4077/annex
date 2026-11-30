import type { MacListing, MacSearch } from '@alexagent/protocol';
import { expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import * as files from 'node:fs/promises';
import { join } from 'node:path';
import { createHttpApp } from '../src/http/app.ts';
import { sessionCookieName } from '../src/http/auth.ts';
import { MacFiles, MacPermissionDenied, MacPrivateFolder } from '../src/runtime/mac-files.ts';
import { startAgent, tempDir } from './helpers.ts';

function setup(recentShares?: () => { path: string; sharedAt: string }[]) {
  const root = realpathSync(tempDir('annex-mac-files-'));
  const home = join(root, 'Home');
  const documents = join(home, 'Documents');
  const desktop = join(home, 'Desktop');
  const downloads = join(home, 'Downloads');
  const library = join(home, 'Library');
  const icloud = join(library, 'Mobile Documents', 'com~apple~CloudDocs');
  const keychains = join(library, 'Keychains');
  const ownData = join(root, 'Annex');
  const privateFolder = join(documents, 'Private');
  const forbidden = [keychains, join(home, '.ssh'), privateFolder];
  for (const path of [documents, desktop, downloads, ownData, ...forbidden]) {
    mkdirSync(path, { recursive: true });
  }
  const macFiles = new MacFiles({
    home,
    ownData: [ownData],
    forbidden,
    ...(recentShares ? { recentShares } : {}),
  });
  return {
    macFiles,
    home,
    documents,
    desktop,
    downloads,
    library,
    icloud,
    keychains,
    privateFolder,
    ownData,
  };
}

test('list shows folders then files by name, with metadata, and hides dot-names', async () => {
  const { macFiles, documents, home } = setup();
  for (const name of ['Zoo', 'Before', '.hidden-folder']) mkdirSync(join(documents, name));
  for (const name of ['.hidden-file', 'zebra.txt', 'apple.pdf']) {
    writeFileSync(join(documents, name), 'abc');
  }
  const listing = await macFiles.list('~/Documents');
  expect(listing).toMatchObject({ path: documents, display: '~/Documents', parent: home });
  expect(listing.entries.map(({ name, kind }) => [name, kind])).toEqual([
    ['Before', 'folder'],
    ['Private', 'folder'],
    ['Zoo', 'folder'],
    ['apple.pdf', 'file'],
    ['zebra.txt', 'file'],
  ]);
  expect(listing.entries[3]).toMatchObject({
    path: join(documents, 'apple.pdf'),
    display: '~/Documents/apple.pdf',
    size: 3,
    canBrowse: true,
    canShare: true,
    privacy: 'Documents',
  });
  expect(listing.entries[3]?.modified).toMatch(/^\d{4}-\d{2}-\d{2}T/);
});

test('list marks forbidden rows and allows browsing the ancestors of private folders', async () => {
  const { macFiles, home, library, keychains, ownData } = setup();
  const fromHome = await macFiles.list('~');
  expect(fromHome.path).toBe(home);
  expect(fromHome.entries.find((entry) => entry.path === library)).toMatchObject({
    canBrowse: true,
    canShare: false,
    refused: 'it holds passwords, keys or other private settings',
  });
  expect((await macFiles.list(library)).entries).toEqual([
    {
      name: 'Keychains',
      path: keychains,
      display: '~/Library/Keychains',
      kind: 'folder',
      canBrowse: false,
      canShare: false,
      refused: 'it holds passwords, keys or other private settings',
    },
  ]);
  for (const path of [keychains, join(home, '.ssh'), ownData]) {
    expect(await macFiles.list(path).catch((error: unknown) => error)).toBeInstanceOf(
      MacPrivateFolder,
    );
  }
});

test('list skips dangling and out-of-folder links and resolves in-folder links', async () => {
  const { macFiles, documents, desktop, keychains, privateFolder } = setup();
  const inside = join(documents, 'Inside');
  mkdirSync(inside);
  symlinkSync(desktop, join(documents, 'Outside link'));
  symlinkSync(keychains, join(documents, 'Private link'));
  symlinkSync('nonexistent', join(documents, 'Dangling link'));
  symlinkSync('Inside', join(documents, 'Inside link'));
  const listing = await macFiles.list(documents);
  expect(listing.entries.map(({ name, path }) => [name, path])).toEqual([
    ['Inside', inside],
    ['Inside link', inside],
    ['Private', privateFolder],
  ]);
  expect(
    await macFiles.list(join(documents, 'Private link')).catch((error: unknown) => error),
  ).toBeInstanceOf(MacPrivateFolder);
});

test('start shortcuts return even if lstat would hang', async () => {
  const { macFiles, home, documents, desktop, downloads, icloud } = setup();
  const { promise: pending, reject } = Promise.withResolvers<never>();
  void pending.catch(() => undefined);
  const stat = spyOn(files, 'lstat').mockImplementation(() => pending);
  let start: MacListing | undefined;
  try {
    start = await Promise.race([macFiles.list(), Bun.sleep(250).then(() => undefined)]);
    expect(stat).not.toHaveBeenCalled();
  } finally {
    stat.mockRestore();
    reject(new Error('Released simulated metadata request'));
  }
  expect(start).toMatchObject({ path: null, display: 'On your Mac', parent: null });
  expect(start?.entries.map(({ name, path, privacy }) => [name, path, privacy])).toEqual([
    ['Home', home, undefined],
    ['Documents', documents, 'Documents'],
    ['Desktop', desktop, 'Desktop'],
    ['Downloads', downloads, 'Downloads'],
    ['iCloud Drive', icloud, 'iCloud Drive'],
  ]);
  expect(start?.entries[0]).toMatchObject({
    path: home,
    display: '~',
    canBrowse: true,
    canShare: false,
  });
  expect(start?.entries[0]?.refused).toContain('whole home folder');
});

test('iCloud Drive can be absent and is checked when opened', async () => {
  const { macFiles, icloud } = setup();
  expect(await macFiles.list(icloud).catch((error: unknown) => error)).toMatchObject({
    message: 'That folder could not be found',
  });
  mkdirSync(icloud, { recursive: true });
  writeFileSync(join(icloud, 'Example.txt'), 'example');
  expect(await macFiles.list(icloud)).toMatchObject({
    path: icloud,
    entries: [{ name: 'Example.txt', privacy: 'iCloud Drive' }],
  });
});

test('search matches names under the three shortcuts and skips hidden, refused and linked entries', async () => {
  const { macFiles, documents, desktop, downloads, privateFolder, home } = setup();
  mkdirSync(join(documents, 'Mixed', 'Receipt box'), { recursive: true });
  mkdirSync(join(documents, '.hidden'));
  for (const path of [
    join(desktop, 'Receipt.pdf'),
    join(downloads, 'receipt.txt'),
    join(home, 'receipt-home.txt'),
    join(privateFolder, 'receipt-private.txt'),
    join(documents, '.hidden', 'receipt-secret.txt'),
  ]) {
    writeFileSync(path, '');
  }
  symlinkSync(home, join(documents, 'Receipt link'));
  const result = await macFiles.search('rEcEiPt');
  expect(result).toMatchObject({ partial: false, denied: [] });
  expect(result.entries.map(({ name, privacy }) => [name, privacy])).toEqual([
    ['Receipt box', 'Documents'],
    ['Receipt.pdf', 'Desktop'],
    ['receipt.txt', 'Downloads'],
  ]);
  expect(result.entries.every(({ canShare }) => canShare)).toBe(true);
});

test('search resolves pasted absolute and tilde paths and omits missing or unshareable paths', async () => {
  const { macFiles, documents, privateFolder } = setup();
  const path = join(documents, 'receipt with trailing space.txt ');
  writeFileSync(path, 'abc');
  for (const input of [path, '~/Documents/receipt with trailing space.txt ']) {
    expect((await macFiles.search(input)).entries).toMatchObject([
      { path, kind: 'file', canShare: true, size: 3 },
    ]);
  }
  for (const input of [privateFolder, documents, '~/Documents/Missing']) {
    expect(await macFiles.search(input)).toEqual({ entries: [], partial: false, denied: [] });
  }
});

test('search stops at 50 results and marks the response partial', async () => {
  const { macFiles, documents } = setup();
  for (let i = 0; i < 55; i++) writeFileSync(join(documents, `Match-${String(i)}`), '');
  const result = await macFiles.search('match');
  expect(result.entries).toHaveLength(50);
  expect(result.partial).toBe(true);
});

test.each(['deadline', 'request cancellation'] as const)(
  'search returns while a folder is still waiting on %s',
  async (reason) => {
    const { macFiles, documents, desktop } = setup();
    writeFileSync(join(desktop, 'Match'), '');
    const controller = new AbortController();
    const { promise: release, resolve } = Promise.withResolvers<undefined>();
    const glob = new Bun.Glob('*');
    const scan = glob.scan.bind(glob);
    const spy = spyOn(Bun.Glob.prototype, 'scan').mockImplementation(async function* (options) {
      if (options && typeof options !== 'string' && options.cwd === documents) {
        if (reason === 'request cancellation') controller.abort();
        await release;
        return;
      }
      yield* scan(options);
    });
    try {
      const result = await macFiles.search('match', controller.signal);
      expect(result.partial).toBe(true);
      if (reason === 'deadline') {
        expect(result.entries.map(({ path }) => path)).toEqual([join(desktop, 'Match')]);
      }
    } finally {
      resolve(undefined);
      spy.mockRestore();
    }
  },
);

test('recent is empty without a shares store and validates and deduplicates past paths', async () => {
  expect(await setup().macFiles.recent()).toEqual({ entries: [] });
  const shares: { path: string; sharedAt: string }[] = [];
  const { macFiles, privateFolder, desktop } = setup(() => shares);
  const sharedAt = '2026-11-29T12:00:00.000Z';
  shares.push({ path: privateFolder, sharedAt }, { path: join(desktop, 'Removed'), sharedAt });
  for (let i = 0; i < 9; i++) {
    const path = join(desktop, `Folder ${String(i)}`);
    mkdirSync(path);
    shares.push({ path, sharedAt });
    shares.push({ path, sharedAt: '2026-11-28T12:00:00.000Z' });
  }
  const { entries } = await macFiles.recent();
  expect(entries.map(({ name }) => name)).toEqual(
    Array.from({ length: 8 }, (_, i) => `Folder ${String(i)}`),
  );
  expect(entries.every((entry) => entry.sharedAt === sharedAt)).toBe(true);
});

test.skipIf(process.getuid?.() === 0)(
  'Mac access denials preserve privacy details and other search results',
  async () => {
    const { macFiles, documents, desktop } = setup();
    chmodSync(documents, 0);
    try {
      const listing = await macFiles.list();
      expect(listing.entries.find(({ path }) => path === documents)).toMatchObject({
        canBrowse: true,
        privacy: 'Documents',
      });
      expect(await macFiles.list(documents).catch((error: unknown) => error)).toBeInstanceOf(
        MacPermissionDenied,
      );
      writeFileSync(join(desktop, 'Match'), '');
      const result = await macFiles.search('match');
      expect(result).toMatchObject({
        partial: false,
        entries: [{ path: join(desktop, 'Match') }],
        denied: [{ path: documents, folder: 'Documents', privacy: 'Documents' }],
      });
    } finally {
      chmodSync(documents, 0o700);
    }
  },
);

test('file routes check session and origin, parse inputs, and expose the service responses', async () => {
  const { macFiles, privateFolder, desktop, documents } = setup();
  const agent = await startAgent(undefined, {}, { auth: true });
  try {
    const auth = agent.auth;
    if (!auth) throw new Error('The test app needs session auth');
    const app = createHttpApp({ ...agent, auth, macFiles, sandbox: agent.sandboxFeed, port: 4450 });
    const cookie = `${sessionCookieName(4450)}=${auth.exchange(auth.secret) ?? ''}`;
    const headers = { host: '127.0.0.1:4450', cookie };
    expect((await app.request('/api/files/list', { headers: { host: headers.host } })).status).toBe(
      401,
    );
    expect(
      (
        await app.request('/api/files/list', {
          headers: { ...headers, origin: 'https://example.test' },
        })
      ).status,
    ).toBe(403);

    const list = (path?: string) =>
      app.request(
        path === undefined ? '/api/files/list' : `/api/files/list?path=${encodeURIComponent(path)}`,
        { headers },
      );
    expect((await list('relative')).status).toBe(400);
    expect((await list('~/Missing')).status).toBe(404);
    const denied = await list(privateFolder);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      error: { code: 'forbidden', message: 'That folder is private' },
    });
    expect(((await (await list()).json()) as MacListing).path).toBeNull();
    const recent = await app.request('/api/files/recent', { headers });
    expect(await recent.json()).toEqual({ entries: [] });
    const path = join(desktop, 'Receipt.pdf');
    writeFileSync(path, 'pdf');
    const search = await app.request(`/api/files/search?q=${encodeURIComponent(path)}`, {
      headers,
    });
    expect(((await search.json()) as MacSearch).entries).toMatchObject([{ path, size: 3 }]);

    if (process.getuid?.() !== 0) {
      chmodSync(documents, 0);
      try {
        const denied = await list(documents);
        expect(denied.status).toBe(403);
        expect(await denied.json()).toEqual({
          error: {
            code: 'mac_access_denied',
            message: 'Your Mac didn’t let Annex see Documents.',
            macAccess: { path: documents, folder: 'Documents', privacy: 'Documents' },
          },
        });
      } finally {
        chmodSync(documents, 0o700);
      }
    }
  } finally {
    await agent.dispose();
  }
});
