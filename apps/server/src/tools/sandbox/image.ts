/**
 * The shared base image every sandbox is created from (
 * `baseImage`). It is a local `docker save` archive, pinned by the image's manifest
 * digest and checked against the archive's sha256 before use. Nothing contacts a
 * registry at create, start or boot time.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { SandboxError } from './contract.ts';

export interface BaseImage {
  /** The local `docker save` archive. */
  path: string;
  /** sha256 of that archive file (hex). */
  sha256: string;
  /** What it is, pinned by digest, e.g. `python:3.12-alpine@sha256:…` (recorded per sandbox). */
  ref: string;
}

/** How to get it back; shown when the image is missing or damaged. */
export const FETCH_IMAGE_HINT =
  "macOS or a cleaning app may have removed it. To get it back, run in Terminal, in Annex's folder: bun run setup";

const verified = new Map<string, string>();

/** Checks the archive once per (path, size, mtime). Fails with a plain `runtime` error. */
export async function verifyBaseImage(image: BaseImage): Promise<void> {
  let info;
  try {
    info = await stat(image.path);
  } catch {
    throw new SandboxError(
      'runtime',
      `The sandbox base image is missing (${image.path}). ${FETCH_IMAGE_HINT}`,
    );
  }
  const key = `${image.path}:${String(info.size)}:${String(info.mtimeMs)}`;
  if (verified.get(key) === image.sha256) return;
  const sha = await sha256File(image.path);
  if (sha !== image.sha256) {
    throw new SandboxError(
      'runtime',
      `The sandbox base image at ${image.path} is damaged or not the pinned one (sha256 ${sha}, expected ${image.sha256}). ${FETCH_IMAGE_HINT}`,
    );
  }
  verified.set(key, sha);
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Registries the fetch script may use, with every host it may contact. */
export interface ImageSource {
  registry: string;
  tokenUrl: (repo: string) => string;
  /** Every host the fetch may contact, including blob storage it redirects to. */
  hosts: readonly string[];
  /** The owner approved following blob redirects to this source's storage host (named in the report). */
  followBlobRedirects?: boolean;
}

export const IMAGE_SOURCES: Record<'dockerhub' | 'ecr' | 'ghcr', ImageSource> = {
  dockerhub: {
    registry: 'https://registry-1.docker.io',
    tokenUrl: (repo: string) =>
      `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`,
    // production.cloudfront.docker.com: Docker Hub's blob CDN (approved 2026-11-12).
    hosts: ['registry-1.docker.io', 'auth.docker.io', 'production.cloudfront.docker.com'],
  },
  ecr: {
    registry: 'https://public.ecr.aws',
    tokenUrl: () => 'https://public.ecr.aws/token/',
    hosts: ['public.ecr.aws'],
    followBlobRedirects: true,
  },
  // GitHub Container Registry, anonymous pull of a public package (approved 2026-11-12). Blobs
  // redirect to pkg-containers.githubusercontent.com (checked 2026-11-12).
  ghcr: {
    registry: 'https://ghcr.io',
    tokenUrl: (repo: string) =>
      `https://ghcr.io/token?scope=repository:${repo}:pull&service=ghcr.io`,
    hosts: ['ghcr.io', 'pkg-containers.githubusercontent.com'],
  },
};

/**
 * Where people who install Annex download the finished sandbox image (`SANDBOX_IMAGE_PIN`), so they never build it:
 * a public package on GitHub Container Registry, available without signing in. The download is checked against
 * `SANDBOX_IMAGE_PIN.manifestDigest` and `archiveSha256` like a local build.
 */
export const SANDBOX_IMAGE_PUBLISHED = 'ghcr.io/deepaks4077/alexagent-sandbox';

export const imagePublished = (ref = SANDBOX_IMAGE_PUBLISHED): boolean => !ref.includes('/OWNER/');

/**
 * The pinned base image: `python:3.12-slim` (Debian) for linux/arm64, by its platform manifest
 * digest (never a tag), and the sha256 of the archive fetch-image.ts builds from it.
 * Changing it is a reviewed change.
 */
export const BASE_IMAGE_PIN = {
  source: 'dockerhub' as keyof typeof IMAGE_SOURCES,
  repository: 'library/python',
  name: 'python:3.12-slim',
  tag: '3.12-slim',
  // python 3.12.16 on Debian 13 (trixie) slim, linux/arm64 (resolved 2026-11-12 from Docker Hub).
  manifestDigest: 'sha256:c61cffc3bacb94ed026ff8b45d5114b7693dd0420baca0a1ace0e3d0ce9035fd',
  archiveSha256: 'c75c1bb553376195477b7e2a44068a892db16c4fac231664ee7c4bc32a738a21',
  get ref() {
    return `${this.name}@${this.manifestDigest}`;
  },
};

/**
 * Where the image keeps Tesseract's English OCR data (from Debian's `tesseract-ocr-eng`).
 * Commands run with the Locked guest environment (no TESSDATA_PREFIX), so the PDF read
 * wrapper passes it to LiteParse explicitly: `lit parse … --tessdata-path <this>`.
 */
export const TESSDATA_PATH = '/usr/share/tesseract-ocr/5/tessdata';

/**
 * The image sandboxes actually use: the pinned base plus one extra layer (owner decisions
 * 2026-11-12):
 * - ripgrep and git: the agent searches with `rg`, and the look-only list allows
 *   `git status/diff/log`;
 * - LiteParse (`lit`) for reading PDFs, and Tesseract's English data for its OCR fallback
 *
 * Built once by `test/sandbox/build-image.ts` in a throwaway VM, at build time only: the
 * Debian packages from Debian's servers (signature-checked by apt), the wheel from PyPI
 * (`pip --require-hashes`). The layer holds exactly the files the install added or changed,
 * with fixed timestamps; the resulting archive is pinned here by sha256.
 */
export const SANDBOX_IMAGE_PIN = {
  base: BASE_IMAGE_PIN,
  name: 'alexagent-sandbox:3.12-slim-rg-git-lit',
  /** Exact Debian versions (`apt-get install --no-install-recommends pkg=ver`). */
  // Debian 13.7 (trixie), resolved 2026-11-12. git brings perl, curl/gnutls and
  // kerberos libraries as dependencies (about 30 packages in all).
  packages: {
    ripgrep: '14.1.1-1+b4',
    git: '1:2.47.3-0+deb13u1',
    'tesseract-ocr-eng': '1:4.1.0-2',
  } as Record<string, string>,
  /** Extra sha256 checks on top of apt's: the downloaded .deb files, by package. */
  debSha256: {
    'tesseract-ocr-eng': '9242d054563262398f8cf41fbd96fcc72f9dde70db16de18539882a6cff74f9d',
  } as Record<string, string>,
  /** Python wheels, installed with `pip --no-deps --require-hashes --only-binary=:all:`. */
  wheels: [
    {
      requirement: 'liteparse==2.18.0',
      file: 'liteparse-2.18.0-cp310-abi3-manylinux_2_28_aarch64.whl',
      sha256: 'd4caf62f6cc1f0a1de6731f0afd019a26a20735a9ed0b39d4d0b5db583527a4d',
    },
  ],
  /** Files in the built image checked by sha256 after the install. */
  files: {
    [`${TESSDATA_PATH}/eng.traineddata`]:
      '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2',
  } as Record<string, string>,
  /** The only hosts the build may reach (approved 2026-11-12). */
  buildHosts: ['snapshot.debian.org', 'pypi.org', 'files.pythonhosted.org'],
  /**
   * The snapshot.debian.org time the build reads Debian from (approved 2026-11-12, build only), so
   * the pinned versions stay available; the packages above were resolved on this day.
   */
  debianSnapshot: '20261112T000000Z',
  // Built 2026-11-12; two builds in a row gave the same archive (97 MB).
  manifestDigest: 'sha256:a16313fdb12dad9257e9a4e10245f80934cd26fef34fda8df025eb867260869c',
  archiveSha256: '42fb2baf6b4cdcbe1452be641d5b074f9980bea394ddef80680f6a6644489b00',
  get ref() {
    return `${this.name}@${this.manifestDigest}`;
  },
};
