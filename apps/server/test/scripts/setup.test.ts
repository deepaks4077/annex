import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSetup, SetupProblem, type SetupStep } from '../../scripts/setup-plan.ts';
import { checkSmolvmSignature } from '../../scripts/smolvm-signature.ts';
import { previewEnv, LINK_LINE, READY_LINE } from '../../scripts/preview.ts';
import { imageSource, imageSteps, previewSteps } from '../../scripts/setup.ts';
import { imageArchiveFiles, tar } from '../sandbox/oci-archive.ts';
import { fetchPinnedImage } from '../sandbox/registry.ts';
import { imageFilesFromArchive, publishImage } from '../../scripts/publish-image.ts';
import { imageDir, runtimeFilesFolder, smolvmDir } from '../../src/tools/sandbox/local-runtime.ts';
import {
  imagePublished,
  SANDBOX_IMAGE_PIN,
  SANDBOX_IMAGE_PUBLISHED,
} from '../../src/tools/sandbox/image.ts';

function fakeStep(id: string, opts: { done?: boolean; worksAfterRun?: boolean; mb?: number }) {
  let done = opts.done ?? false;
  const ran: string[] = [];
  const step: SetupStep = {
    id,
    title: `step ${id}`,
    downloads: opts.mb ? [{ what: id, mb: opts.mb, from: 'example.org' }] : [],
    done: () => Promise.resolve(done),
    run: () => {
      ran.push(id);
      if (opts.worksAfterRun ?? true) done = true;
      return Promise.resolve();
    },
  };
  return { step, ran };
}

function io(answer = true) {
  const lines: string[] = [];
  let asked = 0;
  return {
    lines,
    asked: () => asked,
    say: (l: string) => lines.push(l),
    confirm: () => {
      asked++;
      return Promise.resolve(answer);
    },
  };
}

test('setup: steps already done are skipped; only the missing ones run, after one question', async () => {
  const a = fakeStep('a', { done: true, mb: 40 });
  const b = fakeStep('b', { mb: 44 });
  const c = fakeStep('c', {});
  const out = io();
  const result = await runSetup([a.step, b.step, c.step], out);
  expect(result).toEqual({ ran: ['b', 'c'], skipped: ['a'] });
  expect(a.ran).toEqual([]);
  expect(out.asked()).toBe(1);
  // What, how big and from where, before anything runs; the done step's download isn't counted.
  const text = out.lines.join('\n');
  expect(text).toContain('about 44 MB in all');
  expect(text).toContain('b: about 44 MB from example.org');
  expect(text).not.toContain('a: about 40 MB');
});

test('setup: running it again when everything is done asks nothing and runs nothing', async () => {
  const a = fakeStep('a', { done: true });
  const out = io();
  expect(await runSetup([a.step], out)).toEqual({ ran: [], skipped: ['a'] });
  expect(out.asked()).toBe(0);
});

test('setup: answering no changes nothing', async () => {
  const b = fakeStep('b', { mb: 10 });
  const result = await runSetup([b.step], io(false));
  expect(result.cancelled).toBe(true);
  expect(b.ran).toEqual([]);
});

test('setup: a step still not done after running (a fingerprint mismatch) stops setup', async () => {
  const bad = fakeStep('bad', { worksAfterRun: false });
  const after = fakeStep('after', {});
  expect(await runSetup([bad.step, after.step], io()).catch((e: unknown) => e)).toBeInstanceOf(
    SetupProblem,
  );
  expect(after.ran).toEqual([]);
});

