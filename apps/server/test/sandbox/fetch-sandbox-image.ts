/**
 * Downloads the finished sandbox image (`SANDBOX_IMAGE_PIN`) from where it is published
 * (`SANDBOX_IMAGE_PUBLISHED`, a public GitHub Container Registry package, no sign-in), by its pinned manifest
 * digest, and writes the same archive build-image.ts makes, checked against the pinned sha256.
 * `bun run setup` runs this; people who install Annex never build the image.
 *
 *   bun apps/server/test/sandbox/fetch-sandbox-image.ts   # no-op if present and valid
 *
 * Only ghcr.io and its blob host are contacted; a redirect anywhere else is refused.
 */
import {
  IMAGE_SOURCES,
  imagePublished,
  SANDBOX_IMAGE_PIN,
  SANDBOX_IMAGE_PUBLISHED,
  sha256File,
} from '../../src/tools/sandbox/image.ts';
import { imagePath } from '../../src/tools/sandbox/local-runtime.ts';
import { SANDBOX_IMAGE_ANNOTATIONS } from './oci-archive.ts';
import { fetchPinnedImage } from './registry.ts';

const target = imagePath(SANDBOX_IMAGE_PIN.manifestDigest);
if ((await sha256File(target).catch(() => '')) === SANDBOX_IMAGE_PIN.archiveSha256) {
  console.log(`sandbox image already at ${target} (sha256 ok)`);
  process.exit(0);
}
if (!imagePublished()) {
  console.error(
    "This copy of Annex has a placeholder download address for Alex's Linux system. Ask the person who shared it with you for an updated copy.",
  );
  process.exit(1);
}
const repository = SANDBOX_IMAGE_PUBLISHED.replace(/^ghcr\.io\//, '');
const { hosts } = await fetchPinnedImage({
  source: IMAGE_SOURCES.ghcr,
  repository,
  pin: SANDBOX_IMAGE_PIN,
  annotations: SANDBOX_IMAGE_ANNOTATIONS,
  target,
  log: (line) => console.log(line),
});
console.log(`${SANDBOX_IMAGE_PIN.ref}: sha256 ok; archive ${target}`);
console.log(`hosts contacted: ${hosts.join(', ')}`);
