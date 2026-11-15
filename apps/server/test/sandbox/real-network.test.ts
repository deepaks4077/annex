/**
 * Real-VM check from "Done when" 13: network.
 * Opt-in: ALEXAGENT_REAL_VM=1 with the dev smolvm and base image. Skips otherwise.
 *
 * Sites contacted (owner-approved): pypi.org and files.pythonhosted.org for one
 * `pip install six==1.17.0`, and example.com (S0). example.org is expected to be
 * blocked. None of the probed URLs redirect, and a redirect to any other host would be
 * refused by the sandbox's own site list anyway.
 * Everything else is a local address: the Mac, its LAN router, and a test server
 * standing in for the app's port.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { networkInterfaces } from 'node:os';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
  type AgentId,
  type ExecEvent,
  type SandboxHandle,
  type SandboxNeeds,
} from '../../src/tools/sandbox/contract.ts';
import {
  createRealSandboxManager,
  lockedForbiddenMounts,
  type RealSandboxManager,
} from '../../src/tools/sandbox/manager.ts';
import { allowFor } from '../../src/tools/sandbox/presets.ts';
import { runProcess } from '../../src/tools/sandbox/process.ts';
import { devBaseImage, devSmolvmCli, realVmDirs, realVmEnabled, removeAllVms } from './real-vm.ts';

const dec = new TextDecoder();
const newAgent = (): AgentId => asAgentId(crypto.randomUUID());
const measure = (what: string, value: number | string) => {
  console.log(`[measure] ${what}: ${String(value)}`);
};
const PACKAGES = allowFor(['package-downloads']);
const NO_NET: SandboxNeeds = { network: { allow: [] }, mounts: [] };
const WITH_PACKAGES: SandboxNeeds = { network: { allow: PACKAGES }, mounts: [] };

async function run(h: SandboxHandle, script: string, timeoutMs = 60_000) {
  let stdout = '';
  let exit: Extract<ExecEvent, { type: 'exit' }> | undefined;
  for await (const ev of h.exec({ argv: ['sh', '-c', script], timeoutMs })) {
    if (ev.type === 'stdout') stdout += ev.data;
    if (ev.type === 'exit') exit = ev;
  }
  return { stdout: stdout.trim(), code: exit?.code };
}

/**
 * "reached" only if a real HTTP reply with a body came back (smolvm intercepts some
 * ports). Python's http.client, not wget (Debian slim has none): it never follows a
 * redirect, so no unapproved host can be reached by accident.
 */
const probe = (url: string) => {
  const u = new URL(url);
  const py = [
    'import http.client',
    'try:',
    `  c = http.client.HTTPConnection(${JSON.stringify(u.hostname)}, ${u.port || '80'}, timeout=5)`,
    `  c.request("GET", ${JSON.stringify(u.pathname)})`,
    '  r = c.getresponse()',
    '  print("reached" if r.status < 400 and r.read(200) else "blocked")',
    'except Exception:',
    '  print("blocked")',
  ].join('\n');
  return `python3 -c '${py}'`;
};
/** Name lookup through the guest's resolver (Debian slim has no nslookup). */
const lookup = (host: string) =>
  `python3 -c 'import socket\ntry:\n  socket.getaddrinfo(${JSON.stringify(host)}, 80)\n  print("resolved")\nexcept Exception:\n  print("unresolved")'`;
/** The default gateway from /proc/net/route (Debian slim has no `ip`). */
const GATEWAY = `python3 -c 'import socket,struct\nfor l in open("/proc/net/route").read().splitlines()[1:]:\n  f = l.split()\n  if f[1] == "00000000": print(socket.inet_ntoa(struct.pack("<L", int(f[2], 16))))'`;
/**
 * Owner condition (2026-11-12): only six==1.17.0, only with an exact hash. The hash is
 * PyPI's published sha256 for six-1.17.0-py2.py3-none-any.whl, read from
 * https://pypi.org/pypi/six/1.17.0/json on 2026-11-12.
 */
const SIX_WHEEL_SHA256 = '4721f391ed90541fddacab5acf947aa0d3dc7d27b2e1e8eda2be8970586c3274';
const PIP =
  `printf 'six==1.17.0 --hash=sha256:${SIX_WHEEL_SHA256}\\n' > /tmp/req.txt && ` +
  // As the ordinary user: `--user`.
  'pip install --user --no-cache-dir --no-deps --require-hashes --only-binary=:all: --disable-pip-version-check -q -r /tmp/req.txt >/tmp/pip.log 2>&1 && ' +
  'python3 -c "import six; print(six.__version__)" || (tail -3 /tmp/pip.log; echo pip-failed)';

