/**
 * PDF reading through `read`, with the fake SandboxManager and a
 * scripted model (D20: no live model calls). The fake's `lit` command answers with page texts from
 * the fixture generator (test/fixtures/pdf/make-pdfs.ts, the same text the real fixture PDFs hold)
 * and the page signals measured in: "Part II" (text-10 page 6) is short but not a picture; the
 * five receipts are full-page pictures with no text. The real-VM run is test/sandbox/real-pdf-read.test.ts.
 */
import { afterAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import type { ImageLimits, ImageProcessor } from '@earendil-works/pi-durable/tools';
import {
  MISSING_LITEPARSE,
  NEEDS_PASSWORD,
  parsePages,
  type PdfReadOptions,
} from '../src/harness/pdf-read.ts';
import type { ToolRunner } from '../src/tools/runner.ts';
import { asAgentId, DEFAULT_SANDBOX_CONFIG } from '../src/tools/sandbox/contract.ts';
import { DEFAULT_NEEDS } from '../src/tools/types.ts';
import {
  createFakeSandboxManager,
  type FakeCommand,
  type FakeCommandContext,
} from './fakes/fake-sandbox-manager.ts';
import { long300, pageText, scanSource, text10 } from './fixtures/pdf/make-pdfs.ts';
import { tempDir } from './helpers.ts';
import { kinds, readOnce, textOf, type ReadArgs, type ReadRun } from './pdf-read-driver.ts';

const dir = tempDir();
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const enc = new TextEncoder();

// A 1x1 white PNG: what the fake `lit screenshot` writes for every page.
const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAG7buVgAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
);

// ----- the fake `lit` -----

type FakePage = { text: string; picture: boolean; ocr?: string };
/** OCR of the receipts as measured in: amounts right, some words lost. */
const OCR_LOST: Record<number, [string, string]> = {
  1: ['Coffee beans 250g', 'Coffee beans'],
  3: ['Masking tape', 'Masking'],
  4: ['Mints', ''],
};
const receipts: FakePage[] = scanSource().map((lines, i) => {
  let ocr = pageText(lines).replace(/\.{3,}/g, ' ');
  const lost = OCR_LOST[i + 1];
  if (lost) ocr = ocr.replace(lost[0], lost[1]);
  return { text: '', picture: true, ocr };
});
const DOCS: Record<string, FakePage[]> = {
  'text-10.pdf': text10().map((l) => ({ text: pageText(l), picture: false })),
  'long-300.pdf': long300().map((l) => ({ text: pageText(l), picture: false })),
  'scanned-5.pdf': receipts,
  'scanned-8.pdf': [...receipts, ...receipts.slice(0, 3)],
  'short-50.pdf': Array.from({ length: 50 }, (_, i) => ({
    text: `Short page ${String(i + 1)}. ${'Some words here. '.repeat(4)}`,
    picture: false,
  })),
  'mixed.pdf': [
    { text: 'A cover page with enough text to count as a text page for sure.', picture: false },
    receipts[0] ?? { text: '', picture: true },
    { text: '', picture: false }, // an empty page: no text, no picture
  ],
  'dense.pdf': [
    { text: 'x'.repeat(40 * 1024), picture: false },
    { text: 'The second page.'.repeat(5), picture: false },
  ],
};

const flag = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const pagesOf = (spec: string) =>
  spec.split(',').flatMap((p) => {
    const [a = 0, b = a] = p.split('-').map(Number);
    return Array.from({ length: b - a + 1 }, (_, i) => a + i);
  });
const failed = (stderr: string, code = 1) => [
  { type: 'stderr' as const, data: stderr },
  { type: 'exit' as const, code },
];

