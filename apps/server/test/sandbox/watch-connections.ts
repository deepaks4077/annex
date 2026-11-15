/**
 * Proof of "no registry contact" for a real-VM run: samples every network connection
 * held by smolvm processes (the CLI and each VM's host process, which also carries the
 * guests' traffic) every 250 ms, then reports the remote addresses seen. Any address of
 * a registry host (resolved by DNS only; never contacted here) fails the check.
 *
 *   bun apps/server/test/sandbox/watch-connections.ts -- <command…>
 *   e.g. bun apps/server/test/sandbox/watch-connections.ts -- env ALEXAGENT_REAL_VM=1 bun test apps/server/test/sandbox/real-
 */
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';

const REGISTRY_HOSTS = [
  'registry-1.docker.io',
  'auth.docker.io',
  'production.cloudfront.docker.com',
  'index.docker.io',
  'public.ecr.aws',
  'ghcr.io',
];
const sep = process.argv.indexOf('--');
const command = process.argv.slice(sep >= 0 ? sep + 1 : 2); // bun may drop the --
if (command.length === 0) throw new Error('usage: watch-connections.ts -- <command…>');

const registryIps = new Map<string, string>();
for (const h of REGISTRY_HOSTS) {
  for (const a of await lookup(h, { all: true }).catch(() => [])) registryIps.set(a.address, h);
}

const seen = new Map<string, number>();
let samples = 0;
const sample = async () => {
  const p = spawn('/usr/sbin/lsof', ['-nP', '-i', '-a', '-c', 'smolvm'], {
    env: { PATH: '/usr/bin:/bin:/usr/sbin' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  let out = '';
  p.stdout.on('data', (d: Buffer) => (out += d.toString()));
  await new Promise((r) => p.on('close', r));
  samples++;
  for (const line of out.split('\n').slice(1)) {
    const m = /->\[?([0-9a-f.:]+?)\]?:(\d+)/i.exec(line);
    if (m?.[1]) seen.set(`${m[1]}:${m[2] ?? ''}`, (seen.get(`${m[1]}:${m[2] ?? ''}`) ?? 0) + 1);
  }
};

const child = spawn(command[0] ?? '', command.slice(1), { stdio: 'inherit' });
const watch = { running: true };
const loop = (async () => {
  while (watch.running) {
    await sample();
    await new Promise((r) => setTimeout(r, 250));
  }
})();
const code = await new Promise<number | null>((r) => child.on('exit', r));
watch.running = false;
await loop;

const remotes = [...seen.keys()].sort();
const registry = remotes.filter((r) => registryIps.has(r.replace(/:\d+$/, '')));
console.log(`\n[watch] ${String(samples)} samples of smolvm connections`);
console.log(`[watch] remote addresses seen: ${remotes.length ? remotes.join(', ') : 'none'}`);
console.log(
  `[watch] registry addresses (${[...new Set(registryIps.values())].join(', ')}): ${
    registry.length ? registry.join(', ') : 'none'
  }`,
);
process.exit(registry.length ? 1 : (code ?? 1));
