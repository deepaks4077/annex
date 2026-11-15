/**
 * Makes the made-up sample PDFs for the LiteParse test.
 * No dependencies: a small hand-written PDF writer (PDF 1.4, Helvetica, zlib from Bun/Node).
 * Nothing here is real data: every name, amount and address is invented.
 *
 *   bun apps/server/test/fixtures/pdf/make-pdfs.ts text <outDir>
 *     -> text-10.pdf       10 pages of text; page 6 is a short divider ("Part II", under 40 chars)
 *     -> long-300.pdf      300 pages of text
 *     -> scan-source.pdf   5 receipts as text, only used to draw the "scanned" pages
 *   bun apps/server/test/fixtures/pdf/make-pdfs.ts scan <dir with page-1.png … page-5.png> <out.pdf>
 *     -> an image-only PDF (no text at all): each PNG becomes one grayscale page picture.
 *
 * The PNGs for `scan` come from `lit screenshot scan-source.pdf --dpi 150` inside the test sandbox,
 * so the "scan" uses real rendered fonts. Committed: text-10.pdf and scanned-5.pdf. The others are
 * made by this script (the same bytes every run). Tests import the page texts (`text10`, `long300`,
 * `scanSource`, `pageText`) for the fake `lit` command.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const enc = new TextEncoder();

/** A PDF built object by object; `add` returns the object number. */
class Pdf {
  private objects: Uint8Array[] = [];
  add(body: string | Uint8Array): number {
    this.objects.push(typeof body === 'string' ? enc.encode(body) : body);
    return this.objects.length;
  }
  set(num: number, body: string) {
    this.objects[num - 1] = enc.encode(body);
  }
  stream(dict: string, data: Uint8Array): number {
    const head = enc.encode(`<< ${dict} /Length ${String(data.length)} >>\nstream\n`);
    const tail = enc.encode('\nendstream');
    const out = new Uint8Array(head.length + data.length + tail.length);
    out.set(head, 0);
    out.set(data, head.length);
    out.set(tail, head.length + data.length);
    return this.add(out);
  }
  bytes(rootNum: number): Uint8Array {
    const parts: Uint8Array[] = [enc.encode('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')];
    let offset = parts[0]?.length ?? 0;
    const offsets: number[] = [];
    this.objects.forEach((body, i) => {
      offsets.push(offset);
      const head = enc.encode(`${String(i + 1)} 0 obj\n`);
      const tail = enc.encode('\nendobj\n');
      parts.push(head, body, tail);
      offset += head.length + body.length + tail.length;
    });
    const xref =
      `xref\n0 ${String(this.objects.length + 1)}\n0000000000 65535 f \n` +
      offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
      `trailer\n<< /Size ${String(this.objects.length + 1)} /Root ${String(rootNum)} 0 R >>\n` +
      `startxref\n${String(offset)}\n%%EOF\n`;
    parts.push(enc.encode(xref));
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }
}

const A4 = { w: 595, h: 842 };
const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);

export type Line = { text: string; size?: number; bold?: boolean; gap?: number };

/** Word-wraps a paragraph for Helvetica at `size` (average glyph width ~0.5 em). */
function wrap(text: string, size = 11, width = A4.w - 144): string[] {
  const max = Math.floor(width / (size * 0.5));
  const out: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if ((line + ' ' + word).trim().length > max) {
      out.push(line);
      line = word;
    } else line = (line + ' ' + word).trim();
  }
  if (line) out.push(line);
  return out;
}

/** A text PDF: each page is a list of lines, drawn top-down; content streams are deflated. */
export function textPdf(pages: Line[][]): Uint8Array {
  const pdf = new Pdf();
  const catalog = pdf.add(''); // filled in below
  const pagesNum = pdf.add('');
  const font = pdf.add(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  );
  const bold = pdf.add(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
  );
  const kids: number[] = [];
  for (const lines of pages) {
    let y = A4.h - 72;
    let ops = 'BT\n';
    for (const l of lines) {
      const size = l.size ?? 11;
      y -= l.gap ?? size * 1.4;
      ops += `/${l.bold ? 'F2' : 'F1'} ${String(size)} Tf 1 0 0 1 72 ${y.toFixed(1)} Tm (${esc(l.text)}) Tj\n`;
    }
    ops += 'ET\n';
    const content = pdf.stream('/Filter /FlateDecode', deflateSync(enc.encode(ops)));
    kids.push(
      pdf.add(
        `<< /Type /Page /Parent ${String(pagesNum)} 0 R /MediaBox [0 0 ${String(A4.w)} ${String(A4.h)}] ` +
          `/Resources << /Font << /F1 ${String(font)} 0 R /F2 ${String(bold)} 0 R >> >> /Contents ${String(content)} 0 R >>`,
      ),
    );
  }
  pdf.set(
    pagesNum,
    `<< /Type /Pages /Kids [${kids.map((k) => `${String(k)} 0 R`).join(' ')}] /Count ${String(kids.length)} >>`,
  );
  pdf.set(catalog, `<< /Type /Catalog /Pages ${String(pagesNum)} 0 R >>`);
  return pdf.bytes(catalog);
}

