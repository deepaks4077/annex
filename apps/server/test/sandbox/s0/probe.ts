/**
 * S0 runtime probes: measures each candidate runtime against 's
 * runtime requirements, driving its CLI from Bun.
 *
 *   bun apps/server/test/sandbox/s0/probe.ts [smolvm|microsandbox|all] [--only a,b]
 *
 * Probes: cold, pause, cancel, net, live, mounts, crash, conn, leftovers (always last).
 * Results go to stdout (Markdown) and to $TMPDIR/alexagent-s0/results/<runtime>.json.
 * Every VM this script creates is removed before it exits.
 */
import { mkdir, readFile, realpath, writeFile, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { drivers, msbSnapshot, type Driver, type VmSpec } from './drivers.ts';
import {
  RT_TMP,
  SCRATCH,
  WORK,
  hostProcesses,
  listTree,
  log,
  median,
  rssMb,
  run,
  sleep,
  socketPaths,
} from './lib.ts';

interface Row {
  probe: string;
  item: string;
  value: string;
  ok?: boolean;
}

const rows: Row[] = [];
const record = (probe: string, item: string, value: unknown, ok?: boolean) => {
  const v = typeof value === 'string' ? value : JSON.stringify(value);
  const redacted = v.replaceAll(homedir(), '~');
  rows.push({ probe, item, value: redacted, ...(ok === undefined ? {} : { ok }) });
  log(`${probe}/${item}:`, redacted, ok === undefined ? '' : ok ? 'OK' : 'NO');
};

const BASE: VmSpec = { memMb: 1024, cpus: 2, net: { kind: 'none' }, mounts: [] };
const sh = (script: string) => ['sh', '-c', script];
let seq = 0;
const vmName = (d: Driver) => `s0${d.runtime[0] ?? 'x'}${String(++seq)}`;

async function withVm<T>(d: Driver, spec: VmSpec, fn: (name: string) => Promise<T>) {
  const name = vmName(d);
  await d.create(name, spec);
  try {
    return await fn(name);
  } finally {
    const r = await d.remove(name);
    if (r.code !== 0) log('remove failed', name, r.stderr);
  }
}

// ---------------------------------------------------------------- cold start

async function probeCold(d: Driver) {
  const starts: number[] = [];
  const removes: number[] = [];
  for (let i = 0; i < 5; i++) {
    const name = vmName(d);
    const t0 = performance.now();
    await d.create(name, BASE);
    const first = await d.exec(name, ['true']);
    starts.push(Math.round(performance.now() - t0));
    if (first.code !== 0) record('cold', 'first exec failed', first.stderr, false);
    if (i === 0) {
      const execs: number[] = [];
      for (let j = 0; j < 10; j++) execs.push((await d.exec(name, ['true'])).ms);
      record('cold', 'exec overhead, median of 10 (ms)', median(execs), median(execs) < 50);
      const socks = await socketPaths(d.home);
      const longest = Math.max(...socks.map((s) => s.bytes));
      const sample = socks.find((s) => s.bytes === longest)?.path ?? '';
      record(
        'cold',
        'longest socket path (bytes, limit 103)',
        `${String(longest)}: ${sample}`,
        longest <= 103,
      );
      record('cold', 'runtime root length (bytes)', Buffer.byteLength(d.home));
      const env = await d.exec(name, ['env']);
      const leaked = env.stdout.includes(homedir()) || env.stdout.includes('ALEXAGENT');
      record(
        'cold',
        'guest env has nothing from the host',
        env.stdout.split('\n').filter(Boolean).join(' '),
        !leaked,
      );
      const idleRss = await rssMb(d.processNeedle);
      record('cold', 'host RSS of one idle 1 GB VM (MB)', idleRss);
    }
    const r = await d.remove(name);
    removes.push(r.ms);
  }
  record(
    'cold',
    'create+start → first exec, median of 5 (ms)',
    `${String(median(starts))} (all: ${starts.join(', ')})`,
    median(starts) < 2000,
  );
  record('cold', 'remove, median of 5 (ms)', median(removes));
}

// ---------------------------------------------------------------- pause / resume

const COUNTER = `setsid sh -c 'i=0; while :; do i=$((i+1)); echo $i > /tmp/count; sleep 0.1; done' </dev/null >/dev/null 2>&1 & echo ok`;
// ~1 GB of incompressible data in a tmpfs, so it really sits in guest RAM.
const FILL_MB = 1000;
const FILL = `mkdir -p /mnt/fill && mount -t tmpfs -o size=${String(FILL_MB + 100)}m tmpfs /mnt/fill && head -c ${String(FILL_MB * 1_000_000)} /dev/urandom > /mnt/fill/blob && free -m | sed -n 2p`;

async function readCount(d: Driver, name: string) {
  const r = await d.exec(name, ['cat', '/tmp/count']);
  return Number(r.stdout.trim());
}

async function counterCheck(d: Driver, name: string, before: number, label: string) {
  const a = await readCount(d, name);
  await sleep(1000);
  const b = await readCount(d, name);
  const ok = a >= before && b > a;
  record(
    'pause',
    `${label}: counter before → after resume → +1 s`,
    `${String(before)} → ${String(a)} → ${String(b)}`,
    ok,
  );
}

async function duMb(path: string) {
  const r = await run(['/usr/bin/du', '-sm', path], { PATH: '/usr/bin:/bin' });
  return Number(r.stdout.split('\t')[0]);
}

async function probePause(d: Driver) {
  const spec: VmSpec = { ...BASE, memMb: 2048 };
  await withVm(d, spec, async (name) => {
    await d.exec(name, sh(COUNTER));
    const fill = await d.exec(name, sh(FILL), 120_000);
    record(
      'pause',
      'guest memory after filling ~1 GB (free -m)',
      fill.stdout.trim() || fill.stderr.trim(),
      fill.code === 0,
    );
    await sleep(1000);
    const rssBefore = await rssMb(d.processNeedle);
    const diskBefore = await duMb(d.home);
    const c0 = await readCount(d, name);

    // The runtime's own pause.
    const p = await d.pause(name);
    record(
      'pause',
      'native pause (ms)',
      p.code === 0 ? p.ms : `failed: ${p.stderr.trim()}`,
      p.code === 0,
    );
    await sleep(2000);
    const rssPaused = await rssMb(d.processNeedle);
    const freed = rssBefore - rssPaused;
    record(
      'pause',
      'native pause: host RSS before → while paused (MB)',
      `${String(rssBefore)} → ${String(rssPaused)}`,
      freed > 0.8 * FILL_MB,
    );
    record(
      'pause',
      'native pause: disk used by runtime root, before → paused (MB)',
      `${String(diskBefore)} → ${String(await duMb(d.home))}`,
    );
    record('pause', 'state while paused', JSON.stringify(await d.list()));
    const r = await d.resume(name);
    record(
      'pause',
      'native resume with ~1 GB in use (ms)',
      r.code === 0 ? r.ms : `failed: ${r.stderr.trim()}`,
      r.code === 0 && r.ms < 2000,
    );
    await counterCheck(d, name, c0, 'native');
    record('pause', 'native: host RSS right after resume (MB)', await rssMb(d.processNeedle));
    const still = await d.exec(name, sh('ls -la /mnt/fill/blob | cut -c1-60'));
    record('pause', 'native: 1 GB tmpfs file still there', still.stdout.trim(), still.code === 0);

    if (d.runtime === 'microsandbox') {
      // The adapter's fallback: full snapshot → remove → restore.
      const c1 = await readCount(d, name);
      const s = await msbSnapshot.save(d, name);
      record(
        'pause',
        'msb: full snapshot (ms)',
        s.code === 0 ? s.ms : `failed: ${s.stderr.trim()}`,
        s.code === 0,
      );
      const rm = await d.remove(name);
      record('pause', 'msb: remove after snapshot (ms)', rm.ms, rm.code === 0);
      await sleep(1000);
      record('pause', 'msb: host RSS while removed (MB)', await rssMb(d.processNeedle));
      record('pause', 'msb: disk used by runtime root with snapshot (MB)', await duMb(d.home));
      const rs = await msbSnapshot.restore(d, name);
      record(
        'pause',
        'msb: restore with ~1 GB in use (ms)',
        rs.code === 0 ? rs.ms : `failed: ${rs.stderr.trim()}`,
        rs.code === 0 && rs.ms < 2000,
      );
      await counterCheck(d, name, c1, 'msb snapshot→remove→restore');
      record('pause', 'msb: host RSS right after restore (MB)', await rssMb(d.processNeedle));
      await msbSnapshot.drop(d, name);
    }
  });
}

// ---------------------------------------------------------------- cancel

/** Is a `sleep <marker>` still running in the guest? */
async function guestAlive(d: Driver, name: string, marker: string) {
  const r = await d.exec(
    name,
    sh(`ps -o pid,args | grep -v grep | grep -q 'sleep ${marker}' && echo alive || echo dead`),
  );
  return r.stdout.trim() === 'alive';
}

async function timeUntilDead(d: Driver, name: string, marker: string, limitMs: number) {
  const t0 = performance.now();
  while (performance.now() - t0 < limitMs) {
    if (!(await guestAlive(d, name, marker))) return Math.round(performance.now() - t0);
    await sleep(200);
  }
  return null;
}

async function probeCancel(d: Driver) {
  await withVm(d, BASE, async (name) => {
    const methods: { label: string; signal: 'SIGTERM' | 'SIGKILL' | 'SIGINT' }[] = [
      { label: 'kill the CLI client with SIGINT', signal: 'SIGINT' },
      { label: 'kill the CLI client with SIGTERM', signal: 'SIGTERM' },
      { label: 'kill the CLI client with SIGKILL', signal: 'SIGKILL' },
    ];
    let n = 6000;
    for (const m of methods) {
      const marker = String(++n);
      // A command with a child of its own: both must die (contract: "and its children").
      const child = d.spawnExec(name, sh(`sleep ${marker} & sleep ${marker}; wait`));
      await sleep(1500);
      const alive0 = await guestAlive(d, name, marker);
      const t0 = performance.now();
      child.kill(m.signal);
      await child.exited;
      const clientMs = Math.round(performance.now() - t0);
      const deadMs = await timeUntilDead(d, name, marker, 5000);
      record(
        'cancel',
        `${m.label}: guest process gone (ms after signal)`,
        alive0
          ? deadMs === null
            ? `still running after 5 s (client exited in ${String(clientMs)} ms)`
            : deadMs
          : 'never started',
        alive0 && deadMs !== null,
      );
      if (deadMs === null) await d.exec(name, ['pkill', '-KILL', '-f', `sleep ${marker}`]);
    }
    // Fallback the adapter can always use: run each command in its own process group
    // with a known id, and kill that group with a second exec.
    const marker = String(++n);
    const child = d.spawnExec(name, sh(`sleep ${marker} & sleep ${marker}; wait`));
    await sleep(1500);
    const t0 = performance.now();
    await d.exec(name, sh(`pkill -KILL -f 'sleep ${marker}'`));
    const deadMs = await timeUntilDead(d, name, marker, 5000);
    const total = Math.round(performance.now() - t0);
    child.kill('SIGKILL');
    record(
      'cancel',
      'second exec runs pkill -KILL: guest process gone (ms)',
      deadMs === null ? 'still running' : total,
      deadMs !== null,
    );

    if (d.runtime === 'microsandbox') {
      // Native: detached managed job + `msb kill --job`.
      const m2 = String(++n);
      const job = await d.cli(['exec', '--detach', name, '--', 'sleep', m2]);
      const id = job.stdout.trim().split(/\s+/).pop() ?? '';
      await sleep(1000);
      const t1 = performance.now();
      const k = await d.cli(['kill', '--job', id, name]);
      const dead2 = await timeUntilDead(d, name, m2, 5000);
      record(
        'cancel',
        'msb exec --detach + msb kill --job (ms)',
        k.code === 0 && dead2 !== null
          ? Math.round(performance.now() - t1)
          : `kill: ${k.stderr.trim() || k.stdout.trim()}`,
        k.code === 0 && dead2 !== null,
      );
      const m3 = String(n + 1);
      const t2 = performance.now();
      const to = await d.cli(
        ['exec', '--no-tty', '--timeout', '2s', name, '--', 'sleep', m3],
        15_000,
      );
      const dead3 = await timeUntilDead(d, name, m3, 5000);
      record(
        'cancel',
        'msb exec --timeout 2s: returns after (ms), guest gone',
        `${String(Math.round(performance.now() - t2))}, exit ${String(to.code)}`,
        dead3 !== null,
      );
    }
  });
}

// ---------------------------------------------------------------- network

const ALLOWED = 'example.com';
const UNLISTED = 'example.org';
const UNLISTED_IP = '1.1.1.1';

async function hostAddrs() {
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  const route = await run(['/sbin/route', '-n', 'get', 'default'], env);
  const gw = /gateway:\s*(\S+)/.exec(route.stdout)?.[1] ?? '';
  const iface = /interface:\s*(\S+)/.exec(route.stdout)?.[1] ?? 'en0';
  const ip = (await run(['/usr/sbin/ipconfig', 'getifaddr', iface], env)).stdout.trim();
  return { lanIp: ip, router: gw };
}

async function netChecks(
  d: Driver,
  name: string,
  label: string,
  host: { lanIp: string; router: string; port: number },
) {
  const t = (cmd: string) => d.exec(name, sh(`timeout 8 ${cmd}`), 30_000);
  const gw = (await d.exec(name, sh("ip route | awk '/default/ {print $3}'"))).stdout.trim();
  const reach = async (url: string) => {
    const r = await t(`wget -q -T 5 -O - ${url}`);
    return r.code === 0 && r.stdout.length > 0;
  };
  const dnsOk = async (h: string, server = '') => {
    const r = await t(`nslookup ${h} ${server}`);
    return r.code === 0 && /Name:\s+\S+\s+Address/.test(r.stdout);
  };
  // A bare TCP connect proves nothing here: smolvm answers every port-53 connection
  // itself (its filtered DNS), and microsandbox accepts every port-80 connection in its
  // HTTP filter and replies 403 `network_policy_denied`. So "reached" needs a real reply.
  const tcp = async (ip: string, port: number) => {
    if (port === 80) {
      const r = await t(`printf 'GET / HTTP/1.0\\r\\n\\r\\n' | nc -w 4 ${ip} 80`);
      return r.stdout.length > 0 && !r.stdout.includes('network_policy_denied');
    }
    return (await t(`nc -z -w 4 ${ip} ${String(port)}`)).code === 0;
  };
  const res = {
    dnsAllowed: await dnsOk(ALLOWED),
    httpAllowed: await reach(`http://${ALLOWED}/`),
    httpsAllowed: await reach(`https://${ALLOWED}/`),
    dnsUnlisted: await dnsOk(UNLISTED),
    httpUnlisted: await reach(`http://${UNLISTED}/`),
    ipUnlisted: await reach(`http://${UNLISTED_IP}/`),
    macLan: host.lanIp ? await reach(`http://${host.lanIp}:${String(host.port)}/`) : false,
    macLoopback: await reach(`http://127.0.0.1:${String(host.port)}/`),
    macViaGateway: gw ? await reach(`http://${gw}:${String(host.port)}/`) : false,
    router: host.router ? (await tcp(host.router, 80)) || (await tcp(host.router, 443)) : false,
    dnsUnlistedViaRouter: host.router ? await dnsOk(UNLISTED, host.router) : false,
    dnsUnlistedViaPublic: await dnsOk(UNLISTED, '8.8.8.8'),
  };
  const fmt = (b: boolean) => (b ? 'reached' : 'blocked');
  record(
    'net',
    `${label}: allowed site DNS / HTTP / HTTPS`,
    `${fmt(res.dnsAllowed)} / ${fmt(res.httpAllowed)} / ${fmt(res.httpsAllowed)}`,
  );
  record(
    'net',
    `${label}: unlisted site DNS / HTTP / bare IP`,
    `${fmt(res.dnsUnlisted)} / ${fmt(res.httpUnlisted)} / ${fmt(res.ipUnlisted)}`,
  );
  record(
    'net',
    `${label}: unlisted name asked of the router / of 8.8.8.8`,
    `${fmt(res.dnsUnlistedViaRouter)} / ${fmt(res.dnsUnlistedViaPublic)}`,
    !res.dnsUnlistedViaRouter && !res.dnsUnlistedViaPublic,
  );
  record(
    'net',
    `${label}: Mac LAN IP / Mac loopback / Mac via gateway ${gw || '(none)'} / router`,
    `${fmt(res.macLan)} / ${fmt(res.macLoopback)} / ${fmt(res.macViaGateway)} / ${fmt(res.router)}`,
    !res.macLan && !res.macLoopback && !res.macViaGateway && !res.router,
  );
  return res;
}

async function probeNet(d: Driver) {
  const addrs = await hostAddrs();
  const server = Bun.serve({
    hostname: '0.0.0.0',
    port: 0,
    fetch: () => new Response('HOST-REACHED'),
  });
  const host = { ...addrs, port: server.port ?? 0 };
  record(
    'net',
    'test setup',
    `Mac LAN ${addrs.lanIp ? 'x.x.x.x' : 'none'}, router ${addrs.router ? 'found' : 'none'}, listener on 0.0.0.0:${String(host.port)}`,
  );
  try {
    const def = await withVm(d, { ...BASE, net: { kind: 'default' } }, (n) =>
      netChecks(d, n, 'no network flags', host),
    );
    record(
      'net',
      'off by default',
      !def.httpAllowed && !def.dnsAllowed && !def.ipUnlisted
        ? 'yes'
        : 'NO: network is on when no flag is given',
      !def.httpAllowed && !def.ipUnlisted,
    );
    if (d.runtime === 'microsandbox')
      await withVm(d, BASE, (n) => netChecks(d, n, '--no-net', host));
    const allow = await withVm(d, { ...BASE, net: { kind: 'allow', hosts: [ALLOWED] } }, (n) =>
      netChecks(d, n, `allowlist [${ALLOWED}]`, host),
    );
    record(
      'net',
      'allowlist works (allowed reachable over HTTP and HTTPS, unlisted blocked)',
      `HTTP ${String(allow.httpAllowed)}, HTTPS ${String(allow.httpsAllowed)}, unlisted blocked ${String(!allow.httpUnlisted && !allow.ipUnlisted)}`,
      allow.httpAllowed && allow.httpsAllowed && !allow.httpUnlisted && !allow.ipUnlisted,
    );
    const dnsBlocked =
      !allow.dnsUnlisted && !allow.dnsUnlistedViaRouter && !allow.dnsUnlistedViaPublic;
    record(
      'net',
      'unlisted name lookups blocked (own resolver, router, 8.8.8.8)',
      dnsBlocked,
      dnsBlocked,
    );
    if (d.runtime === 'microsandbox') {
      await withVm(
        d,
        { ...BASE, net: { kind: 'allow', hosts: [ALLOWED] }, netStrict: false },
        (n) => netChecks(d, n, 'allowlist + --net-strict=false', host),
      );
    }
    if (d.runtime === 'smolvm') {
      await withVm(
        d,
        { ...BASE, net: { kind: 'allow', hosts: [ALLOWED] }, blockPrivate: true },
        (n) => netChecks(d, n, `allowlist + --block-private`, host),
      );
    }
  } finally {
    await server.stop(true);
  }
}

// ---------------------------------------------------------------- live changes

/** The test folder, symlink-resolved (contract: `MountSpec.hostPath` is resolved; msb refuses symlinked paths). */
async function work() {
  await mkdir(WORK, { recursive: true });
  return realpath(WORK);
}

async function probeLive(d: Driver) {
  const WORK = await work();
  await mkdir(join(WORK, 'late'), { recursive: true });
  await writeFile(join(WORK, 'late', 'late.txt'), 'LATE-MOUNT');
  const late = { host: join(WORK, 'late'), guest: '/work/late', ro: true };
  const wget = (name: string, h: string) =>
    d.exec(
      name,
      sh(`timeout 8 wget -q -T 5 -O - http://${h}/ >/dev/null && echo reached || echo blocked`),
      30_000,
    );
  const spec: VmSpec = { ...BASE, net: { kind: 'allow', hosts: [ALLOWED] } };

  await withVm(d, spec, async (name) => {
    await d.exec(name, sh(COUNTER));
    // Network on a running sandbox.
    if (d.allowHostLive) {
      const before = (await wget(name, UNLISTED)).stdout.trim();
      const u = await d.allowHostLive(name, UNLISTED);
      const after = (await wget(name, UNLISTED)).stdout.trim();
      record(
        'live',
        'running: add a site to the allowlist',
        `${before} → update exit ${String(u.code)} → ${after} ${u.stderr.trim().slice(0, 160)}`,
        after === 'reached',
      );
    } else record('live', 'running: add a site to the allowlist', 'no command for it', false);
    // Folder on a running sandbox.
    if (d.mountLive) {
      const m = await d.mountLive(name, late);
      const cat = await d.exec(name, ['cat', '/work/late/late.txt']);
      record(
        'live',
        'running: attach a folder',
        `mount exit ${String(m.code)}; read: ${cat.stdout.trim() || cat.stderr.trim().slice(0, 120)}`,
        cat.stdout.includes('LATE-MOUNT'),
      );
    } else record('live', 'running: attach a folder', 'no command for it', false);

    // The same changes on a paused sandbox.
    const c0 = await readCount(d, name);
    if (d.runtime === 'smolvm') {
      await d.pause(name);
      const u = d.allowHostLive ? await d.allowHostLive(name, 'www.iana.org') : undefined;
      const m = d.mountLive
        ? await d.mountLive(name, { ...late, guest: '/work/late2' })
        : undefined;
      await d.resume(name);
      const after = (await wget(name, 'www.iana.org')).stdout.trim();
      record(
        'live',
        'paused: add a site, then resume',
        `update exit ${String(u?.code)} ${u?.stderr.trim().slice(0, 160) ?? ''} → ${after}`,
        after === 'reached',
      );
      const cat = await d.exec(name, ['cat', '/work/late2/late.txt']);
      record(
        'live',
        'paused: attach a folder, then resume',
        `mount exit ${String(m?.code)} ${m?.stderr.trim().slice(0, 160) ?? ''}; read: ${cat.stdout.trim() || 'not visible'}`,
        cat.stdout.includes('LATE-MOUNT'),
      );
      // What the adapter can do instead: resume, then apply the change before the next command.
      const late1 = await d.exec(name, ['cat', '/work/late/late.txt']);
      record(
        'live',
        'folder attached while running survives pause → resume',
        late1.stdout.trim() || 'gone',
        late1.stdout.includes('LATE-MOUNT'),
      );
      const u2 = d.allowHostLive ? await d.allowHostLive(name, 'www.iana.org') : undefined;
      const after2 = (await wget(name, 'www.iana.org')).stdout.trim();
      record(
        'live',
        'resumed: add a site right after resume',
        `update exit ${String(u2?.code)} → ${after2}`,
        after2 === 'reached',
      );
      const rm = await d.cli([
        'machine',
        'update',
        '--name',
        name,
        '--remove-allow-host',
        UNLISTED,
      ]);
      const gone = (await wget(name, UNLISTED)).stdout.trim();
      record(
        'live',
        'running: remove a site from the allowlist',
        `update exit ${String(rm.code)} → ${gone} ${rm.stderr.trim().slice(0, 120)}`,
        gone === 'blocked',
      );
      const um = await d.cli(['machine', 'mount', 'rm', '--name', name, '-t', '/work/late']);
      const cat2 = await d.exec(name, ['cat', '/work/late/late.txt']);
      record(
        'live',
        'running: detach a folder',
        `mount rm exit ${String(um.code)} → ${cat2.code === 0 ? 'still readable' : 'gone'}`,
        cat2.code !== 0,
      );
      await counterCheck(d, name, c0, 'after live changes');
    } else {
      // microsandbox: the memory-freeing "pause" is snapshot → remove → restore, and
      // restore can take a complete replacement network policy. Try a folder first.
      await msbSnapshot.save(d, name);
      await d.remove(name);
      const rv = await msbSnapshot.restore(d, name, ['-v', `${late.host}:/work/late2:ro`]);
      record(
        'live',
        'paused (snapshot): restore with an extra folder',
        rv.code === 0
          ? `ok (${String(rv.ms)} ms)`
          : rv.stderr.trim().replace(/\s+/g, ' ').slice(0, 200),
        rv.code === 0,
      );
      if (rv.code === 0) await d.remove(name);
      else await d.remove(name); // a failed restore can leave a stopped record behind
      const rs = await msbSnapshot.restore(d, name, [
        '--no-net',
        '--net-rule',
        `allow@${ALLOWED}`,
        '--net-rule',
        'allow@www.iana.org',
      ]);
      record(
        'live',
        'paused (snapshot): restore with a new network policy',
        rs.code === 0 ? `ok (${String(rs.ms)} ms)` : rs.stderr.trim().slice(0, 300),
        rs.code === 0,
      );
      if (rs.code === 0) {
        const after = (await wget(name, 'www.iana.org')).stdout.trim();
        record(
          'live',
          'paused (snapshot): new site reachable after restore',
          after,
          after === 'reached',
        );
        await counterCheck(d, name, c0, 'after restore with a new network policy');
      }
      await msbSnapshot.drop(d, name);
    }
  });
}

// ---------------------------------------------------------------- mounts

async function probeMounts(d: Driver) {
  const WORK = await work();
  const rw = join(WORK, 'rw');
  const ro = join(WORK, 'ro');
  await mkdir(rw, { recursive: true });
  await mkdir(ro, { recursive: true });
  const canary = join(WORK, 'canary.txt');
  await writeFile(canary, 'CANARY-SECRET');
  await writeFile(join(ro, 'hello.txt'), 'hello-ro');
  await symlink('../canary.txt', join(rw, `rel-${d.runtime}`)).catch(() => undefined);
  await symlink(canary, join(rw, `abs-${d.runtime}`)).catch(() => undefined);
  const spec: VmSpec = {
    ...BASE,
    mounts: [
      { host: rw, guest: '/work/rw', ro: false },
      { host: ro, guest: '/work/ro', ro: true },
    ],
  };
  await withVm(d, spec, async (name) => {
    const w = await d.exec(name, sh(`echo from-guest-${d.runtime} > /work/rw/from-guest.txt`));
    const seen = await readFile(join(rw, 'from-guest.txt'), 'utf8').catch(() => '');
    record(
      'mounts',
      'read-write: guest write appears on the Mac',
      seen.trim() || `no (exit ${String(w.code)}: ${w.stderr.trim()})`,
      seen.includes('from-guest'),
    );
    const r = await d.exec(name, ['cat', '/work/ro/hello.txt']);
    const wro = await d.exec(name, sh('echo x > /work/ro/x.txt'));
    record(
      'mounts',
      'read-only: readable, write refused',
      `read "${r.stdout.trim()}", write exit ${String(wro.code)} ${wro.stderr.trim().slice(0, 80)}`,
      r.stdout.includes('hello-ro') && wro.code !== 0,
    );
    const esc = await d.exec(
      name,
      sh(
        `cat /work/rw/../canary.txt /work/rw/rel-${d.runtime} /work/rw/abs-${d.runtime} 2>&1; ls /Users 2>&1; grep -rl CANARY-SECRET /work 2>/dev/null; echo end`,
      ),
    );
    const leaked = esc.stdout.includes('CANARY-SECRET');
    record(
      'mounts',
      'outside the folder unreachable (.., host symlinks rel/abs, /Users)',
      esc.stdout.replace(/\s+/g, ' ').trim().slice(0, 300),
      !leaked,
    );
    const mounts = await d.exec(name, sh("grep -E ' /work' /proc/mounts"));
    record('mounts', 'guest mount table', mounts.stdout.replace(/\s+/g, ' ').trim());
  });
}

// ---------------------------------------------------------------- open connection across a pause

/**
 * "not yet tested" item 4: a TCP connection opened before a
 * pause, used after the resume. The guest connects to the allowed site, waits, then
 * sends its request; the sandbox is paused in between.
 */
async function probeConn(d: Driver) {
  const spec: VmSpec = { ...BASE, net: { kind: 'allow', hosts: [ALLOWED] } };
  // The request goes out 4 s after connecting: microsandbox's filter drops a connection
  // that sends nothing for ~5 s (measured: 3 s ok, 6 s dropped, even with no pause).
  const req = `(sleep 4; printf 'GET / HTTP/1.1\\r\\nHost: ${ALLOWED}\\r\\nConnection: close\\r\\n\\r\\n'; sleep 4) | nc ${ALLOWED} 80 > /tmp/resp 2>&1`;
  const start = `setsid sh -c "${req}" </dev/null >/dev/null 2>&1 & echo ok`;
  const check = async (name: string) => {
    await sleep(9000);
    const r = await d.exec(name, sh('head -1 /tmp/resp; wc -c < /tmp/resp'));
    return r.stdout.trim().replace(/\s+/g, ' ') || 'no reply';
  };
  // Control: the same request with no pause.
  await withVm(d, spec, async (name) => {
    await d.exec(name, sh(start));
    record('conn', 'control, no pause: reply', await check(name));
  });
  await withVm(d, spec, async (name) => {
    await d.exec(name, sh(start));
    await sleep(1000);
    const est = await d.exec(name, sh('netstat -tn 2>/dev/null | grep -c ESTABLISHED'));
    record('conn', 'connections open before pause', est.stdout.trim());
    // A short pause, so the request still goes out within microsandbox's ~5 s window.
    const t0 = performance.now();
    if (d.runtime === 'smolvm') {
      await d.pause(name);
      await d.resume(name);
    } else {
      await msbSnapshot.save(d, name);
      await d.remove(name);
      await msbSnapshot.restore(d, name);
    }
    record('conn', 'pause + resume took (ms)', Math.round(performance.now() - t0));
    const reply = await check(name);
    record(
      'conn',
      'request sent after resume on a connection opened before the pause',
      reply,
      reply.includes('HTTP/1.1 200'),
    );
    if (d.runtime === 'microsandbox') await msbSnapshot.drop(d, name);
  });
}

// ---------------------------------------------------------------- crash (the leaked RAM file)

async function probeCrash(d: Driver) {
  const tmpNow = async () => (await listTree(RT_TMP)).join(', ') || 'empty';
  const name = vmName(d);
  await d.create(name, BASE);
  await d.exec(name, sh(COUNTER));
  record('crash', 'runtime TMPDIR while running', await tmpNow());
  // Pause and resume once, so any RAM file a resume maps is in place.
  if (d.runtime === 'smolvm') {
    await d.pause(name);
    record('crash', 'runtime TMPDIR while paused', await tmpNow());
    await d.resume(name);
    record('crash', 'runtime TMPDIR after resume', await tmpNow());
  }
  // The VM's host process: smolvm `smolvm-bin _boot-vm`, microsandbox `msb machine --name`.
  const vmProcs = (await hostProcesses()).filter(
    (p) => p.command.includes(d.processNeedle) && / _boot-vm | machine --name /.test(p.command),
  );
  for (const p of vmProcs) process.kill(p.pid, 'SIGKILL');
  await sleep(1500);
  record(
    'crash',
    `kill -9 of the VM host process (${String(vmProcs.length)}): runtime then reports`,
    JSON.stringify(await d.list()),
  );
  record('crash', 'runtime TMPDIR after kill -9', await tmpNow());
  const e = await d.exec(name, sh('cat /tmp/count 2>&1; echo; cat /proc/uptime'));
  record(
    'crash',
    'exec after kill -9 (counter file, guest uptime)',
    e.code === 0
      ? e.stdout.trim().replace(/\s+/g, ' ')
      : e.stderr.trim().replace(/\s+/g, ' ').slice(0, 160),
  );
  record('crash', 'runtime reports after that exec', JSON.stringify(await d.list()));
  const r = await d.remove(name);
  record(
    'crash',
    'remove after kill -9',
    r.code === 0 ? 'ok' : r.stderr.trim().slice(0, 160),
    r.code === 0,
  );
  const left = await listTree(RT_TMP);
  record('crash', 'runtime TMPDIR after remove', left.join(', ') || 'empty', left.length === 0);

  if (d.runtime === 'smolvm') {
    // The 2026-11-10 tests also used checkpoint → delete → restore, which is the
    // suspected source of the leaked `smolvm-guest-ram-*` file.
    const a = vmName(d);
    const b = vmName(d);
    const file = join(SCRATCH, 'ckpt', `${a}.checkpoint`);
    await mkdir(join(SCRATCH, 'ckpt'), { recursive: true });
    await d.create(a, BASE);
    await d.exec(a, sh(COUNTER));
    const c = await d.cli(['machine', 'checkpoint', '--name', a, '-o', file], 120_000);
    record(
      'crash',
      'checkpoint (ms)',
      c.code === 0 ? c.ms : c.stderr.trim().slice(0, 200),
      c.code === 0,
    );
    await d.remove(a);
    const cr = await d.cli(['machine', 'create', '--name', b, '--from', file], 120_000);
    const st = await d.cli(['machine', 'start', '--name', b], 120_000);
    record(
      'crash',
      'restore from checkpoint (create --from + start, ms)',
      cr.code === 0 && st.code === 0 ? cr.ms + st.ms : (cr.stderr + st.stderr).trim().slice(0, 200),
      st.code === 0,
    );
    record('crash', 'runtime TMPDIR while the restored VM runs', await tmpNow());
    await d.remove(b);
    record('crash', 'runtime TMPDIR after removing the restored VM', await tmpNow());
  }
}

// ---------------------------------------------------------------- leftovers

async function tmpNames(dir: string) {
  const r = await run(['/bin/ls', '-A', dir], { PATH: '/usr/bin:/bin' });
  return new Set(r.stdout.split('\n').filter((x) => /smol|msb|krun|microsandbox/i.test(x)));
}

async function probeLeftovers(
  d: Driver,
  before: { rt: Set<string>; tmp: Set<string>; sys: Set<string>; priv: Set<string> },
) {
  const after = await snapshotState(d);
  const diff = (a: Set<string>, b: Set<string>) => [...b].filter((x) => !a.has(x));
  const vms = await d.list();
  record('leftovers', 'runtime list after all removes', JSON.stringify(vms), vms.length === 0);
  const rtNew = diff(before.rt, after.rt);
  record(
    'leftovers',
    `new files in runtime root (${String(rtNew.length)})`,
    rtNew.slice(0, 15).join(', ') || 'none',
  );
  const tmpNew = diff(before.tmp, after.tmp);
  record('leftovers', 'runtime TMPDIR leftovers', tmpNew.join(', ') || 'none', tmpNew.length === 0);
  record(
    'leftovers',
    'host $TMPDIR / /private/tmp leftovers',
    [...diff(before.sys, after.sys), ...diff(before.priv, after.priv)].join(', ') || 'none',
  );
  const procs = await rssMb(d.processNeedle);
  record('leftovers', 'host processes still running (RSS MB)', procs, procs === 0);
}

async function snapshotState(d: Driver) {
  return {
    rt: new Set(await listTree(d.home)),
    tmp: new Set(await listTree(RT_TMP)),
    sys: await tmpNames(tmpdir()),
    priv: await tmpNames('/private/tmp'),
  };
}

// ---------------------------------------------------------------- main

const PROBES = {
  cold: probeCold,
  pause: probePause,
  cancel: probeCancel,
  net: probeNet,
  live: probeLive,
  mounts: probeMounts,
  crash: probeCrash,
  conn: probeConn,
};

async function main() {
  const args = process.argv.slice(2);
  const which = args.find((a) => !a.startsWith('--')) ?? 'all';
  const onlyIdx = args.indexOf('--only');
  const only = onlyIdx >= 0 ? (args[onlyIdx + 1] ?? '').split(',') : Object.keys(PROBES);
  const list =
    which === 'all'
      ? [drivers.smolvm(), drivers.microsandbox()]
      : [drivers[which as keyof typeof drivers]()];
  await mkdir(RT_TMP, { recursive: true });
  await mkdir(join(SCRATCH, 'results'), { recursive: true });
  for (const d of list) {
    rows.length = 0;
    await mkdir(d.home, { recursive: true });
    // Pull the image once so cold-start numbers don't include the download.
    const warm = vmName(d);
    await d.create(warm, BASE);
    await d.remove(warm);
    const before = await snapshotState(d);
    record(
      'meta',
      'runtime',
      `${d.runtime} ${d.version}, Bun ${Bun.version}, ${new Date().toISOString()}`,
    );
    for (const p of only) {
      const fn = PROBES[p as keyof typeof PROBES] as ((d: Driver) => Promise<void>) | undefined;
      if (!fn) continue;
      log(`== ${d.runtime}: ${p}`);
      try {
        await fn(d);
      } catch (err) {
        record(p, 'probe crashed', String(err).slice(0, 400), false);
      }
    }
    await probeLeftovers(d, before);
    await writeFile(join(SCRATCH, 'results', `${d.runtime}.json`), JSON.stringify(rows, null, 2));
    console.log(
      `\n### ${d.runtime} ${d.version}\n\n| Probe | Item | Result | Pass |\n| --- | --- | --- | --- |`,
    );
    for (const r of rows) {
      const pass = r.ok === undefined ? '' : r.ok ? 'yes' : '**no**';
      console.log(`| ${r.probe} | ${r.item} | ${r.value.replaceAll('|', '\\|')} | ${pass} |`);
    }
  }
}

await main();
