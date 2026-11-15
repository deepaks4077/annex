/**
 * Real-VM check of the sandbox image's PDF tools: LiteParse
 * (`lit`) and Tesseract's English data, in a sandbox with the network off.
 * Opt-in: ALEXAGENT_REAL_VM=1 with the dev smolvm and the sandbox image. Skips otherwise.
 * Contacts no site at all.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
  type ExecEvent,
  type SandboxHandle,
} from '../../src/tools/sandbox/contract.ts';
import { TESSDATA_PATH } from '../../src/tools/sandbox/image.ts';
import {
  createRealSandboxManager,
  type RealSandboxManager,
} from '../../src/tools/sandbox/manager.ts';
import { devBaseImage, devSmolvmCli, realVmDirs, realVmEnabled, removeAllVms } from './real-vm.ts';

const fixtures = join(import.meta.dir, '..', 'fixtures', 'pdf');
const measure = (what: string, value: number | string) => {
  console.log(`[measure] ${what}: ${String(value)}`);
};

/** Runs an argv (never through a shell, as the read wrapper will). */
async function run(h: SandboxHandle, argv: string[], timeoutMs = 60_000) {
  let stdout = '';
  let stderr = '';
  let exit: Extract<ExecEvent, { type: 'exit' }> | undefined;
  const started = performance.now();
  for await (const ev of h.exec({ argv, timeoutMs })) {
    if (ev.type === 'stdout') stdout += ev.data;
    if (ev.type === 'stderr') stderr += ev.data;
    if (ev.type === 'exit') exit = ev;
  }
  return { stdout, stderr, code: exit?.code, ms: Math.round(performance.now() - started) };
}

type LitJson = { total_pages: number; pages: { page: number; text: string }[] };

describe.skipIf(!realVmEnabled())('real VM: PDF reading tools in the image', () => {
  let dirs: Awaited<ReturnType<typeof realVmDirs>>;
  let manager: RealSandboxManager;
  let h: SandboxHandle;
  const agent = asAgentId(crypto.randomUUID());

  beforeAll(async () => {
    dirs = await realVmDirs();
    manager = await createRealSandboxManager(
      {
        config: DEFAULT_SANDBOX_CONFIG,
        dataDir: await dirs.newDataDir(),
        runtimeDir: dirs.runtimeDir,
        forbiddenMounts: [],
      },
      { cliPath: devSmolvmCli(), baseImage: devBaseImage() },
    );
    h = await manager.ensureRunning(agent, { network: { allow: [] }, mounts: [] });
    await run(h, ['mkdir', '-p', '/tmp/pdf']);
    for (const f of ['text-10.pdf', 'scanned-5.pdf'])
      await h.writeFile(`/tmp/pdf/${f}`, new Uint8Array(await readFile(join(fixtures, f))));
  }, 120_000);

  afterAll(async () => {
    await manager.destroy(agent).catch(() => undefined);
    await removeAllVms(manager.runtime);
    await manager.close({ drainMs: 0 });
    await dirs.remove();
  }, 120_000);

  test('the network is really off', async () => {
    const r = await run(h, [
      'python3',
      '-c',
      'import socket\ntry:\n  socket.getaddrinfo("pypi.org", 443); print("resolved")\nexcept OSError: print("no-dns")',
    ]);
    expect(r.stdout.trim()).toBe('no-dns');
  });

  test('lit is 2.18.0', async () => {
    const r = await run(h, ['lit', '--version']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('lit 2.18.0');
  });

  test('lit parse reads the 10 text pages', async () => {
    const r = await run(h, [
      'lit',
      'parse',
      '/tmp/pdf/text-10.pdf',
      '--format',
      'json',
      '--no-ocr',
      '--image-mode',
      'off',
      '--complexity',
      '-q',
    ]);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout) as LitJson;
    expect(doc.total_pages).toBe(10);
    expect(doc.pages.map((p) => p.page)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    // Every page but the "Part II" divider (page 6) holds real text.
    for (const p of doc.pages) expect(p.text.trim().length).toBeGreaterThan(p.page === 6 ? 0 : 400);
    expect(doc.pages[5]?.text).toContain('Part II');
    measure('lit parse text-10.pdf (ms)', r.ms);
  });

  test('OCR works offline with --tessdata-path', async () => {
    // Without the data path, lit would try to download it (and fail, network off).
    const r = await run(h, [
      'lit',
      'parse',
      '/tmp/pdf/scanned-5.pdf',
      '--format',
      'json',
      '--tessdata-path',
      TESSDATA_PATH,
      '-q',
    ]);
    expect(r.stderr).not.toContain('github.com');
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout) as LitJson;
    expect(doc.total_pages).toBe(5);
    const all = doc.pages.map((p) => p.text).join('\n');
    expect(all).toContain('18.40'); // receipt 1's total
    for (const p of doc.pages) expect(p.text.trim().length).toBeGreaterThan(40);
    measure('lit parse scanned-5.pdf with OCR (ms)', r.ms);
  });

  test('lit screenshot writes PNGs', async () => {
    const r = await run(h, [
      'lit',
      'screenshot',
      '/tmp/pdf/scanned-5.pdf',
      '--target-pages',
      '1-5',
      '--dpi',
      '150',
      '-o',
      '/tmp/pdf/shots',
      '-q',
    ]);
    expect(r.code).toBe(0);
    const ls = await run(h, ['ls', '/tmp/pdf/shots']);
    const files = ls.stdout.trim().split('\n').sort();
    expect(files).toEqual(['page_1.png', 'page_2.png', 'page_3.png', 'page_4.png', 'page_5.png']);
    const png = await h.readFile('/tmp/pdf/shots/page_1.png');
    expect([...png.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    measure('lit screenshot 5 pages (ms)', r.ms);
    measure('page_1.png (KB)', Math.round(png.byteLength / 1024));
  });
});
