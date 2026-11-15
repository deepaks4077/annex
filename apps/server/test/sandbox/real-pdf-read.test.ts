/**
 * Real-VM check of PDF reading on the sandbox image with LiteParse
 * and Debian's Tesseract English data (the pinned image). Opt-in: ALEXAGENT_REAL_VM=1. Skips
 * otherwise. The image's own tools are checked in real-pdf.test.ts; this file checks `read`.
 *
 * The fixture PDFs (test/fixtures/pdf/; long-300.pdf is made here by the fixture script) are mounted
 * read-only at /work/pdf. The sandbox has no network. The model is scripted (D20); the page pictures
 * go through Pi's real Photon.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
  type SandboxNeeds,
} from '../../src/tools/sandbox/contract.ts';
import {
  createRealSandboxManager,
  lockedForbiddenMounts,
  type RealSandboxManager,
} from '../../src/tools/sandbox/manager.ts';
import { long300, textPdf } from '../fixtures/pdf/make-pdfs.ts';
import { kinds, readOnce, textOf, type ReadArgs } from '../pdf-read-driver.ts';
import { devBaseImage, devSmolvmCli, realVmDirs, realVmEnabled, removeAllVms } from './real-vm.ts';

const FIXTURES = join(import.meta.dir, '..', 'fixtures', 'pdf');
const measure = (what: string, value: number | string) => {
  console.log(`[measure] ${what}: ${String(value)}`);
};

if (!realVmEnabled()) {
  test.skip('real-VM PDF reading (set ALEXAGENT_REAL_VM=1)', () => undefined);
} else {
  describe('real VM: PDF reading through read', () => {
    let dirs: Awaited<ReturnType<typeof realVmDirs>>;
    let manager: RealSandboxManager;
    let pdfDir: string;
    let dbDir: string;
    const agentId = asAgentId(crypto.randomUUID());
    let needs: SandboxNeeds;
    let n = 0;

    beforeAll(async () => {
      dirs = await realVmDirs();
      pdfDir = await dirs.newDataDir();
      dbDir = await dirs.newDataDir();
      for (const f of ['text-10.pdf', 'scanned-5.pdf'])
        copyFileSync(join(FIXTURES, f), join(pdfDir, f));
      writeFileSync(join(pdfDir, 'long-300.pdf'), textPdf(long300()));
      writeFileSync(join(pdfDir, 'notes.pdf'), 'plain text, not a PDF\n');
      writeFileSync(join(pdfDir, 'damaged.pdf'), '%PDF-1.4\nthis is not really a PDF\n');
      needs = {
        network: { allow: [] },
        mounts: [{ hostPath: pdfDir, guestPath: '/work/pdf', readOnly: true }],
      };
      manager = await createRealSandboxManager(
        {
          config: DEFAULT_SANDBOX_CONFIG,
          dataDir: await dirs.newDataDir(),
          runtimeDir: dirs.runtimeDir,
          forbiddenMounts: lockedForbiddenMounts(),
        },
        { cliPath: devSmolvmCli(), baseImage: devBaseImage() },
      );
      measure('image', devBaseImage().path);
    }, 300_000);

    afterAll(async () => {
      await manager.close({ drainMs: 0 });
      await removeAllVms(manager.runtime);
      await dirs.remove();
    }, 120_000);

    const read = async (args: ReadArgs, vision = true) => {
      const started = performance.now();
      const r = await readOnce({
        sandboxes: manager,
        agentId,
        needs,
        dir: dbDir,
        id: String(++n),
        args,
        vision,
      });
      measure(
        `read ${JSON.stringify(args)}${vision ? '' : ' (no pictures)'}`,
        `${String(Math.round(performance.now() - started))} ms`,
      );
      return r;
    };

    /** The guest's scratch folders left over (there should be none). */
    const scratchLeft = async () => {
      const h = await manager.ensureRunning(agentId, needs);
      let out = '';
      for await (const ev of h.exec({
        argv: ['find', '/tmp/alexagent-read', '-mindepth', '1'],
        timeoutMs: 10_000,
      }))
        if (ev.type === 'stdout') out += ev.data;
      return out.trim();
    };

    test('the image has lit and the OCR data', async () => {
      const h = await manager.ensureRunning(agentId, needs);
      let out = '';
      for await (const ev of h.exec({
        argv: ['sh', '-c', 'lit --version; ls /usr/share/tesseract-ocr/5/tessdata/eng.traineddata'],
        timeoutMs: 30_000,
      }))
        if (ev.type === 'stdout') out += ev.data;
      measure('lit and tessdata', out.trim().replace(/\n/g, ' | '));
      expect(out).toContain('eng.traineddata');
    }, 120_000);

    test('text-10.pdf: 10 text pages, the "Part II" divider stays text', async () => {
      const r = await read({ path: '/work/pdf/text-10.pdf' });
      expect(r.isError).toBe(false);
      expect(kinds(r)).toEqual(['text']);
      expect(textOf(r)).toContain('The Customer pays 1,240.50');
      expect(textOf(r)).toContain('--- Page 6 of 10 ---\nPart II');
      expect(r.details.pi?.pdf.textPages).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(r.reports).toEqual([]);
      expect(r.processes).toBe(0);
      expect(await scratchLeft()).toBe('');
    }, 120_000);

    test('scanned-5.pdf: 5 page pictures in one result, through Photon', async () => {
      const r = await read({ path: '/work/pdf/scanned-5.pdf' });
      expect(kinds(r)).toEqual(['text', 'image', 'image', 'image', 'image', 'image']);
      const sizes = r.content.filter((c) => c.type === 'image').map((c) => c.data?.length ?? 0);
      measure('picture base64 bytes', sizes.join(', '));
      for (const s of sizes) expect(s).toBeLessThanOrEqual(999_999);
      expect(r.details.pi?.pdf.picturePages).toEqual([1, 2, 3, 4, 5]);
      expect(r.reports).toEqual([]);
      expect(await scratchLeft()).toBe('');
    }, 120_000);

    test('scanned-5.pdf without pictures: OCR with the offline data', async () => {
      const r = await read({ path: '/work/pdf/scanned-5.pdf' }, false);
      expect(kinds(r)).toEqual(['text']);
      for (const total of ['18.40', '7.95', '42.10', '3.60', '126.00'])
        expect(textOf(r)).toContain(total);
      expect(textOf(r)).toContain('read with OCR');
      expect(r.details.pi?.pdf.ocrPages).toEqual([1, 2, 3, 4, 5]);
    }, 120_000);

    test('long-300.pdf: the 32 KB cap without `pages`, and one page with it', async () => {
      const all = await read({ path: '/work/pdf/long-300.pdf' });
      const shown = all.details.pi?.pdf.textPages ?? [];
      measure('long-300 pages in the first read', shown.length);
      expect(shown.length).toBeLessThan(20);
      expect(textOf(all)).toContain('This PDF has 300 pages');
      const one = await read({ path: '/work/pdf/long-300.pdf', pages: '147' });
      expect(textOf(one)).toContain('Marker: the refund window for page 147 is exactly 21 days.');
      const past = await read({ path: '/work/pdf/long-300.pdf', pages: '299-305' });
      expect(past.details.pi?.pdf.textPages).toEqual([299, 300]);
    }, 120_000);

    test('a .pdf that is text is read as text; a damaged PDF gives LiteParse error', async () => {
      const plain = await read({ path: '/work/pdf/notes.pdf' });
      expect(textOf(plain)).toContain('plain text, not a PDF');
      const damaged = await read({ path: '/work/pdf/damaged.pdf' });
      expect(damaged.isError).toBe(true);
      measure('damaged PDF message', textOf(damaged));
      expect(textOf(damaged)).toStartWith("LiteParse couldn't read this PDF:");
      expect(await scratchLeft()).toBe('');
    }, 120_000);
  });
}
