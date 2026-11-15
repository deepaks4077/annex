/**
 * The LiteParse test, run by hand. Not a bun test.
 *
 *   SMOLVM_CLI=<smolvm> ALEXAGENT_TEST_IMAGE=<image.tar> ALEXAGENT_TEST_IMAGE_SHA256=<sha> \
 *     bun apps/server/test/sandbox/liteparse-probe.ts <work dir>
 *
 * 1. Sandbox A, with only the "package downloads" sites (pypi.org, files.pythonhosted.org):
 *    `pip download` of exactly one wheel, checked against PyPI's published sha256 (--require-hashes).
 *    The wheel's bytes are checked again here, then A is destroyed.
 * 2. Sandbox B, started with NO network at all: the wheel is copied in and installed offline
 *    (`pip install --no-index --require-hashes`). Nothing is installed on the Mac.
 * 3. B then runs the commands dropped into `<work dir>/cmd/` (one per file, in name order):
 *    `N.sh` (a shell script run in B), `N.put` ("<host path> <guest path>"), `N.get`
 *    ("<guest path> <host path>"), or a file named `quit`. Each answer goes to `N.out` (JSON:
 *    stdout, stderr, exit code, milliseconds).
 * On quit, an error, Ctrl-C or after 90 minutes: every VM is removed, then the runtime and data folders.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
  type ExecEvent,
  type SandboxNeeds,
} from '../../src/tools/sandbox/contract.ts';
import {
  createRealSandboxManager,
  lockedForbiddenMounts,
  type RealSandboxManager,
} from '../../src/tools/sandbox/manager.ts';
import { allowFor } from '../../src/tools/sandbox/presets.ts';
import { devBaseImage, devSmolvmCli, removeAllVms } from './real-vm.ts';

/**
 * LiteParse 2.18.0, liteparse-2.18.0-cp310-abi3-manylinux_2_28_aarch64.whl (13,865,513 bytes).
 * sha256 from https://pypi.org/pypi/liteparse/json, read 2026-11-11. No runtime dependencies.
 */
export const LITEPARSE = {
  version: '2.18.0',
  wheel: 'liteparse-2.18.0-cp310-abi3-manylinux_2_28_aarch64.whl',
  sha256: 'd4caf62f6cc1f0a1de6731f0afd019a26a20735a9ed0b39d4d0b5db583527a4d',
} as const;

const work = process.argv[2];
if (!work) {
  console.error('usage: liteparse-probe.ts <work dir>');
  process.exit(2);
}
const cmdDir = join(work, 'cmd');
mkdirSync(cmdDir, { recursive: true });
const log = (s: string) => {
  console.log(`[probe] ${s}`);
};

const NO_NET: SandboxNeeds = { network: { allow: [] }, mounts: [] };
const PIP_ONLY: SandboxNeeds = { network: { allow: allowFor(['package-downloads']) }, mounts: [] };
/**
 * Own throwaway folders, named apart from the real-VM tests' `/tmp/aart-t-*` and `alexagent-data-*`
 * (another worker's sweep removed those mid-run once). Short runtime path: smolvm's socket paths
 * are runtimeDir + 56 bytes and macOS allows 103.
 */
const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 6);
const dirs = {
  runtimeDir: `/tmp/lpt-${rand}`,
  dataDir: join(await realpath(tmpdir()), `liteparse-probe-${rand}`),
  remove: async () => {
    await rm(dirs.dataDir, { recursive: true, force: true });
    await rm(dirs.runtimeDir, { recursive: true, force: true });
  },
};
await mkdir(dirs.runtimeDir, { recursive: true });
await mkdir(dirs.dataDir, { recursive: true });
let manager: RealSandboxManager | undefined;
let cleaned = false;

async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try {
    if (manager) {
      await manager.close({ drainMs: 0 });
      await removeAllVms(manager.runtime);
    }
  } finally {
    await dirs.remove();
    log(`cleaned up ${dirs.runtimeDir} and data folders`);
  }
}
for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => {
    void cleanup().finally(() => process.exit(130));
  });
