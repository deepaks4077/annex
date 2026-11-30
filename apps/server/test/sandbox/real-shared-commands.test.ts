import { expect, test } from 'bun:test';
import { downloadArgv, listArgv } from '../../src/files/shared-guest.ts';
import { tarMembers } from '../../src/files/zip/tar.ts';
import {
  asAgentId,
  DEFAULT_SANDBOX_CONFIG,
  type SandboxHandle,
} from '../../src/tools/sandbox/contract.ts';
import {
  createRealSandboxManager,
  lockedForbiddenMounts,
} from '../../src/tools/sandbox/manager.ts';
import { devBaseImage, devSmolvmCli, realVmDirs, realVmEnabled, removeAllVms } from './real-vm.ts';

const maxBytes = 100_000;
const maxEntries = 10;

async function execBytes(handle: SandboxHandle, argv: string[]) {
  const { stdout, exited, stderr } = handle.execBytes({ argv, timeoutMs: 10_000 });
  const [bytes, exit, error] = await Promise.all([
    new Response(stdout).arrayBuffer(),
    exited,
    stderr,
  ]);
  return { bytes: Buffer.from(bytes), exit, stderr: error };
}

async function readArchive(bytes: Buffer) {
  expect(bytes.toString('ascii', 257, 265)).toBe('ustar  \0');
  let remaining: Buffer | undefined = bytes;
  const read = () => {
    const chunk = remaining;
    remaining = undefined;
    return Promise.resolve(chunk);
  };
  const members = [];
  for await (const member of tarMembers(read, maxBytes, maxEntries, new AbortController().signal)) {
    const chunks = [];
    for await (const chunk of member.contents) chunks.push(chunk);
    members.push({
      path: member.name.toString().replace(/\/$/, ''),
      directory: member.directory,
      bytes: Buffer.concat(chunks),
    });
  }
  return members;
}

if (!realVmEnabled()) {
  test.skip('real-VM Shared commands (set ALEXAGENT_REAL_VM=1)', () => undefined);
} else {
  test('Shared commands list and download files and folders in the pinned guest', async () => {
    const dirs = await realVmDirs();
    const agent = asAgentId('shared-commands');
    try {
      const manager = await createRealSandboxManager(
        {
          config: DEFAULT_SANDBOX_CONFIG,
          dataDir: await dirs.newDataDir(),
          runtimeDir: dirs.runtimeDir,
          forbiddenMounts: lockedForbiddenMounts(),
        },
        { cliPath: devSmolvmCli(), baseImage: devBaseImage() },
      );
      try {
        const handle = await manager.ensureRunning(agent, { mounts: [], network: { allow: [] } });
        const file = 'report.bin';
        const folder = 'folder';
        const nested = `${folder}/nested/${'é'.repeat(55)}.bin`;
        const fileBytes = Buffer.of(0, 128, 255, 10);
        const nestedBytes = Buffer.of(42, 0, 254);
        await handle.writeFile(`shared/${file}`, fileBytes);
        await handle.writeFile(`shared/${nested}`, nestedBytes);

        const list = await execBytes(handle, listArgv());
        expect(list.exit, list.stderr).toEqual({ code: 0 });
        const records = list.bytes.toString().split('\0');
        expect(records.pop()).toBe('');
        expect(
          records
            .map((record) => {
              const [kind, , , name] = record.split('\t');
              return [kind, name];
            })
            .sort(),
        ).toEqual([
          ['d', folder],
          ['f', file],
        ]);

        const download = (name: string, kind: 'file' | 'folder') =>
          execBytes(
            handle,
            downloadArgv(Buffer.from(name).toString('base64'), kind, maxBytes, maxEntries),
          );
        const downloaded = await download(file, 'file');
        expect(downloaded.exit, downloaded.stderr).toEqual({ code: 0 });
        expect(downloaded.bytes).toEqual(fileBytes);

        const archive = await download(folder, 'folder');
        expect(archive.exit, archive.stderr).toEqual({ code: 0 });
        expect(await readArchive(archive.bytes)).toEqual([
          { path: folder, directory: true, bytes: Buffer.alloc(0) },
          { path: `${folder}/nested`, directory: true, bytes: Buffer.alloc(0) },
          { path: nested, directory: false, bytes: nestedBytes },
        ]);

        const missing = await download('missing', 'file');
        expect(missing.exit, missing.stderr).toEqual({ code: 44 });
        expect(missing.bytes).toHaveLength(0);
      } finally {
        // Destroy before closing the manager, which pauses any running VM.
        try {
          await manager.destroy(agent);
        } finally {
          try {
            await manager.close({ drainMs: 0 });
          } finally {
            await removeAllVms(manager.runtime);
          }
        }
      }
    } finally {
      await dirs.remove();
    }
  }, 120_000);
}
