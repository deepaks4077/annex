/**
 * smolvm's VM program (`smolvm-bin`) can start a virtual machine only if its signature carries the
 * hypervisor permission (`com.apple.security.hypervisor`). The upstream 1.34.1 release is already
 * signed ad hoc with it, and files downloaded by Bun or git aren't marked as downloaded
 * (no `com.apple.quarantine`), so setup only checks both and never re-signs.
 */
import { spawnSync } from 'node:child_process';

export const HYPERVISOR_ENTITLEMENT = 'com.apple.security.hypervisor';

export type SignatureCheck = { ok: true; quarantined: boolean } | { ok: false; problem: string };

type Run = (cmd: string, args: string[]) => { code: number; out: string };

const run: Run = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
};

export function checkSmolvmSignature(binary: string, exec: Run = run): SignatureCheck {
  const sig = exec('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', binary]);
  if (sig.code !== 0)
    return { ok: false, problem: `smolvm's VM program isn't signed (${binary}).` };
  if (!sig.out.includes(HYPERVISOR_ENTITLEMENT))
    return {
      ok: false,
      problem: `smolvm's VM program is signed without the hypervisor permission, so Alex's computer can't start (${binary}).`,
    };
  const q = exec('/usr/bin/xattr', ['-p', 'com.apple.quarantine', binary]);
  return { ok: true, quarantined: q.code === 0 };
}
