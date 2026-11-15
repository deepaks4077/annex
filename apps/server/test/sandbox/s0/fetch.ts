/**
 * Downloads the pinned runtime archives into $TMPDIR/alexagent-s0/dl/, checks each
 * against its pinned sha256, and unpacks it there. Nothing is installed, nothing goes
 * on PATH, and no Gatekeeper or system setting is touched.
 *
 *   bun apps/server/test/sandbox/s0/fetch.ts
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PINS, SCRATCH, cliPath, log, must } from './lib.ts';

for (const p of PINS) {
  const dir = join(SCRATCH, 'dl', p.dir);
  const archive = join(SCRATCH, 'dl', `${p.dir}.tgz`);
  if (await Bun.file(cliPath(p)).exists()) {
    log(`${p.runtime} ${p.version} already unpacked at ${dir}`);
    continue;
  }
  log(`downloading ${p.url}`);
  const res = await fetch(p.url);
  if (!res.ok) throw new Error(`download failed: ${String(res.status)} ${p.url}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const sha = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  if (sha !== p.sha256)
    throw new Error(`checksum mismatch for ${p.runtime}: got ${sha}, pinned ${p.sha256}`);
  await mkdir(dir, { recursive: true });
  await writeFile(archive, bytes);
  await must(['/usr/bin/tar', '-xzf', archive, '-C', dir], { PATH: '/usr/bin:/bin' });
  await rm(archive);
  log(`${p.runtime} ${p.version}: sha256 ok, unpacked to ${dir}`);
}
