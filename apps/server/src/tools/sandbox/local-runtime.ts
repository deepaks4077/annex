/**
 * Where this Mac's copies of the sandbox runtime live, and checking them before use.
 *
 * One shared per-user folder, outside any repo (worktrees come and go), with
 * `smolvm-<version>/` (the pinned smolvm) and `images/` (the pinned sandbox
 * image), put there by `bun run setup`. Every checkout and worktree uses the same copies.
 * - `ALEXAGENT_CACHE_DIR` when set;
 * - else the earlier shared dev folder, `~/Library/Application Support/AlexAgent Dev/`, on a Mac
 *   that already has smolvm there (so existing copies keep working exactly as before);
 * - else `~/Library/Caches/AlexAgent` (the Preview). macOS or a cleaning app may empty it; the app
 *   then says so and points to `bun run setup`, which restores only what's missing.
 * Finer overrides: `ALEXAGENT_SMOLVM_DIR` (the smolvm folder itself) and `ALEXAGENT_IMAGE_DIR`.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SandboxError } from './contract.ts';
import {
  FETCH_IMAGE_HINT,
  SANDBOX_IMAGE_PIN,
  sha256File,
  verifyBaseImage,
  type BaseImage,
} from './image.ts';
import { SMOLVM_PIN } from './smolvm.ts';

type Env = Record<string, string | undefined>;

export const FETCH_SMOLVM_HINT =
  "macOS or a cleaning app may have removed it. To get it back, run in Terminal, in Annex's folder: bun run setup";

/** The earlier shared dev folder (the owner's existing copies). */
export const sharedDevFolder = () =>
  join(homedir(), 'Library', 'Application Support', 'AlexAgent Dev');

/** The Preview's folder for smolvm and the Linux system. */
export const previewCacheFolder = () => join(homedir(), 'Library', 'Caches', 'AlexAgent');

/** Where smolvm and the Linux system live (see the top of this file). */
export function runtimeFilesFolder(env: Env = process.env): string {
  if (env.ALEXAGENT_CACHE_DIR) return env.ALEXAGENT_CACHE_DIR;
  const dev = sharedDevFolder();
  return existsSync(join(dev, `smolvm-${SMOLVM_PIN.version}`, 'checksums.txt'))
    ? dev
    : previewCacheFolder();
}

export const smolvmDir = (env: Env = process.env) =>
  env.ALEXAGENT_SMOLVM_DIR ?? join(runtimeFilesFolder(env), `smolvm-${SMOLVM_PIN.version}`);

export const smolvmCli = (env: Env = process.env) => join(smolvmDir(env), 'smolvm');

export const imageDir = (env: Env = process.env) =>
  env.ALEXAGENT_IMAGE_DIR ?? join(runtimeFilesFolder(env), 'images');

/** `images/<manifest digest hex>.tar` for a pinned image. */
export const imagePath = (manifestDigest: string, env: Env = process.env) =>
  join(imageDir(env), `${manifestDigest.replace('sha256:', '')}.tar`);

/**
 * The image sandboxes are made from. `ALEXAGENT_TEST_IMAGE` (+ `_SHA256`) swaps in another
 * local archive, e.g. to try a candidate; it is still checksum-verified.
 */
export function sandboxImage(env: Env = process.env): BaseImage {
  const path = env.ALEXAGENT_TEST_IMAGE;
  const sha256 = env.ALEXAGENT_TEST_IMAGE_SHA256;
  if (path && sha256) return { path, sha256, ref: `local:${path}` };
  return {
    path: imagePath(SANDBOX_IMAGE_PIN.manifestDigest, env),
    sha256: SANDBOX_IMAGE_PIN.archiveSha256,
    ref: SANDBOX_IMAGE_PIN.ref,
  };
}

/**
 * Checks the smolvm copy: its `checksums.txt` (unpacked from the sha256-checked release
 * tarball) must be the pinned one, and every file it lists must match.
 */
export async function verifySmolvm(dir: string): Promise<void> {
  const fail = (why: string) =>
    new SandboxError(
      'runtime',
      `smolvm ${SMOLVM_PIN.version} ${why} (${dir}). ${FETCH_SMOLVM_HINT}`,
    );
  let listing: string;
  try {
    listing = await readFile(join(dir, 'checksums.txt'), 'utf8');
  } catch {
    throw fail('is missing');
  }
  if ((await sha256File(join(dir, 'checksums.txt'))) !== SMOLVM_PIN.checksumsSha256)
    throw fail('is damaged or not the pinned release');
  for (const line of listing.split('\n')) {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line.trim());
    if (!m?.[1] || !m[2]) continue;
    const got = await sha256File(join(dir, m[2])).catch(() => 'missing');
    if (got !== m[1]) throw fail(`is damaged: ${m[2]} doesn't match its checksum`);
  }
}

export type LocalRuntime =
  { ok: true; cliPath: string; image: BaseImage } | { ok: false; reason: string };

/** Finds and verifies the shared smolvm and sandbox image. Never throws. */
export async function findLocalRuntime(env: Env = process.env): Promise<LocalRuntime> {
  try {
    await verifySmolvm(smolvmDir(env));
    const image = sandboxImage(env);
    if (!image.sha256)
      throw new SandboxError('runtime', `No sandbox image is pinned. ${FETCH_IMAGE_HINT}`);
    await verifyBaseImage(image);
    return { ok: true, cliPath: smolvmCli(env), image };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
