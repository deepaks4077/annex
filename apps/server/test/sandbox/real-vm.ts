/**
 * Helpers for the opt-in real-VM tests (ALEXAGENT_REAL_VM=1).
 *
 * smolvm and the sandbox image come from the shared dev folder,
 * `~/Library/Application Support/AlexAgent Dev/` (src/tools/sandbox/local-runtime.ts).
 * Each test file uses its own throwaway runtime folder, `/tmp/aart-t-<6 chars>`: short,
 * because smolvm's socket paths are runtimeDir + 56 bytes and macOS allows 103.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BaseImage } from '../../src/tools/sandbox/image.ts';
import { sandboxImage, smolvmCli, smolvmDir } from '../../src/tools/sandbox/local-runtime.ts';
import type { AgentId } from '../../src/tools/sandbox/contract.ts';
import type { RealSandboxManager } from '../../src/tools/sandbox/manager.ts';
import type { SandboxRuntime } from '../../src/tools/sandbox/runtime.ts';

export const devSmolvmCli = () => smolvmCli();

/** True when real-VM tests should run: opted in and the dev binary is present. */
export function realVmEnabled(): boolean {
  if (process.env.ALEXAGENT_REAL_VM !== '1') return false;
  if (!existsSync(devSmolvmCli())) {
    console.warn(
      `ALEXAGENT_REAL_VM=1 but smolvm isn't at ${smolvmDir()}. Run: bun apps/server/test/sandbox/fetch-smolvm.ts`,
    );
    return false;
  }
  if (!existsSync(devBaseImage().path)) {
    console.warn(
      `ALEXAGENT_REAL_VM=1 but the base image isn't at ${devBaseImage().path}. Run: bun apps/server/test/sandbox/fetch-image.ts && bun apps/server/test/sandbox/build-image.ts`,
    );
    return false;
  }
  return true;
}

const rand = () => crypto.randomUUID().replace(/-/g, '').slice(0, 6);

/**
 * A throwaway runtime folder under /tmp (short path) plus data folders under $TMPDIR.
 * `remove()` deletes all of them.
 */
export async function realVmDirs() {
  const runtimeDir = `/tmp/aart-t-${rand()}`;
  // So a leftover VM can be traced to its test file.
  console.log(`[dirs] ${runtimeDir} for ${new Error().stack?.split('\n')[2]?.trim() ?? '?'}`);
  await mkdir(runtimeDir, { recursive: true });
  const tmp = await realpath(tmpdir());
  const dataDirs = new Set<string>();
  const newDataDir = async () => {
    const dir = join(tmp, `alexagent-data-${rand()}`);
    await mkdir(dir, { recursive: true });
    dataDirs.add(dir);
    return dir;
  };
  const removeDataDir = async (dir: string) => {
    await rm(dir, { recursive: true, force: true });
    dataDirs.delete(dir);
  };
  return {
    runtimeDir,
    newDataDir,
    removeDataDir,
    remove: async () => {
      for (const d of [...dataDirs]) await removeDataDir(d);
      await rm(runtimeDir, { recursive: true, force: true });
    },
  };
}

/** Removes every VM the runtime knows and its leftovers. */
export async function removeAllVms(runtime: SandboxRuntime) {
  for (const vm of await runtime.list()) await runtime.remove(vm.name);
  await runtime.sweepLeftovers();
  const left = await runtime.list();
  if (left.length) throw new Error(`VMs left behind: ${left.map((v) => v.name).join(', ')}`);
}

/** Every file and folder under `dir`, relative. */
export async function listTree(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string, rel: string) => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      out.push(r);
      if (e.isDirectory()) await walk(join(d, e.name), r);
    }
  };
  await walk(dir, '');
  return out;
}

/**
 * Runs a script in an agent's VM as root, outside the manager. Since the guards
 * (G1/G6) the agent's commands run as `alex` and end with their step, so tests
 * that need live state across a pause start it this way.
 */
export async function rootSh(m: RealSandboxManager, agent: AgentId, script: string) {
  const p = m.runtime.exec(m.runtimeNameOf(agent) ?? '', {
    argv: ['sh', '-c', script],
    cwd: '/',
    env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
    user: 'root',
  });
  let stdout = '';
  for await (const c of p.output)
    if (c.stream === 'stdout') stdout += new TextDecoder().decode(c.data);
  return { stdout, code: await p.exited };
}

/** A counter (live state) that root starts in the background; the agent can read /var/tmp/count. */
export const ROOT_COUNTER =
  "umask 022; setsid sh -c 'i=0; while true; do i=$((i+1)); echo $i > /var/tmp/count; sleep 0.1; done' </dev/null >/dev/null 2>&1 &";

/** The sandbox image the tests use (see local-runtime.ts `sandboxImage`). */
export const devBaseImage = (): BaseImage => sandboxImage();
