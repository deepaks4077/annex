import { expect, test } from 'bun:test';
import { linkSync, mkdirSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DOWNLOAD_MISSING,
  DOWNLOAD_SHARED,
  DOWNLOAD_TOO_BIG,
} from '../../src/files/shared-guest.ts';
import { tarToZip } from '../../src/files/zip/index.ts';
import { tempDir } from '../helpers.ts';

const python = Bun.which('python3');

/** Execute the guest's byte-transfer script on a throwaway filesystem fixture. */
function downloadFromFixture(
  shared: string,
  name: string,
  kind: 'folder' | 'file',
  maxBytes: number,
  maxEntries: number,
) {
  const cwd = tempDir();
  writeFileSync(join(cwd, 'tarfile.py'), "raise RuntimeError('imported local tarfile')");
  if (!python) throw new Error('This test needs Python 3');
  return Bun.spawn(
    [
      python,
      '-I',
      '-S',
      '-c',
      DOWNLOAD_SHARED.replace("b'/home/alex/shared'", 'os.fsencode(sys.argv[5])'),
      Buffer.from(name).toString('base64'),
      kind,
      String(maxBytes),
      String(maxEntries),
      shared,
    ],
    { cwd, stdout: 'pipe', stderr: 'pipe', env: { PYTHONPATH: cwd } },
  );
}

test.skipIf(!python)(
  'folder download zips regular files and ignores links, a FIFO, and unsafe names',
  async () => {
    const shared = tempDir();
    const folder = join(shared, 'Out');
    mkdirSync(folder);
    mkdirSync(join(folder, 'nested'));
    writeFileSync(join(folder, 'nested', 'regular.txt'), 'hello');
    writeFileSync(join(folder, 'with\nnewline'), 'unsafe ZIP name');
    writeFileSync(join(folder, 'with\\backslash'), 'unsafe ZIP name');
    const outside = join(shared, 'outside');
    writeFileSync(outside, 'outside content');
    symlinkSync(outside, join(folder, 'symlink'));
    symlinkSync(shared, join(folder, 'loop'));
    linkSync(outside, join(folder, 'hardlink'));
    expect(Bun.spawnSync(['mkfifo', join(folder, 'fifo')]).exitCode).toBe(0);

    const guest = downloadFromFixture(shared, 'Out', 'folder', 1_000_000, 100);
    const zip = join(tempDir(), 'Out.zip');
    const output = tarToZip(guest.stdout, { maxBytes: 1_000_000, maxEntries: 100 });
    await Bun.write(zip, new Response(output));
    expect(await guest.exited).toBe(0);
    expect(await new Response(guest.stderr).text()).not.toContain('imported local tarfile');
    const entries = Bun.spawnSync(['unzip', '-Z1', zip]);
    expect(entries.exitCode).toBe(0);
    expect(entries.stdout.toString().trim().split('\n').sort()).toEqual([
      'Out/',
      'Out/nested/',
      'Out/nested/regular.txt',
    ]);
    const extract = Bun.spawnSync(['unzip', '-p', zip, 'Out/nested/regular.txt']);
    expect(extract.stdout.toString()).toBe('hello');
  },
);

test.skipIf(!python)(
  'guest validates the live file and archive limits before writing a byte',
  async () => {
    const shared = tempDir();
    const folder = join(shared, 'Out');
    mkdirSync(folder);
    const large = join(folder, 'large');
    writeFileSync(large, '');
    truncateSync(large, 200_000);
    symlinkSync(large, join(shared, 'linked'));
    linkSync(large, join(shared, 'hardlink'));
    const cases = [
      ['linked', 'file', 1_000_000, 100, DOWNLOAD_MISSING],
      ['hardlink', 'file', 1_000_000, 100, DOWNLOAD_MISSING],
      ['../Out', 'folder', 1_000_000, 100, DOWNLOAD_MISSING],
      [folder, 'folder', 1_000_000, 100, DOWNLOAD_MISSING],
      ['Out', 'folder', 1_000_000, 1, DOWNLOAD_TOO_BIG],
    ] as const;
    for (const [name, kind, maxBytes, maxEntries, code] of cases) {
      const guest = downloadFromFixture(shared, name, kind, maxBytes, maxEntries);
      expect(await new Response(guest.stdout).text()).toBe('');
      expect(await guest.exited).toBe(code);
    }
    writeFileSync(join(folder, 'big'), '');
    truncateSync(join(folder, 'big'), 200_000);
    const guest = downloadFromFixture(shared, 'Out', 'folder', 20_000, 100);
    expect(await new Response(guest.stdout).text()).toBe('');
    expect(await guest.exited).toBe(DOWNLOAD_TOO_BIG);
  },
);