// ---------- made-up content ----------

/** A small deterministic pseudo-random generator, so the files are the same on every run. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const WORDS =
  'the agreement supplier customer service period payment invoice delivery notice party schedule clause term renewal fee report quarter budget review member office account balance shipment warehouse order record'.split(
    ' ',
  );

function sentence(r: () => number, n = 12): string {
  const w = Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)] ?? 'term');
  const s = w.join(' ');
  return s.charAt(0).toUpperCase() + s.slice(1) + '.';
}

function paragraph(r: () => number, sentences = 4): string {
  return Array.from({ length: sentences }, () => sentence(r, 8 + Math.floor(r() * 8))).join(' ');
}

function bodyPage(
  r: () => number,
  title: string,
  pageNo: number,
  total: number,
  paras = 5,
): Line[] {
  const lines: Line[] = [{ text: title, size: 16, bold: true, gap: 16 }];
  for (let p = 0; p < paras; p++) {
    lines.push({ text: '', gap: 6 });
    for (const t of wrap(paragraph(r))) lines.push({ text: t });
  }
  lines.push({ text: `Page ${String(pageNo)} of ${String(total)}`, size: 9, gap: 30 });
  return lines;
}

/** 10 pages: a made-up service agreement. Page 6 is a short divider on purpose (under 40 chars). */
export function text10(): Line[][] {
  const r = rng(10);
  const pages: Line[][] = [];
  pages.push([
    { text: 'Service Agreement', size: 22, bold: true, gap: 24 },
    {
      text: 'Between Northwind Lantern Co. (the Supplier) and Example Garden Ltd (the Customer)',
      gap: 24,
    },
    { text: 'Agreement number SA-4471-B, dated 3 March 2031.' },
    { text: '' },
    ...wrap(
      'This made-up agreement exists only to test document reading. The Supplier will deliver garden lanterns every month for twelve months. The Customer pays 1,240.50 euros per delivery within 30 days of each invoice. Refunds: a damaged delivery is refunded in full if reported within 14 days.',
    ).map((text) => ({ text })),
    { text: 'Page 1 of 10', size: 9, gap: 30 },
  ]);
  for (let i = 2; i <= 10; i++) {
    if (i === 6) pages.push([{ text: 'Part II', size: 28, bold: true, gap: 300 }]);
    else pages.push(bodyPage(r, `Section ${String(i - 1)}: ${WORDS[i] ?? 'terms'} terms`, i, 10));
  }
  return pages;
}

/** 300 pages: a made-up annual report, with a marker sentence on page 147 to find. */
export function long300(): Line[][] {
  const r = rng(300);
  const pages: Line[][] = [];
  for (let i = 1; i <= 300; i++) {
    const page = bodyPage(
      r,
      `Chapter ${String(Math.ceil(i / 10))}, part ${String(((i - 1) % 10) + 1)}`,
      i,
      300,
      6,
    );
    if (i === 147)
      page.splice(2, 0, {
        text: 'Marker: the refund window for page 147 is exactly 21 days.',
        bold: true,
      });
    pages.push(page);
  }
  return pages;
}

/** 5 receipts, to be drawn as pictures for the scanned PDF. Totals: 18.40, 7.95, 42.10, 3.60, 126.00. */
export function scanSource(): Line[][] {
  const shops = [
    [
      'Corner Bakery Hollow Street',
      [
        ['Rye loaf', '4.20'],
        ['Croissant x4', '8.80'],
        ['Coffee beans 250g', '5.40'],
      ],
      '18.40',
    ],
    [
      'Riverside Pharmacy',
      [
        ['Plasters', '2.95'],
        ['Throat lozenges', '5.00'],
      ],
      '7.95',
    ],
    [
      'Greenleaf Hardware',
      [
        ['Paint brush set', '12.60'],
        ['Wall paint 2.5L', '24.90'],
        ['Masking tape', '4.60'],
      ],
      '42.10',
    ],
    [
      'Station Kiosk',
      [
        ['Newspaper', '1.80'],
        ['Mints', '1.80'],
      ],
      '3.60',
    ],
    [
      'Alder Bike Repairs',
      [
        ['Brake pads front and rear', '38.00'],
        ['Wheel truing', '45.00'],
        ['Labour 1h', '43.00'],
      ],
      '126.00',
    ],
  ] as const;
  return shops.map(([shop, items, total], i) => [
    { text: shop, size: 18, bold: true, gap: 24 },
    { text: `Receipt no. R-${String(2031040 + i)}   Date: 1${String(i)} April 2031`, gap: 22 },
    { text: '', gap: 10 },
    ...items.map(([name, price]) => ({
      text: `${name.padEnd(34, '.')} EUR ${price}`,
      size: 13,
      gap: 20,
    })),
    { text: '', gap: 10 },
    { text: `TOTAL   EUR ${total}`, size: 16, bold: true, gap: 26 },
    { text: 'Thank you for your visit. Made-up receipt for testing.', size: 10, gap: 26 },
  ]);
}

