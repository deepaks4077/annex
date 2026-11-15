/**
 * PDF reading through `read`. The `read` wrapper in tool-bridge.ts
 * calls `isPdf` first; for a PDF it answers the call here instead of Pi's `read`.
 *
 * Every step runs inside the agent's sandbox through the ToolRunner's step (so `tool_processes`, Stop
 * and the abort signal apply as for any command), always as an argv array, never through a shell:
 * 1. `head -c 5` and `stat`: is it a PDF (by content), and is it small enough.
 * 2. `lit parse … --format json --no-ocr --complexity`: the text of each page, the page count, and
 *    whether a page is a full-page picture.
 * 3. Scanned pages: `lit screenshot` for page pictures (through Photon, to fit the model's limits), or
 *    OCR with `lit parse` when the model can't take pictures.
 * 4. `rm -rf /tmp/alexagent-read/<toolCallId>`: the guest's own scratch folder.
 * The PDF itself never comes to the host: only LiteParse's JSON, the page pictures and the text do.
 */
import type { ToolExecutionResult } from '@earendil-works/pi-durable';
import type { ImageLimits, ImageProcessor } from '@earendil-works/pi-durable/tools';
import type { SandboxStep } from '../tools/runner.ts';
import { TESSDATA_PATH } from '../tools/sandbox/image.ts';

/** DR-Q2, DR-Q3 (owner, 2026-11-12). */
export const PDF_READ_DEFAULTS = {
  /** Pages per read (DR-Q3). */
  maxPages: 20,
  /** Text per read, cut at the end of a whole page (DR-Q3). */
  maxTextBytes: 32 * 1024,
  /** Page pictures (or OCR'd scanned pages) per read (DR-Q3). */
  maxPictures: 5,
  /** A page with fewer characters than this, and a full-page picture on it, is scanned (DR-Q2). */
  minTextCharsPerPage: 40,
  /** Each command in the sandbox [assumption, ]. */
  execTimeoutMs: 60_000,
  /** `pdfMaxBytes` [assumption, ]. */
  maxPdfBytes: 500 * 1024 * 1024,
  dpi: 150,
  /** Tesseract's English data in the image (Debian's `tesseract-ocr-eng`). */
  tessdataPath: TESSDATA_PATH,
};
export type PdfReadOptions = typeof PDF_READ_DEFAULTS;

/** What the model is told, added to Pi's `read` description. */
export const PDF_DESCRIPTION =
  'Also reads PDFs. Pages with text come back as text with `--- Page N of M ---` markers; scanned ' +
  'pages come back as pictures. A PDF longer than 20 pages needs `pages`; at most 20 pages or 32 KB ' +
  'of text, and 5 page pictures, per call.';

export const PAGES_PARAMETER = {
  type: 'string',
  description:
    'PDFs only: which pages to read, e.g. "3", "1-5" or "10-12,40". Without it, a PDF is read from page 1.',
};

/** What a PDF read gives programs (code mode), replacing Pi's "text or one image". */
export const PDF_STRUCTURED_OUTPUT = {
  type: 'object',
  properties: {
    text: { type: 'string' },
    totalPages: { type: 'number' },
    textPages: { type: 'array', items: { type: 'number' } },
    picturePages: { type: 'array', items: { type: 'number' } },
    ocrPages: { type: 'array', items: { type: 'number' } },
  },
  required: ['text', 'totalPages', 'textPages', 'picturePages', 'ocrPages'],
};

/** Shown on the step card (in `details.pi`). */
export type PdfDetails = {
  pdf: {
    totalPages: number;
    textPages: number[];
    picturePages: number[];
    ocrPages: number[];
    notes: string[];
  };
};

export const MISSING_LITEPARSE = "PDF reading isn't available in this sandbox.";
export const NEEDS_PASSWORD = 'This PDF needs a password. Ask the user.';

