/**
 * Builds the sandbox image (`SANDBOX_IMAGE_PIN`): the pinned Debian base plus ripgrep,
 * git, Tesseract's English OCR data and LiteParse at exact versions (owner decisions
 * 2026-11-12), without Docker.
 *
 * 1. Boots a throwaway VM from the pinned base, with network allowed only to Debian's
 *    package snapshots and PyPI (`SANDBOX_IMAGE_PIN.buildHosts`). apt checks every package
 *    against Debian's signed index, and the .deb files in `debSha256` are checked again;
 *    pip installs the pinned wheel with `--require-hashes`.
 * 2. Installs exactly the pinned versions, checks the files in `files` by sha256, then
 *    packs exactly the files the install added or changed (a before/after listing of the
 *    root filesystem) into one extra layer, with fixed timestamps. Python's compiled
 *    files are hash-based (SOURCE_DATE_EPOCH), so they don't record times either.
 * 3. Writes base layers + that layer as a new archive to the shared images folder, named
 *    by its manifest digest, checks it against the pinned sha256, then boots it with
 *    the network off and checks that rg, git and lit run.
 *
 * Agents never reach Debian: this runs only here, at build time.
 *
 *   bun apps/server/test/sandbox/build-image.ts             # build (no-op if present and valid)
 *   bun apps/server/test/sandbox/build-image.ts --resolve   # print the versions Debian offers today
 *   bun apps/server/test/sandbox/build-image.ts --remove    # delete only the pinned built image
 *   bun apps/server/test/sandbox/build-image.ts --remove sha256:<manifest digest>  # only that older one
 *
 * apt reads Debian's packages from snapshot.debian.org at `SANDBOX_IMAGE_PIN.debianSnapshot` (approved
 * 2026-11-12, for building on a maintainer's Mac only), because deb.debian.org drops old versions;
 * so the same image can be rebuilt later. Everyone else downloads the built image instead
 * (fetch-sandbox-image.ts).
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
  type SandboxHandle,
} from '../../src/tools/sandbox/contract.ts';
import {
  BASE_IMAGE_PIN,
  SANDBOX_IMAGE_PIN,
  sha256File,
  TESSDATA_PATH,
} from '../../src/tools/sandbox/image.ts';
import { imagePath, smolvmCli } from '../../src/tools/sandbox/local-runtime.ts';
import { createRealSandboxManager } from '../../src/tools/sandbox/manager.ts';
import type { SandboxRuntime } from '../../src/tools/sandbox/runtime.ts';
import { createSmolvmRuntime } from '../../src/tools/sandbox/smolvm.ts';
import { imageArchiveFiles, SANDBOX_IMAGE_ANNOTATIONS, tar, untar } from './oci-archive.ts';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const hex = (d: string) => d.replace(/^sha256:/, '');
const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const dec = new TextDecoder();

const basePath = imagePath(BASE_IMAGE_PIN.manifestDigest);
const pinned = SANDBOX_IMAGE_PIN.manifestDigest !== 'sha256:TBD';
const target = pinned ? imagePath(SANDBOX_IMAGE_PIN.manifestDigest) : '';
const resolveOnly = process.argv.includes('--resolve');

if (process.argv.includes('--remove')) {
  // An older image by its exact manifest digest, or else the pinned one. Never a pattern.
  const arg = process.argv[process.argv.indexOf('--remove') + 1];
  const which = arg && /^sha256:[0-9a-f]{64}$/.test(arg) ? imagePath(arg) : target;
  if (!which) throw new Error('no sandbox image is pinned yet');
  if (which === basePath) throw new Error('that is the base image; use fetch-image.ts --remove');
  await rm(which, { force: true });
  await rm(`${which}.sha256`, { force: true });
  console.log(`removed ${which} and its .sha256`);
  process.exit(0);
}
if (!resolveOnly && target && SANDBOX_IMAGE_PIN.archiveSha256) {
  const got = await sha256File(target).catch(() => '');
  if (got === SANDBOX_IMAGE_PIN.archiveSha256) {
    console.log(`sandbox image already at ${target} (sha256 ok)`);
    process.exit(0);
  }
}
if ((await sha256File(basePath).catch(() => '')) !== BASE_IMAGE_PIN.archiveSha256)
  throw new Error(
    `the base image isn't at ${basePath}. Run: bun apps/server/test/sandbox/fetch-image.ts`,
  );
const versions = Object.entries(SANDBOX_IMAGE_PIN.packages);
if (!resolveOnly && versions.some(([, v]) => v === 'TBD'))
  throw new Error('package versions are not pinned yet; run with --resolve and pin them');

// ---- Throwaway VM ---------------------------------------------------------------------

const rand = () => crypto.randomUUID().replace(/-/g, '').slice(0, 6);
const runtimeDir = `/tmp/aart-b-${rand()}`;
const tmp = await realpath(tmpdir());
const dataDir = join(tmp, `alexagent-build-${rand()}`);
const outDir = join(tmp, `alexagent-build-out-${rand()}`);
await Promise.all([runtimeDir, dataDir, outDir].map((d) => mkdir(d, { recursive: true })));
const removeDirs = () =>
  Promise.all([outDir, dataDir, runtimeDir].map((d) => rm(d, { recursive: true, force: true })));

/** Runs a script in the check VM as the ordinary user (through the manager). */
async function run(h: SandboxHandle, script: string, timeoutMs = 600_000) {
  let out = '';
  let err = '';
  let code: number | null | undefined;
  for await (const ev of h.exec({ argv: ['sh', '-c', script], timeoutMs })) {
    if (ev.type === 'stdout') out += ev.data;
    if (ev.type === 'stderr') err += ev.data;
    if (ev.type === 'exit') code = ev.code;
  }
  if (code !== 0) throw new Error(`guest script failed (${String(code)}): ${err.slice(-2000)}`);
  return out;
}