/** Every `lit` call, for assertions. */
const litCalls: string[][] = [];
const fakeLit: FakeCommand = async (args, c: FakeCommandContext) => {
  litCalls.push(args);
  const [sub, path = ''] = args;
  const name = path.split('/').at(-1) ?? '';
  if (name === 'slow.pdf') {
    await new Promise<void>((done) => c.signal.addEventListener('abort', () => done()));
    return [];
  }
  if (name === 'locked.pdf') return failed('Error: PDF error: the document is encrypted\n');
  const doc = DOCS[name];
  if (!doc) return failed('Error: PDF error: invalid PDF format\n');
  const want = pagesOf(flag(args, '--target-pages') ?? `1-${String(doc.length)}`);
  const out = flag(args, '-o') ?? '';
  if (sub === 'screenshot') {
    for (const n of want) {
      if (n > doc.length)
        return failed(
          `Error: page ${String(n)} out of range (document has ${String(doc.length)} pages)\n`,
        );
      await c.writeFile(`${out}/page_${String(n)}.png`, PNG);
    }
    return [];
  }
  const ocr = !args.includes('--no-ocr');
  if (ocr && flag(args, '--tessdata-path') === undefined)
    return failed('Error: OCR failed: error sending request for url (https://github.com/…)\n');
  const pages = want
    .filter((n) => n <= doc.length)
    .map((n) => {
      const p = doc[n - 1] ?? { text: '', picture: false };
      return {
        page: n,
        width: 595,
        height: 842,
        text: ocr && p.picture ? (p.ocr ?? '') : p.text,
        text_items: [],
        ...(args.includes('--complexity')
          ? { complexity: { full_page_image: p.picture, has_substantial_images: false } }
          : {}),
      };
    });
  await c.writeFile(out, enc.encode(JSON.stringify({ total_pages: doc.length, pages })));
  return [];
};

// ----- one read on a fresh fake sandbox -----

type Run = ReadRun & {
  argvs: string[][];
  prepared: ImageLimits[];
  files: (p: string) => Promise<boolean>;
  scratch: string;
};

let n = 0;
async function read(
  args: ReadArgs,
  opts: {
    vision?: boolean;
    files?: Record<string, Uint8Array>;
    lit?: boolean;
    pdf?: Partial<PdfReadOptions>;
    whileRunning?: (runner: ToolRunner, conversationId: string) => Promise<void>;
  } = {},
): Promise<Run> {
  n++;
  litCalls.length = 0;
  const agentId = asAgentId(`agent-${String(n)}`);
  const fake = createFakeSandboxManager({
    config: DEFAULT_SANDBOX_CONFIG,
    commands: opts.lit === false ? {} : { lit: fakeLit },
  });
  const argvs: string[][] = [];
  const ensure = fake.ensureRunning.bind(fake);
  fake.ensureRunning = async (id, needs) => {
    const h = await ensure(id, needs);
    return {
      ...h,
      exec: (req) => {
        argvs.push(req.argv);
        return h.exec(req);
      },
    };
  };
  const box = await fake.ensureRunning(agentId, DEFAULT_NEEDS);
  for (const [p, data] of Object.entries(opts.files ?? {})) await box.writeFile(p, data);
  argvs.length = 0;
  const prepared: ImageLimits[] = [];
  const images: ImageProcessor = {
    prepare: (bytes, mimeType, limits) => {
      prepared.push(limits);
      return Promise.resolve({ data: Buffer.from(bytes).toString('base64'), mimeType });
    },
  };
  const r = await readOnce({
    sandboxes: fake,
    agentId,
    dir,
    id: String(n),
    args,
    images: () => Promise.resolve(images),
    ...(opts.vision === undefined ? {} : { vision: opts.vision }),
    ...(opts.pdf ? { pdf: opts.pdf } : {}),
    ...(opts.whileRunning ? { whileRunning: opts.whileRunning } : {}),
  });
  return {
    ...r,
    argvs,
    prepared,
    scratch: `/tmp/alexagent-read/${r.callId}`,
    files: async (p) => {
      const h = await fake.ensureRunning(agentId, DEFAULT_NEEDS);
      for await (const ev of h.exec({ argv: ['test', '-e', p], timeoutMs: 1000 }))
        if (ev.type === 'exit') return ev.code === 0;
      return true;
    },
  };
}

const PDF = (name: string) => ({
  [`/home/alex/${name}`]: enc.encode(`%PDF-1.4 made-up ${name}\n`),
});
const litArgv = (r: Run) => r.argvs.filter((a) => a[0] === 'lit');

// ----- tests -----