/** The guest's scratch folder for one call. Never a granted folder. */
export function scratchDir(toolCallId: string): string {
  return `/tmp/alexagent-read/${toolCallId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

// ----- page ranges -----

type Range = [number, number];

/** "3", "1-5", "10-12,40" → sorted, merged ranges; undefined when it isn't a page list. */
export function parsePages(spec: string): Range[] | undefined {
  const parts = spec.split(',').map((p) => p.trim());
  const ranges: Range[] = [];
  for (const p of parts) {
    const m = /^(\d{1,7})(?:\s*-\s*(\d{1,7}))?$/.exec(p);
    if (!m) return undefined;
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (a < 1 || b < a) return undefined;
    ranges.push([a, b]);
  }
  ranges.sort((x, y) => x[0] - y[0]);
  const merged: Range[] = [];
  for (const r of ranges) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  return merged;
}

/** The first `n` pages of `ranges`. */
function firstPages(ranges: Range[], n: number): number[] {
  const out: number[] = [];
  for (const [a, b] of ranges) for (let p = a; p <= b && out.length < n; p++) out.push(p);
  return out;
}

/** "1-3,7": the compact form of sorted page numbers. */
export function formatPages(pages: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < pages.length;) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === (pages[j] ?? 0) + 1) j++;
    out.push(i === j ? String(pages[i]) : `${String(pages[i])}-${String(pages[j])}`);
    i = j + 1;
  }
  return out.join(',');
}

/** The part of `ranges` from page `from` on, clipped at `total`, as a `pages` value. */
function restOf(ranges: Range[], from: number, total: number): string {
  const rest: string[] = [];
  for (const [a, b] of ranges) {
    const s = Math.max(a, from);
    const e = Math.min(b, total);
    if (s <= e) rest.push(s === e ? String(s) : `${String(s)}-${String(e)}`);
  }
  return rest.join(',');
}

// ----- running commands in the sandbox -----

type Ran = { code: number | null; signal?: string; stdout: string; stderr: string };
const KEEP = 16 * 1024;

async function run(box: SandboxStep, argv: string[], timeoutMs: number): Promise<Ran> {
  let stdout = '';
  let stderr = '';
  let exit: Ran = { code: null, stdout: '', stderr: '' };
  for await (const ev of box.exec(argv, { timeoutMs })) {
    if (ev.type === 'stdout') stdout = (stdout + ev.data).slice(0, KEEP);
    else if (ev.type === 'stderr') stderr = (stderr + ev.data).slice(0, KEEP);
    else exit = { code: ev.code, ...(ev.signal ? { signal: ev.signal } : {}), stdout, stderr };
  }
  return { ...exit, stdout, stderr };
}

/** A plain result the model reads, not an exception. */
class PdfProblem extends Error {}

function check(ran: Ran, what: string, opts: PdfReadOptions): Ran {
  if (ran.signal === 'timeout')
    throw new PdfProblem(
      `Reading this PDF took longer than ${String(opts.execTimeoutMs / 1000)} s (${what}), so it was stopped.`,
    );
  if (ran.signal) throw new PdfProblem('The step was stopped.');
  if (ran.code === 127 || /lit: (?:command )?not found|executable file not found/i.test(ran.stderr))
    throw new PdfProblem(MISSING_LITEPARSE);
  if (ran.code !== 0) {
    const said = ran.stderr.trim() || ran.stdout.trim();
    if (/password|encrypt/i.test(said)) throw new PdfProblem(NEEDS_PASSWORD);
    const line = said.split('\n').find((l) => l.trim()) ?? `exit code ${String(ran.code)}`;
    throw new PdfProblem(`LiteParse couldn't read this PDF: ${line.replace(/^Error:\s*/, '')}`);
  }
  return ran;
}