setTimeout(() => {
  log('90-minute limit reached');
  void cleanup().finally(() => process.exit(1));
}, 90 * 60_000).unref();

type Ran = { stdout: string; stderr: string; code: number | null; signal?: string; ms: number };

async function sh(
  agent: ReturnType<typeof asAgentId>,
  needs: SandboxNeeds,
  script: string,
  timeoutMs = 600_000,
): Promise<Ran> {
  if (!manager) throw new Error('no manager');
  const h = await manager.ensureRunning(agent, needs);
  const t0 = performance.now();
  let stdout = '';
  let stderr = '';
  let exit: Extract<ExecEvent, { type: 'exit' }> | undefined;
  for await (const ev of h.exec({ argv: ['sh', '-c', script], timeoutMs })) {
    if (ev.type === 'stdout') stdout += ev.data;
    else if (ev.type === 'stderr') stderr += ev.data;
    else exit = ev;
  }
  return {
    stdout,
    stderr,
    code: exit?.code ?? null,
    ...(exit?.signal ? { signal: exit.signal } : {}),
    ms: Math.round(performance.now() - t0),
  };
}

try {
  const cliPath = process.env.SMOLVM_CLI ?? devSmolvmCli();
  const baseImage = devBaseImage();
  log(`smolvm ${cliPath}; image ${baseImage.path}`);
  manager = await createRealSandboxManager(
    {
      config: DEFAULT_SANDBOX_CONFIG,
      dataDir: dirs.dataDir,
      runtimeDir: dirs.runtimeDir,
      forbiddenMounts: lockedForbiddenMounts(),
    },
    { cliPath, baseImage },
  );

  // ---- 1. Download the one wheel in sandbox A (pip sites only) ----
  const a = asAgentId(crypto.randomUUID());
  const t0 = performance.now();
  const dl = await sh(
    a,
    PIP_ONLY,
    `mkdir -p /tmp/wh && printf 'liteparse==${LITEPARSE.version} --hash=sha256:${LITEPARSE.sha256}\\n' > /tmp/req.txt && ` +
      'pip download --no-deps --only-binary=:all: --require-hashes --disable-pip-version-check -q -d /tmp/wh -r /tmp/req.txt && ls -l /tmp/wh',
  );
  log(
    `pip download: exit ${String(dl.code)} in ${String(dl.ms)} ms (sandbox start included: ${String(Math.round(performance.now() - t0))} ms)\n${dl.stdout}${dl.stderr}`,
  );
  if (dl.code !== 0) throw new Error('pip download failed');
  const wheel = await (
    await manager.ensureRunning(a, PIP_ONLY)
  ).readFile(`/tmp/wh/${LITEPARSE.wheel}`);
  const got = new Bun.CryptoHasher('sha256').update(wheel).digest('hex');
  if (got !== LITEPARSE.sha256) throw new Error(`wheel sha256 ${got} != ${LITEPARSE.sha256}`);
  log(`wheel ${String(wheel.length)} bytes, sha256 matches`);
  await manager.destroy(a);

  // ---- 2. Install it offline in sandbox B (no network at all) ----
  const b = asAgentId(crypto.randomUUID());
  await manager.ensureRunning(b, NO_NET);
  await (await manager.ensureRunning(b, NO_NET)).writeFile(`/tmp/wh/${LITEPARSE.wheel}`, wheel);
  const inst = await sh(
    b,
    NO_NET,
    `printf '/tmp/wh/${LITEPARSE.wheel} --hash=sha256:${LITEPARSE.sha256}\\n' > /tmp/req.txt && ` +
      'pip install --no-index --no-deps --require-hashes --disable-pip-version-check -q -r /tmp/req.txt && rm -rf /tmp/wh && command -v lit',
  );
  log(
    `offline install: exit ${String(inst.code)} in ${String(inst.ms)} ms\n${inst.stdout}${inst.stderr}`,
  );
  if (inst.code !== 0) throw new Error('install failed');

  // ---- 2b. Optional (OCR_DATA=debian): Tesseract English data from Debian's signed package ----
  // Owner condition (2026-11-12): only deb.debian.org, in its own throwaway sandbox; apt checks the
  // signatures as normal. The file is copied into B, which stays without network.
  if (process.env.OCR_DATA === 'debian') {
    const c = asAgentId(crypto.randomUUID());
    const DEBIAN: SandboxNeeds = { network: { allow: ['deb.debian.org'] }, mounts: [] };
    const apt = await sh(
      c,
      DEBIAN,
      'set -e; apt-get update -q >/tmp/apt.log 2>&1 || { tail -5 /tmp/apt.log; exit 1; }; ' +
        'V=$(apt-cache policy tesseract-ocr-eng | awk \'/Candidate:/ {print $2}\'); echo "version=$V"; ' +
        'mkdir -p /tmp/deb && cd /tmp/deb && apt-get download -q "tesseract-ocr-eng=$V" >/dev/null && ls -l && ' +
        'sha256sum *.deb && dpkg-deb -I *.deb | sed -n "1,12p" && dpkg-deb -x *.deb /tmp/deb/x && ' +
        'find /tmp/deb/x -name "*.traineddata" -exec ls -l {} \\; -exec sha256sum {} \\; && ' +
        'cp $(find /tmp/deb/x -name eng.traineddata) /tmp/eng.traineddata',
    );
    log(
      `debian tesseract-ocr-eng: exit ${String(apt.code)} in ${String(apt.ms)} ms\n${apt.stdout}${apt.stderr}`,
    );
    if (apt.code !== 0) throw new Error('apt download failed');
    const data = await (await manager.ensureRunning(c, DEBIAN)).readFile('/tmp/eng.traineddata');
    log(
      `eng.traineddata ${String(data.length)} bytes, sha256 ${new Bun.CryptoHasher('sha256').update(data).digest('hex')}`,
    );
    await manager.destroy(c);
    await (await manager.ensureRunning(b, NO_NET)).writeFile('/opt/tessdata/eng.traineddata', data);
  }

  // ---- 3. Serve commands from <work>/cmd ----
  log(`ready: drop N.sh / N.put / N.get / quit into ${cmdDir}`);
  const done = new Set<string>();
  for (;;) {
    if (existsSync(join(cmdDir, 'quit'))) break;
    const next = readdirSync(cmdDir)
      .filter((f) => /^\d+\.(sh|put|get)$/.test(f) && !done.has(f))
      .sort((x, y) => parseInt(x) - parseInt(y))[0];
    if (!next) {
      await Bun.sleep(300);
      continue;
    }
    done.add(next);
    const body = readFileSync(join(cmdDir, next), 'utf8');
    const out = join(cmdDir, next.replace(/\.\w+$/, '.out'));
    let result: Ran | { error: string };
    try {
      if (next.endsWith('.sh')) result = await sh(b, NO_NET, body);
      else {
        const [from, to] = body.trim().split(/\s+/);
        if (!from || !to) throw new Error('need "<from> <to>"');
        const s = performance.now();
        const h = await manager.ensureRunning(b, NO_NET);
        if (next.endsWith('.put')) await h.writeFile(to, readFileSync(from));
        else writeFileSync(to, await h.readFile(from));
        result = { stdout: '', stderr: '', code: 0, ms: Math.round(performance.now() - s) };
      }
    } catch (e) {
      result = { error: String(e) };
    }
    writeFileSync(`${out}.tmp`, JSON.stringify(result, null, 1));
    renameSync(`${out}.tmp`, out);
    log(
      `${next} -> ${'error' in result ? result.error : `exit ${String(result.code)} ${String(result.ms)} ms`}`,
    );
  }
} catch (e) {
  log(`failed: ${String(e)}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}
