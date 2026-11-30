/** Exercises the real launch entry point, open command, second instance and restart together. */
import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('CLI: a held lock with no launcher gives one consistent shutdown/startup message', async () => {
  const dir = mkdtempSync('/tmp/al-restart-race-');
  try {
    writeFileSync(join(dir, 'alexagent.pid'), String(process.pid));
    const proc = Bun.spawn(['bun', join(import.meta.dir, '../src/cli.ts')], {
      env: {
        ...process.env,
        ALEXAGENT_DATA_DIR: dir,
        ALEXAGENT_SECRETS: 'none',
        ALEXAGENT_OPEN_PRINT: '1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const text = await new Response(proc.stderr).text();
    expect(await proc.exited).toBe(1);
    expect(text).toContain('already running');
    expect(text).toContain('starting or shutting down');
    expect(text).not.toContain('is not running');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: fresh links without restart, second launch opens existing UI, cookie survives restart', async () => {
  const scratch = mkdtempSync('/tmp/al-process-');
  const dir = join(scratch, 'data');
  const port = 15000 + Math.floor(Math.random() * 10000);
  const base = `http://127.0.0.1:${port}`;
  const root = join(import.meta.dir, '../../..');
  const cli = join(root, 'apps/server/src/cli.ts');
  const env = {
    ...process.env,
    ALEXAGENT_PORT: String(port),
    ALEXAGENT_DATA_DIR: dir,
    ALEXAGENT_RUNTIME_DIR: join(dir, 'rt'),
    ALEXAGENT_STAGING_DIR: join(scratch, 'staging'),
    ALEXAGENT_SANDBOX: 'fake',
    ALEXAGENT_SECRETS: 'none',
    ALEXAGENT_OPEN_PRINT: '1',
    ALEXAGENT_LAUNCH_SECRET: 'test-startup-secret-0123456789abcdefghijklmno',
  };
  let server: ReturnType<typeof Bun.spawn> | undefined;
  const start = async () => {
    server = Bun.spawn(['bun', cli], { env, stdout: 'ignore', stderr: 'pipe' });
    for (let i = 0; i < 100; i++) {
      if (
        existsSync(join(dir, 'control.sock')) &&
        (await fetch(`${base}/healthz`).then(
          (r) => r.ok,
          () => false,
        ))
      )
        return;
      await Bun.sleep(30);
    }
    throw new Error('Isolated server did not start');
  };
  const linkFrom = async (cmd: string[]) => {
    const proc = Bun.spawn(cmd, { env, cwd: root, stdout: 'pipe', stderr: 'pipe' });
    const text = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const url = /Open Annex: (http:\/\/[^\s]+)/.exec(text)?.[1];
    expect(url).toBeDefined();
    return url ?? '';
  };
  try {
    await start();
    const link = await linkFrom(['bun', 'run', 'open', '--print']);
    const first = await fetch(link, { redirect: 'manual' });
    expect(first.status).toBe(302);
    const cookie = first.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toStartWith(`alexagent_session_${port}=`);
    expect((await fetch(link, { redirect: 'manual' })).status).toBe(401);
    const secondLaunch = await linkFrom(['bun', cli]);
    expect(new URL(secondLaunch).origin).toBe(base);
    expect((await fetch(secondLaunch, { redirect: 'manual' })).status).toBe(302);
    server?.kill('SIGTERM');
    expect(await server?.exited).toBe(0);
    expect(existsSync(join(dir, 'control.sock'))).toBe(false);
    await start();
    expect((await fetch(`${base}/api/settings`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(link, { redirect: 'manual', headers: { cookie } })).status).toBe(302);
    expect(existsSync(join(dir, 'dev-launch-secret'))).toBe(false);
  } finally {
    server?.kill('SIGTERM');
    await server?.exited;
    rmSync(scratch, { recursive: true, force: true });
  }
  const absent = Bun.spawn(['bun', cli, 'open', '--print'], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(await absent.exited).toBe(1);
  expect(await new Response(absent.stderr).text()).toContain(dir);
  expect(existsSync(dir)).toBe(false);
}, 15_000);
