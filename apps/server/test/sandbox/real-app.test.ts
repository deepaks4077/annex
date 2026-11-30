/**
 * Build step 5 against the REAL SandboxManager ("Done when" 1 and 2).
 * Opt-in: ALEXAGENT_REAL_VM=1 with the shared smolvm and sandbox image. Skips otherwise.
 *
 * Share and use a working copy in a real VM, then check that a crash during a tool
 * run leaves no unknown VMs and does not replay the tool.
 *
 * Temp folders only: the "real" folder, data and staging folders are under $TMPDIR, and the
 * runtime folder is a short /tmp/aart-t-… one. Everything is removed afterwards.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConversationEvent, ConversationSummary } from '@alexagent/protocol';
import { DEFAULT_SANDBOX_CONFIG } from '../../src/tools/sandbox/contract.ts';
import {
  createRealSandboxManager,
  type RealSandboxManager,
} from '../../src/tools/sandbox/manager.ts';
import { runProcess } from '../../src/tools/sandbox/process.ts';
import {
  authedFetch,
  openEvents,
  stagingDirFor,
  startAgent,
  SUBPROCESS_ENV,
  tempDir,
} from '../helpers.ts';
import { answered, liveStep, stepItem } from '../tool-helpers.ts';
import { devBaseImage, devSmolvmCli, realVmDirs, realVmEnabled, removeAllVms } from './real-vm.ts';

// The server needs the launch secret's session cookie (build step 4, http/auth.ts).
const fetch = authedFetch();
const measure = (what: string, value: number | string) => {
  console.log(`[measure] ${what}: ${String(value)}`);
};

if (!realVmEnabled()) {
  test.skip('real-VM app tests (set ALEXAGENT_REAL_VM=1)', () => undefined);
} else {
  describe('real VM: the app on the real SandboxManager (build step 5)', () => {
    const shared = realVmDirs();
    afterAll(async () => {
      const dirs = await shared;
      // Belt and braces: whatever a test left, remove it with a manager of our own.
      const sweeper = await createRealSandboxManager(
        {
          config: DEFAULT_SANDBOX_CONFIG,
          dataDir: await dirs.newDataDir(),
          runtimeDir: dirs.runtimeDir,
          forbiddenMounts: [],
        },
        { cliPath: devSmolvmCli(), baseImage: devBaseImage() },
      );
      await removeAllVms(sweeper.runtime);
      await sweeper.close({ drainMs: 0 });
      await dirs.remove();
    }, 120_000);

    /** A temp `Receipts` folder with two receipts. */
    const receipts = () => {
      const dir = join(tempDir('alexagent-real-'), 'Receipts');
      mkdirSync(dir);
      writeFileSync(join(dir, 'march.txt'), 'coffee 3.50\n');
      writeFileSync(join(dir, 'april.txt'), 'books 12.00\n');
      return dir;
    };

    /** smolvm itself, as the adapter runs it (HOME is the runtime folder). */
    const smolvm = async (runtimeDir: string, args: string[]) => {
      const r = await runProcess([devSmolvmCli(), ...args], {
        HOME: runtimeDir,
        TMPDIR: `${runtimeDir}/tmp/`,
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      });
      return { code: r.code, out: new TextDecoder().decode(r.stdout) };
    };

    /** Every VM smolvm knows must have a record, and no cut-off command may still run in it. */
    const expectNothingUnknown = async (dataDir: string, runtimeDir: string, gone: string) => {
      const db = new Database(join(dataDir, 'sandboxes.sqlite'), { readonly: true });
      const recs = db
        .query<{ runtime_name: string; state: string }, []>(
          "SELECT runtime_name, state FROM sandboxes WHERE state != 'deleted'",
        )
        .all();
      db.close();
      const vms = JSON.parse((await smolvm(runtimeDir, ['machine', 'ls', '--json'])).out) as {
        name: string;
        state: string;
      }[];
      measure(
        'records / VMs after restart',
        `${JSON.stringify(recs)} / ${JSON.stringify(vms.map((v) => [v.name, v.state]))}`,
      );
      for (const vm of vms) expect(recs.map((r) => r.runtime_name)).toContain(vm.name);
      expect(recs.some((r) => r.state === 'broken')).toBe(false);
      for (const vm of vms.filter((v) => v.state === 'running')) {
        const ps = await smolvm(runtimeDir, [
          'machine',
          'exec',
          '--name',
          vm.name,
          '--',
          'sh',
          '-c',
          `for f in /proc/[0-9]*/cmdline; do tr "\\0" " " < "$f" 2>/dev/null; echo; done | grep -c "${gone}" || true`,
        ]);
        expect(ps.out.trim()).toBe('0');
      }
    };

    test('share, edit and download a copy, then delete the conversation', async () => {
      const dirs = await shared;
      const agent = await startAgent(await dirs.newDataDir(), {
        sandbox: 'real',
        policy: 'balanced',
        runtimeDir: dirs.runtimeDir,
      });
      const manager = agent.sandboxes as RealSandboxManager;
      try {
        const conv = await agent.create();
        const events = agent.events(conv.id);
        await events.until((e) => e.type === 'snapshot');
        const real = receipts();
        const base = `/api/conversations/${conv.id}`;
        const start = performance.now();
        const shared = await agent.request('POST', `${base}/messages`, {
          requestId: crypto.randomUUID(),
          content: '',
          shares: [{ path: real }],
        });
        expect(shared.status).toBe(202);
        measure(
          'share a folder, including the sandbox start (ms)',
          Math.round(performance.now() - start),
        );
        expect(await (await agent.request('GET', `${base}/shared`)).json()).toMatchObject({
          entries: [{ name: 'Receipts', kind: 'folder', from: 'you' }],
        });

        await agent.send(conv.id, 'write shared/result.txt: coffee and books');
        const write = stepItem(await events.until((e) => stepItem(e)?.tool === 'write', 120_000));
        expect(write).toMatchObject({ status: 'ok' });
        const download = await agent.request('GET', `${base}/shared/download?name=result.txt`);
        expect(await download.text()).toBe('coffee and books');
        expect(existsSync(join(real, 'result.txt'))).toBe(false);

        events.close();
        expect((await agent.request('DELETE', base)).status).toBe(204);
        expect(manager.list()).toEqual([]);
        expect(await manager.runtime.list()).toEqual([]);
        expect(existsSync(join(stagingDirFor(agent.dataDir), conv.id))).toBe(false);
        expect(readFileSync(join(real, 'march.txt'), 'utf8')).toBe('coffee 3.50\n');
      } finally {
        await agent.close({ drainMs: 0 });
        await removeAllVms(manager.runtime);
      }
    }, 300_000);

    // ---- kill -9 of the app (a separate server process) -------------------------------

    const port = 5300 + Math.floor(Math.random() * 300);
    const base = `http://127.0.0.1:${port}`;
    const headers = { origin: base, 'content-type': 'application/json' };
    const main = join(import.meta.dir, '..', '..', 'src', 'main.ts');
    const startServer = (dataDir: string, runtimeDir: string) =>
      Bun.spawn(['bun', main], {
        env: {
          ...process.env,
          ...SUBPROCESS_ENV,
          ALEXAGENT_SANDBOX: 'real',
          ALEXAGENT_POLICY: 'balanced',
          ALEXAGENT_DATA_DIR: dataDir,
          ALEXAGENT_RUNTIME_DIR: runtimeDir,
          ALEXAGENT_STAGING_DIR: stagingDirFor(dataDir),
          ALEXAGENT_PORT: String(port),
          ALEXAGENT_SPEED: '2000',
        },
        stdout: 'ignore',
        stderr: 'inherit',
      });
    const waitReady = async () => {
      for (let i = 0; i < 300; i++) {
        const ok = await fetch(`${base}/healthz`).then(
          (r) => r.ok,
          () => false,
        );
        if (ok) return;
        await Bun.sleep(50);
      }
      throw new Error('server did not start');
    };
    const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!res.ok) throw new Error(`${method} ${path}: ${String(res.status)} ${await res.text()}`);
      return (res.status === 202 || res.status === 204 ? undefined : await res.json()) as T;
    };
    const events = (id: string) => openEvents(fetch(`${base}/api/conversations/${id}/events`));
    const stepsOf = (all: ConversationEvent[]) =>
      all.flatMap((e) =>
        e.type === 'snapshot'
          ? e.items.flatMap((i) => (i.step ? [i.step] : []))
          : stepItem(e)
            ? [stepItem(e)]
            : [],
      );
    /** Stops a server that is still up, then removes this test's VMs. */
    const finish = async (
      server: ReturnType<typeof startServer>,
      dataDir: string,
      runtimeDir: string,
    ) => {
      server.kill('SIGTERM');
      await server.exited;
      const m = await createRealSandboxManager(
        { config: DEFAULT_SANDBOX_CONFIG, dataDir, runtimeDir, forbiddenMounts: [] },
        { cliPath: devSmolvmCli(), baseImage: devBaseImage() },
      );
      await removeAllVms(m.runtime);
      await m.close({ drainMs: 0 });
    };

    test('kill -9 while a command runs in a real VM: after restart it is interrupted, not re-run, and no VM is unknown', async () => {
      const dirs = await shared;
      const dataDir = await dirs.newDataDir();
      let server = startServer(dataDir, dirs.runtimeDir);
      try {
        await waitReady();
        const conv = await call<ConversationSummary>('POST', '/api/conversations', {});
        const ev = events(conv.id);
        await ev.until((e) => e.type === 'snapshot');
        await call('POST', `/api/conversations/${conv.id}/messages`, {
          requestId: crypto.randomUUID(),
          content: 'run sleep 600',
        });
        const asked = await ev.until((e) => e.type === 'approval');
        const approvalId = asked.type === 'approval' ? asked.approval.id : '';
        await call('POST', `/api/approvals/${approvalId}`, { decision: 'approve' });
        await ev.until((e) => liveStep(e)?.status === 'running', 120_000);
        await Bun.sleep(1500); // the command is running in the VM; Pi has saved the step
        server.kill(9);
        await server.exited;
        ev.close();

        server = startServer(dataDir, dirs.runtimeDir);
        await waitReady();
        const after = events(conv.id);
        await after.until(
          answered((t) => t.includes("won't run it again")),
          60_000,
        );
        const steps = stepsOf(after.events);
        expect(steps.map((s) => s?.status)).toEqual(['blocked', 'interrupted']);
        expect(steps[1]).toMatchObject({ command: 'sleep 600', status: 'interrupted' });
        after.close();
        // The VM is known and its cut-off `sleep 600` was killed at startup.
        await expectNothingUnknown(dataDir, dirs.runtimeDir, '[s]leep 600');
      } finally {
        await finish(server, dataDir, dirs.runtimeDir);
      }
    }, 300_000);
  });
}