/** Runs a script in the build VM as root: installing packages needs it (the guards are for agents). */
async function runRoot(rt: SandboxRuntime, vm: string, script: string) {
  const p = rt.exec(vm, {
    argv: ['sh', '-c', script],
    cwd: '/',
    env: {
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      HOME: '/root',
      LANG: 'C.UTF-8',
    },
    user: 'root',
  });
  const dec = new TextDecoder();
  let out = '';
  let err = '';
  for await (const chunk of p.output)
    if (chunk.stream === 'stdout') out += dec.decode(chunk.data);
    else err += dec.decode(chunk.data);
  const code = await p.exited;
  if (code !== 0) throw new Error(`guest script failed (${String(code)}): ${err.slice(-2000)}`);
  return out;
}

// The root filesystem listing: path, type, size, mtime, mode, link target. Skips what
// isn't part of an image (kernel filesystems, temp, the build mount, apt's download cache,
// and ldconfig's aux-cache, which records inode times and would differ on every build).
const SNAP = `snap() { find / -xdev \\( -path /proc -o -path /sys -o -path /dev -o -path /run -o -path /tmp -o -path /work -o -path /var/cache/apt -o -path /var/lib/apt/lists -o -path /var/log -o -path /root/.cache -o -path /var/cache/ldconfig \\) -prune -o -printf '%p\\t%y\\t%s\\t%T@\\t%m\\t%l\\n' | LC_ALL=C sort > "$1"; }`;

