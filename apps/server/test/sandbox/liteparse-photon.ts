/**
 * LiteParse test: what Pi's Photon image processor does to page
 * pictures, with the model's catalog limits (pi-ai 1.5.2, deepseek/deepseek-v4.1-flash-1017:
 * 2000 x 2000 px, 4,718,592 bytes of base64, JPEG quality 80). Run by hand on page PNGs that
 * `lit screenshot` made in the test sandbox:
 *
 *   bun apps/server/test/sandbox/liteparse-photon.ts <dir of PNGs> [out dir for the prepared images]
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node';

const LIMITS = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592 };
const [dir, out] = process.argv.slice(2);
if (!dir) {
  console.error('usage: liteparse-photon.ts <png dir> [out dir]');
  process.exit(2);
}
if (out) mkdirSync(out, { recursive: true });
const photon = await createNodePhotonImages({ worker: false });
const pngWidth = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset).getUint32(16);
const pngHeight = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset).getUint32(20);
for (const f of readdirSync(dir)
  .filter((x) => x.endsWith('.png'))
  .sort()) {
  const bytes = new Uint8Array(readFileSync(join(dir, f)));
  const t0 = performance.now();
  const p = await photon.prepare(bytes, 'image/png', LIMITS);
  const ms = Math.round(performance.now() - t0);
  if (!p) {
    console.log(`${f}: Photon could not prepare it`);
    continue;
  }
  const decoded = Buffer.from(p.data, 'base64');
  console.log(
    `${f}: png ${String(pngWidth(bytes))}x${String(pngHeight(bytes))} ${String(bytes.length)} B -> ` +
      `${p.mimeType} ${String(decoded.length)} B (base64 ${String(p.data.length)} B)` +
      (p.resized
        ? ` resized to ${String(p.resized.to.width)}x${String(p.resized.to.height)}`
        : '') +
      `${p.convertedFrom ? ` from ${p.convertedFrom}` : ''} in ${String(ms)} ms`,
  );
  if (out) writeFileSync(join(out, `${f}.${p.mimeType.split('/')[1] ?? 'bin'}`), decoded);
}