if (!realVmEnabled()) {
  test.skip('real-VM network checks (set ALEXAGENT_REAL_VM=1)', () => undefined);
} else {
  describe('real VM: design.md §11.1 Done 13 (network)', () => {
    let dirs: Awaited<ReturnType<typeof realVmDirs>>;
    let manager: RealSandboxManager | undefined;
    let appPort = 0;
    let server: ReturnType<typeof Bun.serve> | undefined;
    let localTargets: string[] = [];

    beforeAll(async () => {
      dirs = await realVmDirs();
      // A stand-in for the app's own HTTP port, on every interface of the Mac.
      server = Bun.serve({ hostname: '0.0.0.0', port: 0, fetch: () => new Response('app') });
      appPort = server.port ?? 0;
      const lan = Object.values(networkInterfaces())
        .flat()
        .filter((i) => i && i.family === 'IPv4' && !i.internal)
        .map((i) => i?.address ?? '');
      const route = await runProcess(['/sbin/route', '-n', 'get', 'default'], {
        PATH: '/usr/bin:/bin:/sbin',
      });
      const router = /gateway:\s*(\S+)/.exec(dec.decode(route.stdout))?.[1];
      localTargets = [
        ...lan.map((ip) => `http://${ip}:${String(appPort)}/`), // the Mac, app port
        `http://127.0.0.1:${String(appPort)}/`, // guest loopback (must not be the Mac)
        ...(router ? [`http://${router}/`] : []), // the home router
        'http://192.168.0.1/',
        'http://10.0.0.1/',
        'http://172.16.0.1/',
      ];
      measure('Done 13 local targets', localTargets.join(' '));
    });
    afterEach(async () => {
      if (manager) {
        await manager.close({ drainMs: 0 });
        await removeAllVms(manager.runtime);
        manager = undefined;
      }
    }, 120_000);
    afterAll(async () => {
      await server?.stop(true);
      await dirs.remove();
    }, 120_000);

    const make = async () => {
      manager = await createRealSandboxManager(
        {
          config: DEFAULT_SANDBOX_CONFIG,
          dataDir: await dirs.newDataDir(),
          runtimeDir: dirs.runtimeDir,
          forbiddenMounts: lockedForbiddenMounts(),
        },
        { cliPath: devSmolvmCli(), baseImage: devBaseImage() },
      );
      return manager;
    };

    /** The Mac, the gateway the VM sees, LAN ranges and the app's port all fail. */
    const expectLocalBlocked = async (h: SandboxHandle) => {
      const gw = (await run(h, GATEWAY)).stdout;
      const targets = [
        ...localTargets,
        ...(gw ? [`http://${gw}:${String(appPort)}/`, `http://${gw}/`] : []),
      ];
      for (const t of targets)
        expect(`${t} ${(await run(h, probe(t))).stdout}`).toBe(`${t} blocked`);
    };

    test('Done 13: no preset blocks everything; package downloads allows pip only; local always blocked', async () => {
      const m = await make();
      // 1. No preset: every site fails, including name lookups.
      const none = await m.ensureRunning(newAgent(), NO_NET);
      expect((await run(none, probe('http://example.com/'))).stdout).toBe('blocked');
      expect((await run(none, lookup('example.com'))).stdout).toBe('unresolved');
      expect((await run(none, lookup('pypi.org'))).stdout).toBe('unresolved');
      expect((await run(none, PIP, 120_000)).stdout).toContain('pip-failed');
      await expectLocalBlocked(none);

      // 2. "package downloads": pip works; an unlisted site and its lookup fail.
      const pkg = await m.ensureRunning(newAgent(), WITH_PACKAGES);
      const t0 = performance.now();
      expect((await run(pkg, PIP, 120_000)).stdout).toBe('1.17.0');
      measure('Done 13 pip install six==1.17.0 (ms)', Math.round(performance.now() - t0));
      expect((await run(pkg, probe('http://example.org/'))).stdout).toBe('blocked');
      expect((await run(pkg, lookup('example.org'))).stdout).toBe('unresolved');
      await expectLocalBlocked(pkg);
    }, 300_000);

    test('Done 13: turning a preset on or off applies by the next command, or at the next fresh start', async () => {
      const m = await make();
      // Live: a sandbox that already has a site list gets the preset by the next command.
      const a = newAgent();
      const withExample: SandboxNeeds = { network: { allow: ['example.com'] }, mounts: [] };
      await m.ensureRunning(a, withExample);
      const on = await m.ensureRunning(a, {
        network: { allow: ['example.com', ...PACKAGES] },
        mounts: [],
      });
      expect(m.status(a)?.pendingRestart.network).toBe(false);
      expect((await run(on, PIP, 120_000)).stdout).toBe('1.17.0');

      // Off: smolvm can't remove sites live, so it waits for the next fresh start.
      await m.ensureRunning(a, withExample);
      expect(m.status(a)?.pendingRestart.network).toBe(true);
      await m.stop(a, 'apply network');
      const fresh = await m.ensureRunning(a, withExample);
      expect(m.status(a)?.pendingRestart.network).toBe(false);
      expect((await run(fresh, lookup('pypi.org'))).stdout).toBe('unresolved');
      expect((await run(fresh, probe('http://example.com/'))).stdout).toBe('reached');

      // On, for a sandbox started with no network at all: also at the next fresh start.
      const b = newAgent();
      await m.ensureRunning(b, NO_NET);
      const asked = await m.ensureRunning(b, WITH_PACKAGES);
      expect(m.status(b)?.pendingRestart.network).toBe(true);
      expect((await run(asked, lookup('pypi.org'))).stdout).toBe('unresolved');
      await m.stop(b, 'apply network');
      const restarted = await m.ensureRunning(b, WITH_PACKAGES);
      expect(m.status(b)?.pendingRestart.network).toBe(false);
      expect((await run(restarted, PIP, 120_000)).stdout).toBe('1.17.0');
    }, 300_000);
  });
}
