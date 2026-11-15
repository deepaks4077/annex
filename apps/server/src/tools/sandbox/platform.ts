/**
 * Setup step 0, "Checking this Mac". It runs `sysctl` and `sw_vers`, and
 * only tools/sandbox may start processes, so it lives here; the Keychain check comes from runtime/.
 *
 * - Apple silicon: `sysctl -n hw.optional.arm64` (1 also under Rosetta, where `process.arch` lies).
 * - macOS version: `sw_vers -productVersion`.
 * - Virtual machines allowed: `sysctl -n kern.hv_support`, macOS's own "Hypervisor.framework is
 *   usable here" flag. It's the cheapest probe: no VM is started, and it is 0 inside most VMs and where
 *   the hypervisor is unavailable. (smolvm needs exactly that framework.)
 * - Free disk: `statfs` on the data and sandbox folders (the nearest existing parent), the smaller.
 * - Keychain: a read of an item that doesn't exist must not throw.
 */
import { statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { PlatformInfo } from '@alexagent/protocol';
import { keychainUsable } from '../../runtime/secrets.ts';
import { runProcess } from './process.ts';

/** step 0 [assumption]. */
export const MIN_FREE_DISK_GB = 5;

export type PlatformProbes = {
  sysctl(name: string): Promise<string | null>;
  macosVersion(): Promise<string | null>;
  freeBytes(path: string): Promise<number | null>;
  keychainUsable(): Promise<boolean>;
};

async function run(cmd: string[]): Promise<string | null> {
  try {
    const r = await runProcess(cmd, { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, { timeoutMs: 5000 });
    return r.code === 0 ? new TextDecoder().decode(r.stdout).trim() : null;
  } catch {
    return null;
  }
}

export const macProbes: PlatformProbes = {
  sysctl: (name) => run(['/usr/sbin/sysctl', '-n', name]),
  macosVersion: () => run(['/usr/bin/sw_vers', '-productVersion']),
  async freeBytes(path) {
    for (let p = path; ; p = dirname(p)) {
      try {
        const s = await statfs(p);
        return s.bavail * s.bsize;
      } catch {
        if (dirname(p) === p) return null;
      }
    }
  },
  keychainUsable,
};

export async function checkPlatform(
  folders: string[],
  probes: PlatformProbes = macProbes,
): Promise<PlatformInfo> {
  const [arm64, hv, macos, keychain, ...free] = await Promise.all([
    probes.sysctl('hw.optional.arm64'),
    probes.sysctl('kern.hv_support'),
    probes.macosVersion(),
    probes.keychainUsable(),
    ...folders.map((f) => probes.freeBytes(f)),
  ]);
  const known = free.filter((b): b is number => typeof b === 'number');
  const freeDiskGb = known.length ? Math.round((Math.min(...known) / 1e9) * 10) / 10 : null;
  const appleSilicon = arm64 === '1';
  const virtualization = hv === null ? null : hv === '1';
  const enoughDisk = freeDiskGb === null || freeDiskGb >= MIN_FREE_DISK_GB;
  return {
    appleSilicon,
    macos,
    virtualization,
    freeDiskGb,
    enoughDisk,
    keychain,
    ok: appleSilicon && virtualization !== false && enoughDisk && keychain,
  };
}
