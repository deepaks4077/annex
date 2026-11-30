/** The one mount and the starting directory used by the runner, approvals and SharedFiles. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isWithin } from '../files/share-policy.ts';
import { realSharePath } from '../runtime/share-paths.ts';
import { DEFAULT_NEEDS } from '../tools/types.ts';
import type { SandboxNeeds } from '../tools/sandbox/contract.ts';

export const workdirOf = (): string => '/home/alex';

export function workspaceNeeds(stagingDir: string, dataDir: string) {
  const staging = realSharePath(stagingDir);
  const data = realSharePath(dataDir);
  if (isWithin(staging, data) || isWithin(data, staging))
    throw new Error('STAGING_DIR must be outside the data folder, and not contain it (D21)');
  return (id: string): SandboxNeeds => {
    const hostPath = join(staging, id, 'in');
    mkdirSync(hostPath, { recursive: true, mode: 0o700 });
    if (realSharePath(hostPath) !== hostPath) throw new Error('Invalid hand-over folder');
    return { ...DEFAULT_NEEDS, mounts: [{ hostPath, guestPath: '/work/.in', readOnly: true }] };
  };
}
