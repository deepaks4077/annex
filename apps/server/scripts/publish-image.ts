#!/usr/bin/env bun
/**
 * `bun run image:publish` (maintainers only): uploads the built sandbox image (`SANDBOX_IMAGE_PIN`,
 * made by `ALEXAGENT_IMAGE_SOURCE=build bun run setup`) to GitHub Container Registry, where
 * `bun run setup` downloads it for everyone who installs Annex (`SANDBOX_IMAGE_PUBLISHED`).
 *
 * It checks the local archive against the pinned sha256 first, then uploads its config and layers
 * (skipping any already there) and the manifest, by tag and by digest. It signs in with your GitHub
 * user name (`GHCR_USER`) and a token that can write packages (`GHCR_TOKEN`); if they aren't set it
 * asks, without showing the token. The token is never printed, logged or saved.
 *
 *   GHCR_USER=<you> bun run image:publish
 *   bun run image:publish -- --to ghcr.io/<you>/alexagent-sandbox   # publish to another package
 *
 * The default package is already public. A first upload to another package makes it private:
 * make that package public once on GitHub (the script says how).
 */
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import {
  imagePublished,
  SANDBOX_IMAGE_PIN,
  SANDBOX_IMAGE_PUBLISHED,
  sha256File,
} from '../src/tools/sandbox/image.ts';
import { imagePath } from '../src/tools/sandbox/local-runtime.ts';
import { untar } from '../test/sandbox/oci-archive.ts';

export type PublishTarget = {
  /** e.g. `https://ghcr.io` */
  registry: string;
  /** e.g. `someone/alexagent-sandbox` */
  repository: string;
  tag: string;
  tokenUrl: (repository: string) => string;
};

export type ImageFiles = {
  manifestBytes: Uint8Array;
  manifestDigest: string;
  mediaType: string;
  blobs: { digest: string; bytes: Uint8Array }[];
};

const hex = (d: string) => d.replace(/^sha256:/, '');

/** The manifest, config and layers inside a `docker save`-style archive. */
export function imageFilesFromArchive(archive: Uint8Array, manifestDigest: string): ImageFiles {
  const files = untar(archive);
  const manifestBytes = files.get(`blobs/sha256/${hex(manifestDigest)}`);
  if (!manifestBytes) throw new Error('the archive has no manifest for the pinned digest');
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as {
    mediaType?: string;
    config: { digest: string };
    layers: { digest: string }[];
  };
  const blobs = [manifest.config, ...manifest.layers].map((d) => {
    const bytes = files.get(`blobs/sha256/${hex(d.digest)}`);
    if (!bytes) throw new Error(`the archive lacks ${d.digest}`);
    return { digest: d.digest, bytes };
  });
  return {
    manifestBytes,
    manifestDigest,
    mediaType: manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json',
    blobs,
  };
}