test('a 10-page PDF comes back as text with page markers; the "Part II" divider stays text', async () => {
  const r = await read({ path: 'text-10.pdf' }, { files: PDF('text-10.pdf') });
  expect(r.isError).toBe(false);
  expect(kinds(r)).toEqual(['text']);
  const text = textOf(r);
  for (let p = 1; p <= 10; p++) expect(text).toContain(`--- Page ${String(p)} of 10 ---`);
  expect(text).toContain('--- Page 6 of 10 ---\nPart II');
  expect(text).toContain('The Customer pays 1,240.50');
  expect(text).not.toContain('[');
  expect(r.details.pi?.pdf).toEqual({
    totalPages: 10,
    textPages: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    picturePages: [],
    ocrPages: [],
    notes: [],
  });
  expect(r.details.details.command).toBe('read text-10.pdf');
  expect(r.reports).toEqual([]); // the result matches the replaced structuredOutputSchema
});

test('every step is an argv array in the sandbox, never a shell; the scratch folder is removed', async () => {
  const r = await read({ path: '~/scanned-5.pdf' }, { files: PDF('scanned-5.pdf') });
  const scratch = r.scratch;
  expect(r.argvs).toEqual([
    ['head', '-c', '5', '--', '/home/alex/scanned-5.pdf'],
    ['stat', '-c', '%s', '--', '/home/alex/scanned-5.pdf'],
    ['mkdir', '-p', '--', scratch],
    [
      'lit',
      'parse',
      '/home/alex/scanned-5.pdf',
      '--format',
      'json',
      '--target-pages',
      '1-20',
      '--max-pages',
      '2000',
      '--no-ocr',
      '--image-mode',
      'off',
      '--complexity',
      '-q',
      '-o',
      `${scratch}/parse.json`,
    ],
    [
      'lit',
      'screenshot',
      '/home/alex/scanned-5.pdf',
      '--target-pages',
      '1-5',
      '--dpi',
      '150',
      '-o',
      scratch,
    ],
    ['rm', '-rf', '--', scratch],
  ]);
  expect(r.argvs.some((a) => ['sh', 'bash'].includes(a[0] ?? ''))).toBe(false);
  expect(await r.files(scratch)).toBe(false);
  expect(r.processes).toBe(0); // the tool_processes row is gone once the step ends
});

test('scanned pages come back as pictures, 5 in one result, through the image processor', async () => {
  const r = await read({ path: '/home/alex/scanned-5.pdf' }, { files: PDF('scanned-5.pdf') });
  expect(kinds(r)).toEqual(['text', 'image', 'image', 'image', 'image', 'image']);
  expect(r.content[1]).toMatchObject({
    mimeType: 'image/png',
    data: Buffer.from(PNG).toString('base64'),
  });
  expect(textOf(r)).toContain('--- Page 1 of 5 (scanned: picture 1 below) ---');
  expect(textOf(r)).toContain('--- Page 5 of 5 (scanned: picture 5 below) ---');
  // The model's own limits (its catalog entry), as Pi's `read` uses them.
  expect(r.prepared).toEqual(
    Array(5).fill({ maxWidth: 1500, maxHeight: 1600, maxBytes: 999_999 }) as ImageLimits[],
  );
  expect(r.details.pi?.pdf.picturePages).toEqual([1, 2, 3, 4, 5]);
  expect(r.reports).toEqual([]);
});

test('a mixed PDF: text, one picture, and an empty page that is neither', async () => {
  const r = await read({ path: 'mixed.pdf' }, { files: PDF('mixed.pdf') });
  expect(kinds(r)).toEqual(['text', 'image']);
  expect(textOf(r)).toBe(
    '--- Page 1 of 3 ---\nA cover page with enough text to count as a text page for sure.\n\n' +
      '--- Page 2 of 3 (scanned: picture 1 below) ---\n\n' +
      '--- Page 3 of 3 ---\n(no text on this page)',
  );
  expect(litArgv(r)[1]).toContain('2'); // only the scanned page is drawn
});

test('more than 5 scanned pages: 5 pictures, and a note naming the next range', async () => {
  const r = await read({ path: 'scanned-8.pdf', pages: '1-8' }, { files: PDF('scanned-8.pdf') });
  expect(kinds(r).filter((k) => k === 'image')).toHaveLength(5);
  expect(textOf(r)).toContain(
    '[Stopped at the limit of 5 scanned pages per read. Ask for pages "6-8" next.]',
  );
  expect(textOf(r)).not.toContain('Page 6 of 8');
});

