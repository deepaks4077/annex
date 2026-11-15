/**
 * Development copy of the pinned smolvm: downloads the tarball, checks its
 * sha256, and unpacks the whole tarball into the shared dev folder,
 * `~/Library/Application Support/AlexAgent Dev/smolvm-1.34.1/` (override:
 * ALEXAGENT_SMOLVM_DIR), used by every checkout and worktree. Nothing is installed
 * globally, nothing goes on PATH, and no Gatekeeper or xattr setting is touched.
 *
 *   bun apps/server/test/sandbox/fetch-smolvm.ts            # fetch (no-op if present and verified)
 *   bun apps/server/test/sandbox/fetch-smolvm.ts --remove   # delete only that copy
 */
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SMOLVM_PIN } from '../../src/tools/sandbox/smolvm.ts';
import { smolvmDir, verifySmolvm } from '../../src/tools/sandbox/local-runtime.ts';

const DEV_SMOLVM_DIR = smolvmDir();

if (process.argv.includes('--remove')) {
  await rm(DEV_SMOLVM_DIR, { recursive: true, force: true });
  console.log(`removed ${DEV_SMOLVM_DIR}`);
  process.exit(0);
}

const present = await verifySmolvm(DEV_SMOLVM_DIR).then(
  () => true,
  (error: unknown) => {
    if (Bun.file(join(DEV_SMOLVM_DIR, 'checksums.txt')).size > 0)
      throw new Error(
        `${String(error)}\nRemove it first: bun apps/server/test/sandbox/fetch-smolvm.ts --remove`,
      );
    return false;
  },
);
if (present) {
  console.log(`smolvm ${SMOLVM_PIN.version} already at ${DEV_SMOLVM_DIR} (verified)`);
  process.exit(0);
}

console.log(`downloading ${SMOLVM_PIN.url}`);
const res = await fetch(SMOLVM_PIN.url);
if (!res.ok) throw new Error(`download failed: ${String(res.status)}`);
const bytes = new Uint8Array(await res.arrayBuffer());
const sha = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
if (sha !== SMOLVM_PIN.sha256) {
  throw new Error(`checksum mismatch: got ${sha}, pinned ${SMOLVM_PIN.sha256}. Nothing was kept.`);
}
const parent = join(DEV_SMOLVM_DIR, '..');
await mkdir(parent, { recursive: true });
const tmp = await mkdtemp(join(parent, '.fetch-'));
try {
  const archive = join(tmp, 'smolvm.tar.gz');
  await writeFile(archive, bytes);
  const tar = Bun.spawnSync(['/usr/bin/tar', '-xzf', archive, '-C', tmp], {
    env: { PATH: '/usr/bin:/bin' },
  });
  if (tar.exitCode !== 0) throw new Error(`tar failed: ${tar.stderr.toString()}`);
  // The tarball holds one folder, smolvm-1.34.1-darwin-arm64/.
  await rename(join(tmp, `smolvm-${SMOLVM_PIN.version}-darwin-arm64`), DEV_SMOLVM_DIR);
} finally {
  await rm(tmp, { recursive: true, force: true });
}
await verifySmolvm(DEV_SMOLVM_DIR);
console.log(`smolvm ${SMOLVM_PIN.version}: sha256 ok, unpacked to ${DEV_SMOLVM_DIR}`);