test('setup: a damaged download fails its fingerprint check and is not "done"', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aa-setup-'));
  try {
    const env = {
      HOME: dir,
      ALEXAGENT_SMOLVM_DIR: join(dir, 'smolvm'),
      ALEXAGENT_IMAGE_DIR: dir,
      ALEXAGENT_DATA_DIR: join(dir, 'data'),
      ALEXAGENT_RUNTIME_DIR: join(dir, 'rt'),
    };
    const steps = Object.fromEntries(previewSteps(env).map((s) => [s.id, s]));
    // Nothing there yet: every step is to do (smolvm missing is "not done", not an error).
    expect(Object.keys(steps)).toEqual(['smolvm', 'sandbox-image', 'prepare']);
    for (const id of ['smolvm', 'sandbox-image', 'prepare'])
      expect(await steps[id]?.done()).toBe(false);
    // An image file with the right name but the wrong bytes doesn't count.
    const digest = SANDBOX_IMAGE_PIN.manifestDigest.replace('sha256:', '');
    await writeFile(join(dir, `${digest}.tar`), 'not the pinned image');
    expect(await steps['sandbox-image']?.done()).toBe(false);
    // A smolvm copy that is there but damaged stops setup with what to do.
    await Bun.write(join(dir, 'smolvm', 'checksums.txt'), 'tampered');
    const err = await steps.smolvm?.done().catch((e: unknown) => e);
    expect(String(err)).toMatch(/fetch-smolvm\.ts --remove/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('smolvm signature: needs the hypervisor permission; quarantine is reported', () => {
  const withHv = '<plist><dict><key>com.apple.security.hypervisor</key><true/></dict></plist>';
  const exec = (sig: { code: number; out: string }, quarantined: boolean) => (cmd: string) =>
    cmd.endsWith('codesign') ? sig : { code: quarantined ? 0 : 1, out: '' };
  expect(checkSmolvmSignature('/x', exec({ code: 0, out: withHv }, false))).toEqual({
    ok: true,
    quarantined: false,
  });
  expect(checkSmolvmSignature('/x', exec({ code: 0, out: withHv }, true))).toEqual({
    ok: true,
    quarantined: true,
  });
  const missing = checkSmolvmSignature('/x', exec({ code: 0, out: '<plist/>' }, false));
  expect(missing.ok).toBe(false);
  const unsigned = checkSmolvmSignature('/x', exec({ code: 1, out: 'not signed' }, false));
  expect(unsigned.ok).toBe(false);
});

test('preview: always app-only keys, and the key variables are not passed on', () => {
  const env = previewEnv({
    ALEXAGENT_SECRETS: 'keychain',
    OPENROUTER_API_KEY: 'sk-or-v1-fake',
    TINYFISH_API_KEY: 'tf-fake',
    ALEXAGENT_PORT: '4420',
  });
  expect(env.ALEXAGENT_SECRETS).toBe('app');
  expect(env.OPENROUTER_API_KEY).toBeUndefined();
  expect(env.TINYFISH_API_KEY).toBeUndefined();
  expect(env.ALEXAGENT_PORT).toBe('4420');
  expect(env.ALEXAGENT_SANDBOX).toBe('real');
  expect(env.ALEXAGENT_WEB_DIST).toMatch(/apps\/web\/dist$/);
  expect(READY_LINE.test('{"msg":"AlexAgent listening","url":"x"}')).toBe(true);
  expect(LINK_LINE.test('Open Annex: http://127.0.0.1:4420/?launch=abc')).toBe(true);
});

test('image download: rebuilt from the registry byte for byte, kept only if it matches the pin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aa-dl-'));
  // A tiny made-up image, served by a fake registry on this Mac.
  const sha = (b: Uint8Array | string) => new Bun.CryptoHasher('sha256').update(b).digest('hex');
  const config = new TextEncoder().encode('{"rootfs":{"type":"layers","diff_ids":[]}}');
  const layer = new TextEncoder().encode('pretend layer');
  const manifestBytes = new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { mediaType: 'x', digest: `sha256:${sha(config)}`, size: config.byteLength },
      layers: [{ mediaType: 'y', digest: `sha256:${sha(layer)}`, size: layer.byteLength }],
    }),
  );
  const manifestDigest = `sha256:${sha(manifestBytes)}`;
  const blobs = new Map([
    [`sha256:${sha(config)}`, config],
    [`sha256:${sha(layer)}`, layer],
  ]);
  const annotations = { 'io.containerd.image.name': 'test-image:1' };
  const expected = sha(
    tar(
      imageArchiveFiles({
        manifestBytes,
        manifestDigest,
        blobs,
        repoTag: 'test-image:1',
        annotations,
      }),
    ),
  );
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/token') return Response.json({ token: 'anonymous' });
      if (path.endsWith(`/manifests/${manifestDigest}`)) return new Response(manifestBytes);
      const blob = blobs.get(path.split('/blobs/')[1] ?? '');
      return blob ? new Response(blob) : new Response('no', { status: 404 });
    },
  });
  const host = `127.0.0.1:${String(server.port)}`;
  const source = {
    registry: `http://${host}`,
    tokenUrl: () => `http://${host}/token`,
    hosts: [host],
  };
  try {
    const target = join(dir, 'images', 'x.tar');
    const pin = { manifestDigest, archiveSha256: 'f'.repeat(64), name: 'test-image:1' };
    const opts = { source, repository: 'someone/test', annotations, target };
    const err = await fetchPinnedImage({ ...opts, pin }).catch((e: unknown) => e);
    expect(String(err)).toContain("doesn't match its pinned fingerprint");
    expect(await Bun.file(target).exists()).toBe(false);
    expect(await Bun.file(`${target}.partial`).exists()).toBe(false);
    const { hosts } = await fetchPinnedImage({ ...opts, pin: { ...pin, archiveSha256: expected } });
    expect(sha(await Bun.file(target).bytes())).toBe(expected);
    expect(hosts).toEqual([host]);
    // A host that isn't listed is never contacted.
    const other = await fetchPinnedImage({
      ...opts,
      source: { ...source, hosts: ['ghcr.io'] },
      pin: { ...pin, archiveSha256: expected },
    }).catch((e: unknown) => e);
    expect(String(other)).toContain('refusing to contact');
    // Everyone downloads; maintainers can build.
    const env = { ALEXAGENT_IMAGE_DIR: dir };
    expect(imageSteps(env, 'registry').map((s) => s.id)).toEqual(['sandbox-image']);
    expect(imageSteps(env, 'build').map((s) => s.id)).toEqual(['base-image', 'sandbox-image']);
    expect(imageSource({})).toBe('registry');
    expect(imageSource({ ALEXAGENT_IMAGE_SOURCE: 'build' })).toBe('build');
    expect(() => imageSource({ ALEXAGENT_IMAGE_SOURCE: 'x' })).toThrow(SetupProblem);
  } finally {
    await server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test('setup: the published Linux system is downloaded from GitHub by default, without a build', () => {
  expect(SANDBOX_IMAGE_PUBLISHED).toBe('ghcr.io/deepaks4077/alexagent-sandbox');
  expect(imagePublished()).toBe(true);
  expect(imagePublished('ghcr.io/OWNER/alexagent-sandbox')).toBe(false);
  const steps = previewSteps({ ALEXAGENT_CACHE_DIR: '/tmp/aa-cache' });
  expect(steps.map((s) => s.id)).toEqual(['smolvm', 'sandbox-image', 'prepare']);
  expect(steps[1]?.downloads).toEqual([
    {
      what: SANDBOX_IMAGE_PIN.name,
      mb: 97,
      from: `GitHub Container Registry (${SANDBOX_IMAGE_PUBLISHED}; files from pkg-containers.githubusercontent.com, no sign-in)`,
    },
  ]);
  expect(
    steps
      .flatMap((s) => s.downloads)
      .map((d) => d.from)
      .join('\n'),
  ).not.toMatch(/Docker Hub|Debian \(|PyPI/);
});

test('folders: ALEXAGENT_CACHE_DIR takes precedence over existing shared copies', () => {
  const env = { ALEXAGENT_CACHE_DIR: '/tmp/aa-cache' };
  expect(runtimeFilesFolder(env)).toBe('/tmp/aa-cache');
  expect(smolvmDir(env)).toBe('/tmp/aa-cache/smolvm-1.34.1');
  expect(imageDir(env)).toBe('/tmp/aa-cache/images');
  expect(smolvmDir({ ...env, ALEXAGENT_SMOLVM_DIR: '/x' })).toBe('/x');
});

test('image publish: uploads missing blobs and the manifest; the token never appears in output', async () => {
  const sha = (b: Uint8Array) => new Bun.CryptoHasher('sha256').update(b).digest('hex');
  const config = new TextEncoder().encode('{"c":1}');
  const layer = new TextEncoder().encode('layer bytes');
  const manifestBytes = new TextEncoder().encode(
    JSON.stringify({
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { digest: `sha256:${sha(config)}`, size: config.byteLength },
      layers: [{ digest: `sha256:${sha(layer)}`, size: layer.byteLength }],
    }),
  );
  const manifestDigest = `sha256:${sha(manifestBytes)}`;
  const archive = tar(
    imageArchiveFiles({
      manifestBytes,
      manifestDigest,
      blobs: new Map([
        [`sha256:${sha(config)}`, config],
        [`sha256:${sha(layer)}`, layer],
      ]),
      repoTag: 't:1',
      annotations: {},
    }),
  );
  const image = imageFilesFromArchive(archive, manifestDigest);
  expect(image.blobs.map((b) => b.digest)).toEqual([
    `sha256:${sha(config)}`,
    `sha256:${sha(layer)}`,
  ]);

  const token = 'ghp_FAKE-publish-token-0000';
  const stored = new Map<string, Uint8Array>([[`sha256:${sha(config)}`, config]]);
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seen.push(`${req.method} ${url.pathname}`);
      if (url.pathname === '/token') {
        const basic = Buffer.from(`someone:${token}`).toString('base64');
        if (req.headers.get('authorization') !== `Basic ${basic}`)
          return new Response('no', { status: 401 });
        return Response.json({ token: 'bearer-1' });
      }
      if (req.headers.get('authorization') !== 'Bearer bearer-1')
        return new Response('no', { status: 401 });
      const blob = /\/blobs\/(sha256:[0-9a-f]+)$/.exec(url.pathname)?.[1];
      if (req.method === 'HEAD' && blob)
        return new Response(null, { status: stored.has(blob) ? 200 : 404 });
      if (req.method === 'POST' && url.pathname.endsWith('/blobs/uploads/'))
        return new Response(null, {
          status: 202,
          headers: { location: '/v2/someone/img/blobs/uploads/u1' },
        });
      if (req.method === 'PUT' && url.pathname.endsWith('/uploads/u1')) {
        const digest = url.searchParams.get('digest') ?? '';
        const body = new Uint8Array(await req.arrayBuffer());
        if (`sha256:${sha(body)}` !== digest) return new Response('bad', { status: 400 });
        stored.set(digest, body);
        return new Response(null, { status: 201 });
      }
      if (req.method === 'PUT' && url.pathname.includes('/manifests/')) {
        const body = new Uint8Array(await req.arrayBuffer());
        return new Response(null, {
          status: 201,
          headers: { 'docker-content-digest': `sha256:${sha(body)}` },
        });
      }
      return new Response('?', { status: 404 });
    },
  });
  const lines: string[] = [];
  try {
    const target = {
      registry: `http://127.0.0.1:${String(server.port)}`,
      repository: 'someone/img',
      tag: '1',
      tokenUrl: () => `http://127.0.0.1:${String(server.port)}/token`,
    };
    await publishImage(target, image, { user: 'someone', token }, (l) => lines.push(l));
    expect(stored.get(`sha256:${sha(layer)}`)).toEqual(layer);
    expect(seen.filter((s) => s.startsWith('PUT') && s.includes('/manifests/'))).toEqual([
      'PUT /v2/someone/img/manifests/1',
      `PUT /v2/someone/img/manifests/${manifestDigest}`,
    ]);
    expect(lines.join('\n')).toContain('already there');
    // A wrong token: a plain error, without the token.
    const err = await publishImage(
      target,
      image,
      { user: 'someone', token: 'wrong-FAKE' },
      () => undefined,
    ).catch((e: unknown) => e);
    expect(String(err)).toContain('signing in');
    expect(String(err)).not.toContain('wrong-FAKE');
    expect(lines.join('\n')).not.toContain(token);
  } finally {
    await server.stop(true);
  }
});