test('no `pages` on a long PDF: whole pages up to 32 KB, then a note with the page count', async () => {
  const r = await read({ path: 'long-300.pdf' }, { files: PDF('long-300.pdf') });
  const text = textOf(r);
  const shown = r.details.pi?.pdf.textPages ?? [];
  // these pages hold about 2,100 characters, so the 32 KB limit comes before 20 pages.
  expect(shown.length).toBeGreaterThan(10);
  expect(shown.length).toBeLessThan(20);
  expect(shown).toEqual(Array.from({ length: shown.length }, (_, i) => i + 1));
  const next = shown.length + 1;
  expect(text).toContain(
    `[This PDF has 300 pages; this read stopped at the limit of 32 KB of text per read. Ask for more with \`pages\`, e.g. "${String(next)}-${String(next + 19)}".]`,
  );
  // Whole pages only: the last page shown ends with its footer.
  expect(text).toContain(`Page ${String(shown.length)} of 300\n\n[`);
  expect(enc.encode(text.slice(0, text.indexOf('\n\n['))).length).toBeLessThan(32 * 1024 + 2000);
});

test('`pages` picks pages: one page, a list, and the 20-page cap with the next range', async () => {
  const one = await read({ path: 'long-300.pdf', pages: '147' }, { files: PDF('long-300.pdf') });
  expect(textOf(one)).toContain('--- Page 147 of 300 ---');
  expect(textOf(one)).toContain('Marker: the refund window for page 147 is exactly 21 days.');
  expect(one.details.details.command).toBe('read long-300.pdf (pages 147)');

  const list = await read(
    { path: 'long-300.pdf', pages: '10-12,40' },
    { files: PDF('long-300.pdf') },
  );
  expect(list.details.pi?.pdf.textPages).toEqual([10, 11, 12, 40]);
  expect(litArgv(list)[0]).toContain('10-12,40');

  const capped = await read(
    { path: 'short-50.pdf', pages: '1-40' },
    { files: PDF('short-50.pdf') },
  );
  expect(capped.details.pi?.pdf.textPages).toHaveLength(20);
  expect(textOf(capped)).toContain(
    '[Stopped at the limit of 20 pages per read. Ask for pages "21-40" next.]',
  );
  const all = await read({ path: 'short-50.pdf' }, { files: PDF('short-50.pdf') });
  expect(textOf(all)).toContain(
    '[This PDF has 50 pages; this read stopped at the limit of 20 pages per read. Ask for more with `pages`, e.g. "21-40".]',
  );
});

test('one page over 32 KB: its start, cut, with notes', async () => {
  const r = await read({ path: 'dense.pdf' }, { files: PDF('dense.pdf') });
  const text = textOf(r);
  expect(text).toContain('[Page 1 is longer than 32 KB, so only its start is shown.]');
  expect(text).toContain('Ask for more with `pages`, e.g. "2".');
  expect(text).not.toContain('The second page.');
});

test('pages past the end, none that exist, a bad page list, and offset/limit', async () => {
  const past = await read(
    { path: 'long-300.pdf', pages: '299-305' },
    { files: PDF('long-300.pdf') },
  );
  expect(past.details.pi?.pdf.textPages).toEqual([299, 300]);
  expect(textOf(past)).toContain("[This PDF has 300 pages; pages after 300 don't exist.]");

  const none = await read(
    { path: 'long-300.pdf', pages: '400-410' },
    { files: PDF('long-300.pdf') },
  );
  expect(none.isError).toBe(true);
  expect(textOf(none)).toBe('This PDF has 300 pages; none of the pages asked for exist.');

  const bad = await read({ path: 'text-10.pdf', pages: 'the end' }, { files: PDF('text-10.pdf') });
  expect(bad.isError).toBe(true);
  expect(textOf(bad)).toContain(`"the end" isn't a page list.`);
  expect(litArgv(bad)).toEqual([]);

  const ol = await read(
    { path: 'text-10.pdf', offset: 5, limit: 3 },
    { files: PDF('text-10.pdf') },
  );
  expect(textOf(ol)).toContain(
    '[`offset` and `limit` apply only to text files; for a PDF, use `pages`.]',
  );
});

