/**
 * Removes everything the S0 probes created: every VM and snapshot in both runtimes,
 * any runtime process still running, the runtime folder (~/Library/Caches/AlexAgent/rt,
 * and its parent if that's then empty), the scratch folder, and runtime leftovers in
 * $TMPDIR (`smolvm-guest-ram-*`). Then it checks that nothing is left.
 *
 *   bun apps/server/test/sandbox/s0/cleanup.ts            # keep the downloaded binaries
 *   bun apps/server/test/sandbox/s0/cleanup.ts --all      # remove them too
 */
import { readdir, rm, rmdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { drivers } from './drivers.ts';
import { RT_ROOT, SCRATCH, hostProcesses, log, run } from './lib.ts';

const all = process.argv.includes('--all');
const exists = (p: string) =>
  readdir(p).then(
    () => true,
    () => false,
  );

// 1. VMs and snapshots, through each runtime's own CLI (only if it's still unpacked).
for (const d of [drivers.smolvm(), drivers.microsandbox()]) {
  if (!(await exists(d.home)) || !(await exists(join(SCRATCH, 'dl')))) continue;
  for (const vm of await d.list()) {
    const r = await d.remove(vm.name);
    log(`${d.runtime}: removed ${vm.name}`, r.code === 0 ? 'ok' : r.stderr.trim());
  }
  if (d.runtime === 'microsandbox') {
    const snaps = await d.cli(['snapshot', 'list', '--format', 'json']);
    if (snaps.code === 0 && snaps.stdout.trim().startsWith('[')) {
      for (const s of JSON.parse(snaps.stdout) as { group?: string; name?: string }[]) {
        if (s.group && s.name)
          await d.cli(['snapshot', 'remove', '--force', `${s.group}:${s.name}`]);
      }
    }
  }
}

// 2. Any runtime process still alive (launched from the scratch folder).
for (const p of await hostProcesses()) {
  if (p.command.includes(join(SCRATCH, 'dl')) && p.pid !== process.pid) {
    process.kill(p.pid, 'SIGKILL');
    log(`killed leftover runtime process ${String(p.pid)}`);
  }
}

// 3. Folders.
await rm(RT_ROOT, { recursive: true, force: true });
const parent = dirname(RT_ROOT);
if ((await exists(parent)) && (await readdir(parent)).length === 0) await rmdir(parent);
if (all) await rm(SCRATCH, { recursive: true, force: true });
else {
  for (const entry of (await exists(SCRATCH)) ? await readdir(SCRATCH) : []) {
    if (entry !== 'dl') await rm(join(SCRATCH, entry), { recursive: true, force: true });
  }
}
for (const dir of [tmpdir(), '/private/tmp']) {
  for (const f of await readdir(dir)) {
    if (f.startsWith('smolvm-guest-ram-')) {
      await rm(join(dir, f), { force: true });
      log(`removed ${join(dir, f)}`);
    }
  }
}
for (const p of [
  '.smolvm',
  '.microsandbox',
  'Library/Application Support/smolvm',
  'Library/Caches/smolvm',
]) {
  if (await exists(join(homedir(), p)))
    log(`NOTE: ~/${p} exists (not created by these probes, left alone)`);
}

// 4. Check.
const left = (await hostProcesses()).filter((p) => p.command.includes(join(SCRATCH, 'dl')));
const tmpLeft = (await readdir(tmpdir())).filter((f) => /^(smolvm|msb|microsandbox|krun)/i.test(f));
const res = await run(['/bin/ls', '-A', SCRATCH], { PATH: '/usr/bin:/bin' });
console.log(
  JSON.stringify(
    {
      runtimeProcesses: left.length,
      runtimeFolderExists: await exists(RT_ROOT),
      scratchContents: res.stdout.split('\n').filter(Boolean),
      tmpdirRuntimeFiles: tmpLeft,
    },
    null,
    2,
  ),
);