const buildRuntime = await createSmolvmRuntime({
  cliPath: smolvmCli(),
  runtimeDir,
  image: { path: basePath, sha256: BASE_IMAGE_PIN.archiveSha256, ref: BASE_IMAGE_PIN.ref },
});
const vm = `aa-build-${rand()}`;
let layerTar = new Uint8Array();
try {
  await buildRuntime.create(vm, {
    memoryMb: 1024,
    cpus: 2,
    allow: [...SANDBOX_IMAGE_PIN.buildHosts],
    mounts: [{ hostPath: outDir, guestPath: '/work/out', readOnly: false }],
  });
  const h = (script: string) => runRoot(buildRuntime, vm, script);
  console.log(
    'apt sources:\n' +
      (await h('cat /etc/apt/sources.list.d/*.sources 2>/dev/null | grep -E "^(URIs|Suites):"')),
  );
  // Debian's servers drop old versions, so apt reads a fixed snapshot of them instead (the
  // packages are the same files, still checked against Debian's signed index). The sources file is
  // changed before the "before" listing, so it isn't part of the new layer.
  const snap = SANDBOX_IMAGE_PIN.debianSnapshot;
  await h(
    [
      `sed -i -e 's|http://deb.debian.org/debian-security|http://snapshot.debian.org/archive/debian-security/${snap}|' -e 's|http://deb.debian.org/debian$|http://snapshot.debian.org/archive/debian/${snap}|' /etc/apt/sources.list.d/debian.sources`,
      'grep -E "^URIs:" /etc/apt/sources.list.d/debian.sources',
    ].join(' && '),
  );
  await h(
    'apt-get update -qq -o Acquire::Retries=2 -o Acquire::Check-Valid-Until=false >/tmp/update.log 2>&1 || (cat /tmp/update.log >&2; exit 1)',
  );
  if (resolveOnly) {
    const names = versions.map(([p]) => p).join(' ');
    console.log(await h(`apt-cache policy ${names} | grep -E "^[a-z]|Candidate"`));
    console.log(await h(`apt-get install -s --no-install-recommends ${names} | grep ^Inst`));
  } else {
    const pins = versions.map(([p, v]) => `${p}=${v}`).join(' ');
    const script = [
      'set -eu',
      SNAP,
      "dpkg-query -W -f '${Package}=${Version}\\n' | LC_ALL=C sort > /tmp/pkgs.before",
      'snap /tmp/before',
      `DEBIAN_FRONTEND=noninteractive apt-get install -y -qq -o Acquire::Check-Valid-Until=false --download-only --no-install-recommends ${pins} >/tmp/install.log 2>&1 || (cat /tmp/install.log >&2; exit 1)`,
      ...Object.entries(SANDBOX_IMAGE_PIN.debSha256).map(
        ([p, h]) =>
          `f=$(ls /var/cache/apt/archives/${p}_*.deb); [ "$(sha256sum "$f" | cut -d' ' -f1)" = ${h} ] || { echo "$f: sha256 mismatch" >&2; exit 1; }`,
      ),
      `DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ${pins} >/tmp/install.log 2>&1 || (cat /tmp/install.log >&2; exit 1)`,
      'apt-get clean',
      `printf '%s\\n' ${SANDBOX_IMAGE_PIN.wheels.map((w) => `'${w.requirement} --hash=sha256:${w.sha256}'`).join(' ')} > /tmp/requirements.txt`,
      // pip -v names each file it fetches, so the log shows the pinned wheel was used.
      'SOURCE_DATE_EPOCH=0 pip install -v --no-cache-dir --no-deps --require-hashes --only-binary=:all: --disable-pip-version-check --root-user-action=ignore -r /tmp/requirements.txt >/tmp/pip.log 2>&1 || (cat /tmp/pip.log >&2; exit 1)',
      'cp /tmp/pip.log /work/out/pip.log',
      ...SANDBOX_IMAGE_PIN.wheels.map(
        (w) =>
          `grep -q '${w.file}' /tmp/pip.log || { echo "pip did not use ${w.file}" >&2; exit 1; }`,
      ),
      ...Object.entries(SANDBOX_IMAGE_PIN.files).map(
        ([f, h]) =>
          `[ "$(sha256sum '${f}' | cut -d' ' -f1)" = ${h} ] || { echo "${f}: missing or sha256 mismatch" >&2; exit 1; }`,
      ),
      'snap /tmp/after',
      "dpkg-query -W -f '${Package}=${Version}\\n' | LC_ALL=C sort > /tmp/pkgs.after",
      'comm -13 /tmp/pkgs.before /tmp/pkgs.after > /work/out/installed.txt',
      // Removed paths would need whiteouts; an install shouldn't remove anything.
      'cut -f1 /tmp/before > /tmp/p.before; cut -f1 /tmp/after > /tmp/p.after',
      'if [ -n "$(comm -23 /tmp/p.before /tmp/p.after)" ]; then echo "the install removed files:" >&2; comm -23 /tmp/p.before /tmp/p.after | head >&2; exit 1; fi',
      "comm -13 /tmp/before /tmp/after | cut -f1 | sed 's|^/||' > /tmp/changed",
      'tar --no-recursion --numeric-owner --mtime=@0 --sort=name --format=gnu -C / -cf /work/out/layer.tar -T /tmp/changed',
      'wc -l < /tmp/changed',
    ].join('\n');
    console.log(`installing ${pins} …`);
    const count = await h(script);
    console.log(`layer: ${count.trim()} paths added or changed`);
    layerTar = new Uint8Array(await readFile(join(outDir, 'layer.tar')));
    const installed = await readFile(join(outDir, 'installed.txt'), 'utf8');
    console.log(`installed (with dependencies):\n${installed}`);
    const pipLog = await readFile(join(outDir, 'pip.log'), 'utf8');
    console.log(
      `pip:\n${pipLog
        .split('\n')
        .filter((l) => /https?:\/\/|Successfully|Collecting|Downloading/.test(l))
        .join('\n')}`,
    );
  }
} catch (error) {
  await buildRuntime.remove(vm).catch(() => undefined);
  await removeDirs();
  throw error;
}
await buildRuntime.remove(vm);
if (resolveOnly) {
  await removeDirs();
  process.exit(0);
}

// ---- New archive: base layers + the new layer -------------------------------------------