test('a model without pictures: scanned pages are read by OCR with the offline data, with a note', async () => {
  const r = await read({ path: 'scanned-5.pdf' }, { files: PDF('scanned-5.pdf'), vision: false });
  expect(kinds(r)).toEqual(['text']);
  const ocr = litArgv(r)[1] ?? [];
  expect(ocr).toContain('--tessdata-path');
  expect(ocr[ocr.indexOf('--tessdata-path') + 1]).toBe('/usr/share/tesseract-ocr/5/tessdata');
  expect(ocr).not.toContain('--no-ocr');
  expect(litArgv(r).some((a) => a[0] === 'lit' && a[1] === 'screenshot')).toBe(false);
  const text = textOf(r);
  expect(text).toContain('--- Page 1 of 5 (scanned; text read by OCR) ---\nCorner Bakery');
  expect(text).toContain('TOTAL   EUR 18.40');
  expect(text).toContain(
    "[The current model can't see pictures, so the scanned page(s) 1-5 were read with OCR (text recognition), which can miss or change words.]",
  );
  expect(r.details.pi?.pdf.ocrPages).toEqual([1, 2, 3, 4, 5]);
});

test('detection is by content: a PDF without .pdf is a PDF; a .pdf of plain text is text', async () => {
  const renamed = await read(
    { path: 'statement' },
    {
      files: {
        '/home/alex/statement': Uint8Array.from(PDF('text-10.pdf')['/home/alex/text-10.pdf'] ?? []),
      },
    },
  );
  // The fake's `lit` doesn't know the name, as LiteParse wouldn't know a damaged file.
  expect(litArgv(renamed)).toHaveLength(1);

  const plain = await read(
    { path: 'notes.pdf' },
    { files: { '/home/alex/notes.pdf': enc.encode('just some notes\n') } },
  );
  expect(plain.isError).toBe(false);
  expect(textOf(plain)).toContain('just some notes');
  expect(litArgv(plain)).toEqual([]);
});

test('§7 errors as plain results: missing LiteParse, a password, a damaged PDF, too large, too slow', async () => {
  const missing = await read({ path: 'text-10.pdf' }, { files: PDF('text-10.pdf'), lit: false });
  expect(missing.isError).toBe(true);
  expect(textOf(missing)).toBe(MISSING_LITEPARSE);

  const locked = await read({ path: 'locked.pdf' }, { files: PDF('locked.pdf') });
  expect(textOf(locked)).toBe(NEEDS_PASSWORD);

  const damaged = await read({ path: 'damaged.pdf' }, { files: PDF('damaged.pdf') });
  expect(textOf(damaged)).toBe("LiteParse couldn't read this PDF: PDF error: invalid PDF format");

  const big = await read(
    { path: 'text-10.pdf' },
    { files: PDF('text-10.pdf'), pdf: { maxPdfBytes: 10 } },
  );
  expect(textOf(big)).toContain('larger than the');
  expect(litArgv(big)).toEqual([]);

  const slow = await read(
    { path: 'slow.pdf' },
    { files: PDF('slow.pdf'), pdf: { execTimeoutMs: 200 } },
  );
  expect(slow.isError).toBe(true);
  expect(textOf(slow)).toBe('Reading this PDF took longer than 0.2 s (text), so it was stopped.');
  expect(slow.argvs.at(-1)).toEqual(['rm', '-rf', '--', slow.scratch]);
});

test('Stop cuts off a running PDF read, as for any command', async () => {
  const r = await read(
    { path: 'slow.pdf' },
    {
      files: PDF('slow.pdf'),
      whileRunning: async (runner, id) => {
        while (!litCalls.length) await new Promise((res) => setTimeout(res, 10));
        await runner.stopAll(id, 'user');
      },
    },
  );
  expect(r.isError).toBe(true);
  expect(textOf(r)).toMatch(/stopped/i);
  expect(r.processes).toBe(0);
});

test('parsePages', () => {
  expect(parsePages('3')).toEqual([[3, 3]]);
  expect(parsePages('10-12, 40,11')).toEqual([
    [10, 12],
    [40, 40],
  ]);
  expect(parsePages('1-5,6-8')).toEqual([[1, 8]]);
  for (const bad of ['', '0', '5-3', 'a', '1-', '-2', '1;2'])
    expect(parsePages(bad)).toBeUndefined();
});