/** Uploads the image. `say` gets progress lines; the token never reaches it. */
export async function publishImage(
  target: PublishTarget,
  image: ImageFiles,
  login: { user: string; token: string },
  say: (line: string) => void,
): Promise<void> {
  const basic = Buffer.from(`${login.user}:${login.token}`).toString('base64');
  const tokenRes = await fetch(target.tokenUrl(target.repository), {
    headers: { Authorization: `Basic ${basic}` },
  });
  if (!tokenRes.ok)
    throw new Error(
      `signing in to ${new URL(target.registry).host} failed (HTTP ${String(tokenRes.status)}). Check the user name and that the token can write packages.`,
    );
  const bearer = ((await tokenRes.json()) as { token: string }).token;
  const auth = { Authorization: `Bearer ${bearer}` };
  const base = `${target.registry}/v2/${target.repository}`;
  const must = async (what: string, res: Promise<Response>, ok: number[]) => {
    const r = await res;
    if (!ok.includes(r.status)) throw new Error(`${what} failed (HTTP ${String(r.status)})`);
    return r;
  };
  for (const b of image.blobs) {
    const head = await fetch(`${base}/blobs/${b.digest}`, { method: 'HEAD', headers: auth });
    if (head.status === 200) {
      say(`  ${b.digest.slice(0, 19)}… already there`);
      continue;
    }
    const start = await must(
      'starting an upload',
      fetch(`${base}/blobs/uploads/`, { method: 'POST', headers: auth }),
      [202],
    );
    const location = start.headers.get('location');
    if (!location) throw new Error('the registry gave no upload location');
    const url = new URL(location, target.registry);
    url.searchParams.set('digest', b.digest);
    await must(
      `uploading ${b.digest}`,
      fetch(url, {
        method: 'PUT',
        headers: { ...auth, 'Content-Type': 'application/octet-stream' },
        body: b.bytes,
      }),
      [201],
    );
    say(`  ${b.digest.slice(0, 19)}… uploaded (${(b.bytes.byteLength / 1e6).toFixed(1)} MB)`);
  }
  for (const ref of [target.tag, image.manifestDigest]) {
    const r = await must(
      `uploading the manifest (${ref})`,
      fetch(`${base}/manifests/${ref}`, {
        method: 'PUT',
        headers: { ...auth, 'Content-Type': image.mediaType },
        body: image.manifestBytes,
      }),
      [201],
    );
    const digest = r.headers.get('docker-content-digest');
    if (digest && digest !== image.manifestDigest)
      throw new Error(`the registry stored a different manifest (${digest})`);
  }
  say(`  manifest ${image.manifestDigest} as ${target.tag}`);
}

async function ask(question: string, hidden: boolean): Promise<string> {
  if (!process.stdin.isTTY)
    throw new Error(`${question} isn't set and there's no terminal to ask in.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) {
    // Echo nothing while the token is typed or pasted.
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => undefined;
    process.stdout.write(`${question}: `);
  }
  const answer = await rl.question(hidden ? '' : `${question}: `);
  rl.close();
  if (hidden) process.stdout.write('\n');
  return answer.trim();
}

if (import.meta.main) {
  try {
    const toIdx = process.argv.indexOf('--to');
    const ref = toIdx >= 0 ? (process.argv[toIdx + 1] ?? '') : SANDBOX_IMAGE_PUBLISHED;
    if (!ref.startsWith('ghcr.io/') || !imagePublished(ref))
      throw new Error(
        'Use a GitHub Container Registry package: --to ghcr.io/<you>/alexagent-sandbox (or omit --to for the published Annex package)',
      );
    const repository = ref.slice('ghcr.io/'.length);
    const path = imagePath(SANDBOX_IMAGE_PIN.manifestDigest);
    if ((await sha256File(path).catch(() => '')) !== SANDBOX_IMAGE_PIN.archiveSha256)
      throw new Error(
        `The built image isn't at ${path} or doesn't match the pin. Build it first: ALEXAGENT_IMAGE_SOURCE=build bun run setup`,
      );
    const image = imageFilesFromArchive(
      new Uint8Array(await readFile(path)),
      SANDBOX_IMAGE_PIN.manifestDigest,
    );
    const user = process.env.GHCR_USER || (await ask('GitHub user name', false));
    const token = process.env.GHCR_TOKEN || (await ask('GitHub token (write:packages)', true));
    console.log(`Publishing ${SANDBOX_IMAGE_PIN.name} to ghcr.io/${repository}…`);
    await publishImage(
      {
        registry: 'https://ghcr.io',
        repository,
        tag: SANDBOX_IMAGE_PIN.name.split(':')[1] ?? 'latest',
        tokenUrl: (repo) =>
          `https://ghcr.io/token?scope=repository:${repo}:push,pull&service=ghcr.io`,
      },
      image,
      { user, token },
      (line) => console.log(line),
    );
    console.log('Done. If this was the first upload, make the package public once:');
    console.log(
      '  GitHub → your profile → Packages → alexagent-sandbox → Package settings → Change visibility → Public.',
    );
    console.log('Then check it as a new user would: bun run setup (on a Mac without the image).');
  } catch (error) {
    console.error(
      `image:publish stopped: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