/** The file starts with `%PDF-` (content, not the name; step 1). False for a missing file or folder. */
export async function isPdf(box: SandboxStep, path: string): Promise<boolean> {
  const ran = await run(box, ['head', '-c', '5', '--', path], PDF_READ_DEFAULTS.execTimeoutMs);
  return ran.code === 0 && ran.stdout === '%PDF-';
}

// ----- LiteParse's JSON -----

type LitPage = {
  page: number;
  text: string;
  complexity?: { full_page_image?: boolean; has_substantial_images?: boolean };
};
type LitDoc = { total_pages: number; pages: LitPage[] };

function parseLit(bytes: Uint8Array): LitDoc {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new PdfProblem("LiteParse's output couldn't be read.");
  }
  const doc = raw as Partial<LitDoc>;
  if (typeof doc.total_pages !== 'number' || !Array.isArray(doc.pages))
    throw new PdfProblem("LiteParse's output couldn't be read.");
  return {
    total_pages: doc.total_pages,
    pages: doc.pages
      .filter((p) => typeof p.page === 'number')
      .map((p) => ({ ...p, text: typeof p.text === 'string' ? p.text : '' })),
  };
}

// ----- the read -----

export type PdfReadArgs = { path: string; pages?: unknown; offset?: unknown; limit?: unknown };
export type PdfReadEnv = {
  toolCallId: string;
  /** Whether the conversation's model takes pictures, and its limits (as Pi's `read` works it out). */
  vision: boolean;
  imageLimits: ImageLimits;
  images: () => Promise<ImageProcessor>;
  options?: Partial<PdfReadOptions>;
};

const enc = new TextEncoder();
const bytesOf = (s: string) => enc.encode(s).length;

/** Answers a `read` of a PDF at guest path `path` (already absolute). */
export async function readPdf(
  box: SandboxStep,
  path: string,
  args: PdfReadArgs,
  env: PdfReadEnv,
): Promise<ToolExecutionResult> {
  const opts = { ...PDF_READ_DEFAULTS, ...env.options };
  const dir = scratchDir(env.toolCallId);
  try {
    return await readPdfIn(box, path, args, env, opts, dir);
  } catch (error) {
    if (box.signal.aborted) throw error;
    if (!(error instanceof PdfProblem)) throw error;
    return { isError: true, output: [{ type: 'text', text: error.message }] };
  } finally {
    // The guest's own scratch; after a stop the command is cut off too, and /tmp goes with the VM.
    if (!box.signal.aborted)
      await run(box, ['rm', '-rf', '--', dir], opts.execTimeoutMs).catch(() => undefined);
  }
}

