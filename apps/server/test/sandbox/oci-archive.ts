import { SANDBOX_IMAGE_PIN } from '../../src/tools/sandbox/image.ts';

/**
 * Reproducible `docker save`-style archives (OCI layout + manifest.json): a ustar
 * writer with fixed owner, mode and mtime and sorted entries, and a reader for the
 * archives it writes. Used by fetch-image.ts and build-image.ts.
 */

// ---- Reproducible tar (ustar, fixed owner/mode/mtime, sorted) -----------------------

function tarEntry(name: string, data: Uint8Array, dir = false): Uint8Array {
  const header = new Uint8Array(512);
  const put = (off: number, len: number, s: string) => {
    header.set(new TextEncoder().encode(s).slice(0, len), off);
  };
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, '0');
  put(0, 100, name);
  put(100, 8, oct(dir ? 0o755 : 0o644, 8));
  put(108, 8, oct(0, 8));
  put(116, 8, oct(0, 8));
  put(124, 12, oct(dir ? 0 : data.byteLength, 12));
  put(136, 12, oct(0, 12));
  put(148, 8, '        ');
  put(156, 1, dir ? '5' : '0');
  put(257, 6, 'ustar');
  put(263, 2, '00');
  let sum = 0;
  for (const b of header) sum += b;
  put(148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
  const pad = dir ? 0 : (512 - (data.byteLength % 512)) % 512;
  const out = new Uint8Array(512 + (dir ? 0 : data.byteLength) + pad);
  out.set(header, 0);
  if (!dir) out.set(data, 512);
  return out;
}

export function tar(files: Map<string, Uint8Array>): Uint8Array {
  const parts: Uint8Array[] = [tarEntry('blobs/', new Uint8Array(), true)];
  parts.push(tarEntry('blobs/sha256/', new Uint8Array(), true));
  for (const name of [...files.keys()].sort())
    parts.push(tarEntry(name, files.get(name) ?? new Uint8Array()));
  parts.push(new Uint8Array(1024));
  return Buffer.concat(parts);
}

/** Reads the regular files of a ustar archive (as written by `tar`). */
export function untar(bytes: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  const dec = new TextDecoder();
  let off = 0;
  while (off + 512 <= bytes.byteLength) {
    const h = bytes.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (o: number, l: number) => dec.decode(h.subarray(o, o + l)).replace(/\0.*$/s, '');
    const prefix = str(345, 155);
    const name = (prefix ? `${prefix}/` : '') + str(0, 100);
    const size = parseInt(str(124, 12).trim() || '0', 8);
    const type = str(156, 1);
    if (type === '0' || type === '') files.set(name, bytes.slice(off + 512, off + 512 + size));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

// ---- An image as a `docker save`-style archive ---------------------------------------

/** The sandbox image's `index.json` annotations (build-image.ts and the download agree). */
export const SANDBOX_IMAGE_ANNOTATIONS = { 'io.containerd.image.name': SANDBOX_IMAGE_PIN.name };

const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const hex = (d: string) => d.replace(/^sha256:/, '');

/**
 * The files of the archive for one image: its blobs, `oci-layout`, `index.json` (one manifest with
 * these annotations) and `manifest.json`. Given the same manifest and blobs, it is the same archive
 * byte for byte, whether the image was just built or downloaded from a registry.
 */
export function imageArchiveFiles(opts: {
  manifestBytes: Uint8Array;
  manifestDigest: string;
  /** Config and layers, by digest. */
  blobs: Map<string, Uint8Array>;
  repoTag: string;
  annotations: Record<string, string>;
}): Map<string, Uint8Array> {
  const manifest = JSON.parse(new TextDecoder().decode(opts.manifestBytes)) as {
    mediaType?: string;
    config: { digest: string };
    layers: { digest: string }[];
  };
  const files = new Map<string, Uint8Array>();
  for (const d of [manifest.config.digest, ...manifest.layers.map((l) => l.digest)]) {
    const b = opts.blobs.get(d);
    if (!b) throw new Error(`missing blob ${d}`);
    files.set(`blobs/sha256/${hex(d)}`, b);
  }
  files.set(`blobs/sha256/${hex(opts.manifestDigest)}`, opts.manifestBytes);
  files.set('oci-layout', enc({ imageLayoutVersion: '1.0.0' }));
  files.set(
    'index.json',
    enc({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [
        {
          mediaType: manifest.mediaType ?? 'application/vnd.oci.image.manifest.v1+json',
          digest: opts.manifestDigest,
          size: opts.manifestBytes.byteLength,
          annotations: opts.annotations,
        },
      ],
    }),
  );
  files.set(
    'manifest.json',
    enc([
      {
        Config: `blobs/sha256/${hex(manifest.config.digest)}`,
        RepoTags: [opts.repoTag],
        Layers: manifest.layers.map((l) => `blobs/sha256/${hex(l.digest)}`),
      },
    ]),
  );
  return files;
}
