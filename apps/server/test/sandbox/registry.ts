/**
 * A small read-only client for the registry HTTP API (no Docker needed), used by the image fetch
 * scripts. Only the hosts listed for the source are contacted; a redirect anywhere else is refused,
 * not followed. Every blob is checked against its digest and size.
 */
import { createHash } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type { ImageSource } from '../../src/tools/sandbox/image.ts';
import { imageArchiveFiles, tar } from './oci-archive.ts';

export const hexOf = (digest: string) => digest.replace(/^sha256:/, '');
export const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

export const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

export interface Descriptor {
  mediaType: string;
  digest: string;
  size: number;
  platform?: { os: string; architecture: string };
}

export interface ImageManifest {
  mediaType?: string;
  config: Descriptor;
  layers: Descriptor[];
}

export function registryClient(source: ImageSource, repository: string) {
  const contacted = new Set<string>();
  let auth: Record<string, string> = {};

  async function get(
    url: string,
    headers: Record<string, string>,
    hops = 3,
    blobRedirect = false,
  ): Promise<Response> {
    const host = new URL(url).host;
    const ok = source.hosts.includes(host) || (blobRedirect && source.followBlobRedirects === true);
    if (!ok) throw new Error(`refusing to contact ${host} (not approved); nothing kept`);
    contacted.add(host);
    const res = await fetch(url, { headers, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc || hops === 0) throw new Error(`bad redirect from ${url}`);
      // Registry auth isn't sent to blob storage.
      return get(new URL(loc, url).toString(), {}, hops - 1, url.includes('/blobs/'));
    }
    if (!res.ok) throw new Error(`${url}: HTTP ${String(res.status)}`);
    return res;
  }

  return {
    contacted,
    get,
    async login(): Promise<void> {
      const res = await get(source.tokenUrl(repository), {});
      const body = (await res.json()) as { token: string };
      auth = { Authorization: `Bearer ${body.token}` };
    },
    manifest(reference: string): Promise<Response> {
      return get(`${source.registry}/v2/${repository}/manifests/${reference}`, {
        ...auth,
        Accept: ACCEPT,
      });
    },
    /** A manifest by digest, checked against it. */
    async manifestBytes(digest: string): Promise<Uint8Array> {
      const res = await this.manifest(digest);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (sha(bytes) !== hexOf(digest)) throw new Error('manifest failed its digest check');
      return bytes;
    },
    async blob(d: { digest: string; size: number }): Promise<Uint8Array> {
      const res = await get(`${source.registry}/v2/${repository}/blobs/${d.digest}`, auth);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength !== d.size || sha(bytes) !== hexOf(d.digest))
        throw new Error(`blob ${d.digest} failed its checksum; nothing kept`);
      return bytes;
    },
  };
}

/**
 * Downloads a pinned image by its manifest digest and writes the same archive a local build makes
 * (`imageArchiveFiles`), kept only if its sha256 is the pinned one. Never leaves a partial file.
 */
export async function fetchPinnedImage(opts: {
  source: ImageSource;
  repository: string;
  pin: { manifestDigest: string; archiveSha256: string; name: string };
  annotations: Record<string, string>;
  target: string;
  log?: (line: string) => void;
}): Promise<{ hosts: string[] }> {
  const registry = registryClient(opts.source, opts.repository);
  await registry.login();
  const manifestBytes = await registry.manifestBytes(opts.pin.manifestDigest);
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as ImageManifest;
  const total = manifest.config.size + manifest.layers.reduce((s, l) => s + l.size, 0);
  opts.log?.(`downloading ${opts.pin.name} (${String(Math.round(total / 1e6))} MB)`);
  const blobs = new Map<string, Uint8Array>();
  for (const d of [manifest.config, ...manifest.layers])
    blobs.set(d.digest, await registry.blob(d));
  const archive = tar(
    imageArchiveFiles({
      manifestBytes,
      manifestDigest: opts.pin.manifestDigest,
      blobs,
      repoTag: opts.pin.name,
      annotations: opts.annotations,
    }),
  );
  const got = sha(archive);
  if (got !== opts.pin.archiveSha256)
    throw new Error(
      `the downloaded image doesn't match its pinned fingerprint (sha256 ${got}, expected ${opts.pin.archiveSha256}); nothing kept`,
    );
  await mkdir(dirname(opts.target), { recursive: true });
  const tmp = `${opts.target}.partial`;
  try {
    await writeFile(tmp, archive);
    await rename(tmp, opts.target);
  } finally {
    await rm(tmp, { force: true });
  }
  await writeFile(`${opts.target}.sha256`, `${got}  ${basename(opts.target)}\n`);
  return { hosts: [...registry.contacted] };
}