async function readPdfIn(
  box: SandboxStep,
  path: string,
  args: PdfReadArgs,
  env: PdfReadEnv,
  opts: PdfReadOptions,
  dir: string,
): Promise<ToolExecutionResult> {
  const notes: string[] = [];
  const t = opts.execTimeoutMs;

  // Which pages were asked for.
  let ranges: Range[];
  const defaulted = args.pages === undefined || args.pages === null || args.pages === '';
  if (defaulted) ranges = [[1, Infinity]];
  else {
    const parsed = typeof args.pages === 'string' ? parsePages(args.pages) : undefined;
    if (!parsed)
      throw new PdfProblem(
        `"${String(args.pages)}" isn't a page list. Use page numbers and ranges, e.g. "3", "1-5" or "10-12,40".`,
      );
    ranges = parsed;
  }
  if (args.offset !== undefined || args.limit !== undefined)
    notes.push('`offset` and `limit` apply only to text files; for a PDF, use `pages`.');

  const size = check(await run(box, ['stat', '-c', '%s', '--', path], t), 'size', opts);
  const bytes = Number(size.stdout.trim());
  if (bytes > opts.maxPdfBytes)
    throw new PdfProblem(
      `This PDF is ${String(Math.round(bytes / 1024 / 1024))} MB, larger than the ${String(opts.maxPdfBytes / 1024 / 1024)} MB limit for reading.`,
    );

  // At most maxPages pages are parsed; LiteParse drops the ones past the end.
  const wanted = firstPages(ranges, opts.maxPages);
  check(await run(box, ['mkdir', '-p', '--', dir], t), 'scratch folder', opts);
  const json = `${dir}/parse.json`;
  check(
    await run(
      box,
      [
        'lit',
        'parse',
        path,
        '--format',
        'json',
        '--target-pages',
        formatPages(wanted),
        '--max-pages',
        '2000',
        '--no-ocr',
        '--image-mode',
        'off',
        '--complexity',
        '-q',
        '-o',
        json,
      ],
      t,
    ),
    'text',
    opts,
  );
  const doc = parseLit(await box.readFile(json));
  const total = doc.total_pages;
  const byNumber = new Map(doc.pages.map((p) => [p.page, p]));
  const existing = wanted.filter((p) => p <= total && byNumber.has(p));
  if (existing.length === 0)
    throw new PdfProblem(
      `This PDF has ${String(total)} page${total === 1 ? '' : 's'}; none of the pages asked for exist.`,
    );
  const missing = wanted.filter((p) => p <= total && !byNumber.has(p));
  if (missing.length) notes.push(`LiteParse returned nothing for page(s) ${formatPages(missing)}.`);

  const scanned = (p: LitPage) =>
    p.text.trim().length < opts.minTextCharsPerPage &&
    (p.complexity?.full_page_image === true || p.complexity?.has_substantial_images === true);

  // Whole pages, up to the first limit reached.
  type Planned = { page: LitPage; scan: boolean; text: string };
  const plan: Planned[] = [];
  let textBytes = 0;
  let pictures = 0;
  let stoppedAt: { page: number; why: string } | undefined;
  for (const n of existing) {
    const page = byNumber.get(n);
    if (!page) continue;
    if (scanned(page)) {
      if (pictures >= opts.maxPictures) {
        stoppedAt = { page: n, why: `${String(opts.maxPictures)} scanned pages` };
        break;
      }
      pictures++;
      plan.push({ page, scan: true, text: '' });
      continue;
    }
    const text = page.text.trim();
    const size = bytesOf(text);
    if (textBytes + size > opts.maxTextBytes) {
      if (plan.length === 0) {
        // One page over the limit on its own: its start, so the read always moves on.
        plan.push({ page, scan: false, text: cutBytes(text, opts.maxTextBytes) });
        notes.push(
          `Page ${String(n)} is longer than ${String(opts.maxTextBytes / 1024)} KB, so only its start is shown.`,
        );
        const next = existing[existing.indexOf(n) + 1];
        if (next !== undefined)
          stoppedAt = { page: next, why: `${String(opts.maxTextBytes / 1024)} KB of text` };
        break;
      }
      stoppedAt = { page: n, why: `${String(opts.maxTextBytes / 1024)} KB of text` };
      break;
    }
    textBytes += size;
    plan.push({ page, scan: false, text });
  }

  // Scanned pages: pictures, or OCR when the model can't take pictures.
  const scans = plan.filter((p) => p.scan).map((p) => p.page.page);
  const picturePages: number[] = [];
  const ocrPages: number[] = [];
  const images: { type: 'image'; data: string; mimeType: string }[] = [];
  if (scans.length && env.vision) {
    check(
      await run(
        box,
        [
          'lit',
          'screenshot',
          path,
          '--target-pages',
          formatPages(scans),
          '--dpi',
          String(opts.dpi),
          '-o',
          dir,
        ],
        t,
      ),
      'page pictures',
      opts,
    );
    const photon = await env.images();
    for (const n of scans) {
      const png = await box.readFile(`${dir}/page_${String(n)}.png`);
      const prepared = await photon.prepare(png, 'image/png', env.imageLimits);
      if (!prepared) {
        notes.push(`The picture of page ${String(n)} couldn't be prepared for the model.`);
        continue;
      }
      images.push({ type: 'image', data: prepared.data, mimeType: prepared.mimeType });
      picturePages.push(n);
    }
  } else if (scans.length) {
    const ocrJson = `${dir}/ocr.json`;
    check(
      await run(
        box,
        [
          'lit',
          'parse',
          path,
          '--format',
          'json',
          '--target-pages',
          formatPages(scans),
          '--image-mode',
          'off',
          '--tessdata-path',
          opts.tessdataPath,
          '-q',
          '-o',
          ocrJson,
        ],
        t,
      ),
      'OCR',
      opts,
    );
    const ocr = new Map(parseLit(await box.readFile(ocrJson)).pages.map((p) => [p.page, p.text]));
    for (const p of plan)
      if (p.scan) {
        p.text = (ocr.get(p.page.page) ?? '').trim();
        ocrPages.push(p.page.page);
      }
    notes.push(
      `The current model can't see pictures, so the scanned page(s) ${formatPages(ocrPages)} were read with OCR (text recognition), which can miss or change words.`,
    );
  }

  // The text part: page markers, then the notes.
  const of = `of ${String(total)}`;
  let text = '';
  for (const p of plan) {
    const n = String(p.page.page);
    if (p.scan && picturePages.includes(p.page.page))
      text += `--- Page ${n} ${of} (scanned: picture ${String(picturePages.indexOf(p.page.page) + 1)} below) ---\n\n`;
    else if (p.scan && ocrPages.includes(p.page.page))
      text += `--- Page ${n} ${of} (scanned; text read by OCR) ---\n${p.text || '(OCR found no text)'}\n\n`;
    else if (p.scan) text += `--- Page ${n} ${of} (scanned; no picture) ---\n\n`;
    else text += `--- Page ${n} ${of} ---\n${p.text || '(no text on this page)'}\n\n`;
  }
  // What to ask for next. Without `pages`, the next 20 pages; with it, the rest of the asked range.
  const nextFrom =
    stoppedAt?.page ?? (wanted.length === opts.maxPages ? (wanted.at(-1) ?? 0) + 1 : undefined);
  const lastAsked = Math.min(ranges.at(-1)?.[1] ?? total, total);
  if (nextFrom !== undefined && nextFrom <= lastAsked) {
    const next = defaulted
      ? restOf([[nextFrom, nextFrom + opts.maxPages - 1]], nextFrom, total)
      : restOf(ranges, nextFrom, total);
    const limit = stoppedAt?.why ?? `${String(opts.maxPages)} pages`;
    if (defaulted)
      notes.push(
        `This PDF has ${String(total)} pages; this read stopped at the limit of ${limit} per read. Ask for more with \`pages\`, e.g. "${next}".`,
      );
    else notes.push(`Stopped at the limit of ${limit} per read. Ask for pages "${next}" next.`);
  }
  const past = ranges.some(([, b]) => b > total && b !== Infinity);
  if (past)
    notes.push(`This PDF has ${String(total)} pages; pages after ${String(total)} don't exist.`);
  if (notes.length) text += notes.map((n) => `[${n}]`).join('\n');

  const textPages = plan.filter((p) => !p.scan).map((p) => p.page.page);
  const details: PdfDetails = {
    pdf: { totalPages: total, textPages, picturePages, ocrPages, notes },
  };
  return {
    output: [{ type: 'text', text: text.trimEnd() }, ...images],
    structuredOutput: {
      text: text.trimEnd(),
      totalPages: total,
      textPages,
      picturePages,
      ocrPages,
    },
    details,
  };
}

/** The start of `text`, at most `max` bytes of UTF-8, cut at a character. */
function cutBytes(text: string, max: number): string {
  let out = '';
  let used = 0;
  for (const ch of text) {
    const b = bytesOf(ch);
    if (used + b > max) break;
    out += ch;
    used += b;
  }
  return out;
}
