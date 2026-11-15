/**
 * Development copy of the pinned sandbox base image (`baseImage`).
 *
 * Fetches one platform image by its manifest digest through the plain registry HTTP API
 * (no Docker needed), checks every blob against its sha256, and writes a reproducible
 * `docker save`-style archive (OCI layout + manifest.json) to the shared dev folder,
 * `~/Library/Application Support/AlexAgent Dev/images/<manifest digest>.tar`.
 * build-image.ts then adds ripgrep and git to make the sandbox image. The archive's own sha256 is pinned too
 * (`BASE_IMAGE_PIN.archiveSha256`), so the manager can check it before every create.
 *
 *   bun apps/server/test/sandbox/fetch-image.ts            # fetch (no-op if present and valid)
 *   bun apps/server/test/sandbox/fetch-image.ts --inspect  # metadata only: digests and sizes
 *   bun apps/server/test/sandbox/fetch-image.ts --resolve  # metadata only: the tag's arm64 digest today
 *   ... --source ecr                                          # use the AWS ECR Public mirror
 *   bun apps/server/test/sandbox/fetch-image.ts --remove   # delete the dev copy
 *
 * Only the hosts listed for the pinned source are contacted; a redirect anywhere else
 * is refused, not followed.
 */
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { BASE_IMAGE_PIN, IMAGE_SOURCES, sha256File } from '../../src/tools/sandbox/image.ts';
import { imagePath } from '../../src/tools/sandbox/local-runtime.ts';
import { imageArchiveFiles, tar } from './oci-archive.ts';
import { registryClient, sha, type Descriptor, type ImageManifest } from './registry.ts';

const target = imagePath(BASE_IMAGE_PIN.manifestDigest);
const shaFile = `${target}.sha256`;
const flag = process.argv.indexOf('--source');
const sourceName = (
  flag > 0 ? process.argv[flag + 1] : BASE_IMAGE_PIN.source
) as keyof typeof IMAGE_SOURCES;
const source = IMAGE_SOURCES[sourceName];
const repository = sourceName === 'ecr' ? 'docker/library/python' : BASE_IMAGE_PIN.repository;
const registry = registryClient(source, repository);

if (process.argv.includes('--remove')) {
  // Only this image; the shared folder may hold others.
  await rm(target, { force: true });
  await rm(shaFile, { force: true });
  console.log(`removed ${target} and its .sha256`);
  process.exit(0);
}

// ---- Main -----------------------------------------------------------------------------

if (!process.argv.includes('--inspect')) {
  try {
    if ((await sha256File(target)) === BASE_IMAGE_PIN.archiveSha256) {
      console.log(`base image already at ${target} (sha256 ok)`);
      process.exit(0);
    }
  } catch {
    // not there yet
  }
}

await registry.login();
if (process.argv.includes('--resolve')) {
  // Metadata only: which linux/arm64 manifest the tag points at today, to pin by digest.
  const res = await registry.manifest(BASE_IMAGE_PIN.tag);
  const index = (await res.json()) as { manifests?: Descriptor[] };
  const arm = index.manifests?.find(
    (d) => d.platform?.os === 'linux' && d.platform.architecture === 'arm64',
  );
  console.log(
    JSON.stringify(
      {
        tag: BASE_IMAGE_PIN.name,
        indexDigest: res.headers.get('docker-content-digest'),
        arm64: arm,
        hosts: [...registry.contacted],
      },
      null,
      2,
    ),
  );
  process.exit(0);
}
const manifestBytes = await registry.manifestBytes(BASE_IMAGE_PIN.manifestDigest);
const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as ImageManifest;
const total = manifest.config.size + manifest.layers.reduce((s, l) => s + l.size, 0);

if (process.argv.includes('--inspect')) {
  console.log(JSON.stringify({ ref: BASE_IMAGE_PIN.ref, manifest, total }, null, 2));
  process.exit(0);
}

console.log(
  `fetching ${BASE_IMAGE_PIN.ref} (${String(Math.round(total / 1e6))} MB) from ${source.registry}`,
);
const blobs = new Map<string, Uint8Array>();
for (const d of [manifest.config, ...manifest.layers]) blobs.set(d.digest, await registry.blob(d));
const archive = tar(
  imageArchiveFiles({
    manifestBytes,
    manifestDigest: BASE_IMAGE_PIN.manifestDigest,
    blobs,
    repoTag: BASE_IMAGE_PIN.name,
    annotations: {
      'io.containerd.image.name': BASE_IMAGE_PIN.name,
      'org.opencontainers.image.ref.name': BASE_IMAGE_PIN.tag,
    },
  }),
);
const archiveSha = sha(archive);
await mkdir(dirname(target), { recursive: true });
const tmp = `${target}.partial`;
await writeFile(tmp, archive);
if (BASE_IMAGE_PIN.archiveSha256 && archiveSha !== BASE_IMAGE_PIN.archiveSha256) {
  await rm(tmp, { force: true });
  throw new Error(
    `archive sha256 ${archiveSha} isn't the pinned ${BASE_IMAGE_PIN.archiveSha256}; nothing kept`,
  );
}
await rename(tmp, target);
await writeFile(shaFile, `${archiveSha}  ${target.split('/').pop() ?? ''}\n`);
console.log(`${BASE_IMAGE_PIN.ref}: all digests ok; archive ${target}, sha256 ${archiveSha}`);
console.log(`hosts contacted: ${[...registry.contacted].join(', ')}`);