const base = untar(new Uint8Array(await readFile(basePath)));
const blob = (d: string) => {
  const b = base.get(`blobs/sha256/${hex(d)}`);
  if (!b) throw new Error(`base archive lacks ${d}`);
  return b;
};
const baseManifest = JSON.parse(dec.decode(blob(BASE_IMAGE_PIN.manifestDigest))) as {
  schemaVersion: number;
  mediaType?: string;
  config: { mediaType: string; digest: string; size: number };
  layers: { mediaType: string; digest: string; size: number }[];
};
const config = JSON.parse(dec.decode(blob(baseManifest.config.digest))) as {
  rootfs: { type: string; diff_ids: string[] };
  history?: Record<string, unknown>[];
};
const layerGz = new Uint8Array(gzipSync(layerTar, { level: 9 }));
config.rootfs.diff_ids.push(`sha256:${sha(layerTar)}`);
config.history = [
  ...(config.history ?? []),
  {
    created: '1970-01-01T00:00:00Z',
    created_by: `apt-get install --no-install-recommends ${versions.map(([p, v]) => `${p}=${v}`).join(' ')}; pip install --no-deps --require-hashes ${SANDBOX_IMAGE_PIN.wheels.map((w) => w.requirement).join(' ')}`,
    comment: 'AlexAgent build-image.ts',
  },
];
const configBytes = enc(config);
const manifestBytes = enc({
  ...baseManifest,
  config: {
    ...baseManifest.config,
    digest: `sha256:${sha(configBytes)}`,
    size: configBytes.byteLength,
  },
  layers: [
    ...baseManifest.layers,
    {
      mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
      digest: `sha256:${sha(layerGz)}`,
      size: layerGz.byteLength,
    },
  ],
});
const manifestDigest = `sha256:${sha(manifestBytes)}`;
const blobs = new Map<string, Uint8Array>();
for (const l of baseManifest.layers) blobs.set(l.digest, blob(l.digest));
blobs.set(`sha256:${sha(layerGz)}`, layerGz);
blobs.set(`sha256:${sha(configBytes)}`, configBytes);
const files = imageArchiveFiles({
  manifestBytes,
  manifestDigest,
  blobs,
  repoTag: SANDBOX_IMAGE_PIN.name,
  annotations: SANDBOX_IMAGE_ANNOTATIONS,
});
const archive = tar(files);
const archiveSha = sha(archive);
const out = imagePath(manifestDigest);
await writeFile(`${out}.partial`, archive);
const ok = !SANDBOX_IMAGE_PIN.archiveSha256 || archiveSha === SANDBOX_IMAGE_PIN.archiveSha256;
if (!ok) {
  await rm(`${out}.partial`, { force: true });
  await removeDirs();
  throw new Error(
    `archive sha256 ${archiveSha} isn't the pinned ${SANDBOX_IMAGE_PIN.archiveSha256}; nothing kept`,
  );
}
await rename(`${out}.partial`, out);
await writeFile(`${out}.sha256`, `${archiveSha}  ${out.split('/').pop() ?? ''}\n`);
console.log(`sandbox image ${SANDBOX_IMAGE_PIN.name}@${manifestDigest}`);
console.log(
  `  archive ${out} (${String(Math.round(archive.byteLength / 1e6))} MB), sha256 ${archiveSha}`,
);
console.log(
  `  new layer ${String(Math.round(layerGz.byteLength / 1e6))} MB compressed, ${String(Math.round(layerTar.byteLength / 1e6))} MB unpacked`,
);

// ---- Check: boots with the network off, and rg and git run ------------------------------

const check = await createRealSandboxManager(
  { config: DEFAULT_SANDBOX_CONFIG, dataDir, runtimeDir, forbiddenMounts: [] },
  {
    cliPath: smolvmCli(),
    baseImage: {
      path: out,
      sha256: archiveSha,
      ref: `${SANDBOX_IMAGE_PIN.name}@${manifestDigest}`,
    },
  },
);
const agent2 = asAgentId(crypto.randomUUID());
try {
  const h = await check.ensureRunning(agent2, { network: { allow: [] }, mounts: [] });
  console.log(
    await run(
      h,
      `rg --version | head -1; git --version; lit --version; ls -l ${TESSDATA_PATH}; uname -sm`,
    ),
  );
} finally {
  await check.destroy(agent2).catch(() => undefined);
  await check.close({ drainMs: 0 });
  await removeDirs();
}
if (!SANDBOX_IMAGE_PIN.archiveSha256)
  console.log(`pin it: manifestDigest '${manifestDigest}', archiveSha256 '${archiveSha}'`);