// ---------- image-only PDF from PNGs ----------

/** Decodes a non-interlaced 8-bit PNG (gray, gray+alpha, RGB or RGBA) to 8-bit grayscale. */
function pngToGray(png: Uint8Array): { w: number; h: number; gray: Uint8Array } {
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let at = 8;
  let w = 0;
  let h = 0;
  let colorType = 0;
  const idat: Uint8Array[] = [];
  while (at < png.length) {
    const len = dv.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const data = png.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      w = dv.getUint32(at + 8);
      h = dv.getUint32(at + 12);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('only 8-bit, non-interlaced PNGs');
      colorType = data[9] ?? 0;
    } else if (type === 'IDAT') idat.push(data);
    at += 12 + len;
  }
  const channels = { 0: 1, 4: 2, 2: 3, 6: 4 }[colorType];
  if (!channels) throw new Error(`unsupported PNG colour type ${String(colorType)}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? (cur[x - channels] ?? 0) : 0;
      const b = prev[x] ?? 0;
      const c = x >= channels ? (prev[x - channels] ?? 0) : 0;
      const v = line[x] ?? 0;
      let out = v;
      if (filter === 1) out = v + a;
      else if (filter === 2) out = v + b;
      else if (filter === 3) out = v + ((a + b) >> 1);
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        out = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      cur[x] = out & 0xff;
    }
    for (let x = 0; x < w; x++) {
      const px = cur.subarray(x * channels, x * channels + channels);
      let g =
        channels < 3
          ? (px[0] ?? 255)
          : Math.round(0.299 * (px[0] ?? 0) + 0.587 * (px[1] ?? 0) + 0.114 * (px[2] ?? 0));
      const alpha = channels === 2 ? px[1] : channels === 4 ? px[3] : 255;
      g = Math.round((g * (alpha ?? 255) + 255 * (255 - (alpha ?? 255))) / 255); // onto white paper
      gray[y * w + x] = g;
    }
    prev.set(cur);
  }
  return { w, h, gray };
}

function imagePdf(pngs: Uint8Array[]): Uint8Array {
  const pdf = new Pdf();
  const catalog = pdf.add('');
  const pagesNum = pdf.add('');
  const kids: number[] = [];
  for (const png of pngs) {
    const { w, h, gray } = pngToGray(png);
    const img = pdf.stream(
      `/Type /XObject /Subtype /Image /Width ${String(w)} /Height ${String(h)} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`,
      deflateSync(gray, { level: 9 }),
    );
    const content = pdf.stream(
      '',
      enc.encode(`q ${String(A4.w)} 0 0 ${String(A4.h)} 0 0 cm /Im0 Do Q`),
    );
    kids.push(
      pdf.add(
        `<< /Type /Page /Parent ${String(pagesNum)} 0 R /MediaBox [0 0 ${String(A4.w)} ${String(A4.h)}] ` +
          `/Resources << /XObject << /Im0 ${String(img)} 0 R >> >> /Contents ${String(content)} 0 R >>`,
      ),
    );
  }
  pdf.set(
    pagesNum,
    `<< /Type /Pages /Kids [${kids.map((k) => `${String(k)} 0 R`).join(' ')}] /Count ${String(kids.length)} >>`,
  );
  pdf.set(catalog, `<< /Type /Catalog /Pages ${String(pagesNum)} 0 R >>`);
  return pdf.bytes(catalog);
}

// ---------- CLI ----------

/** A page's text, line by line, roughly as LiteParse returns it (for the fake `lit` in tests). */
export const pageText = (lines: Line[]) => lines.map((l) => l.text).join('\n');

const [mode, a, b] = process.argv.slice(2);
if (!import.meta.main) {
  // Imported by a test for its page texts.
} else if (mode === 'text' && a) {
  mkdirSync(a, { recursive: true });
  writeFileSync(join(a, 'text-10.pdf'), textPdf(text10()));
  writeFileSync(join(a, 'long-300.pdf'), textPdf(long300()));
  writeFileSync(join(a, 'scan-source.pdf'), textPdf(scanSource()));
} else if (mode === 'scan' && a && b) {
  const files = readdirSync(a)
    .filter((f) => f.endsWith('.png'))
    .sort((x, y) => Number(/\d+/.exec(x)?.[0]) - Number(/\d+/.exec(y)?.[0]));
  writeFileSync(b, imagePdf(files.map((f) => readFileSync(join(a, f)))));
} else {
  console.error('usage: make-pdfs.ts text <outDir> | scan <pngDir> <out.pdf>');
  process.exit(2);
}
