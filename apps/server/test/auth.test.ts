import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { LaunchAuth, LINK_TTL_MS, SESSION_IDLE_MS, STARTUP_LINK_TTL_MS } from '../src/http/auth.ts';
import { openDatabase } from '../src/runtime/sqlite.ts';
import { controlSocketPath, listenControl, requestLaunchLink } from '../src/runtime/control.ts';
import { redactedJson } from '../src/runtime/log.ts';
import { validLaunchUrl } from '../src/cli/open.ts';
import { createHttpApp } from '../src/http/app.ts';
import { startAgent, tempDir, type TestAgent } from './helpers.ts';

test('durable sessions: only hashes on disk; restart preserves cookie and drops pending links', () => {
  const dir = tempDir();
  const path = join(dir, 'app.sqlite');
  let db = openDatabase(path);
  let now = 1_000_000;
  const auth = new LaunchAuth({ db, now: () => now });
  const token = auth.exchange(auth.secret);
  expect(token).toBeDefined();
  const row = db.query('SELECT * FROM sessions').get();
  expect(row).toEqual({
    token_hash: createHash('sha256')
      .update(token ?? '')
      .digest('hex'),
    created_at: now,
    last_used_at: now,
    expires_at: now + SESSION_IDLE_MS,
  });
  now += 30_000;
  expect(auth.isSession(token, true)).toBe(true);
  auth.flush();
  db.close();
  db = openDatabase(path);
  try {
    const restarted = new LaunchAuth({ db, now: () => now });
    expect(restarted.isSession(token)).toBe(true);
    expect(restarted.exchange(auth.secret)).toBeUndefined();
    expect(readFileSync(path).includes(Buffer.from(token ?? ''))).toBe(false);
    now += SESSION_IDLE_MS;
    expect(restarted.isSession(token)).toBe(false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fake clock: exactly 30 days idle, counted activity extends it, writes throttled to 1/minute', () => {
  expect(SESSION_IDLE_MS).toBe(30 * 24 * 60 * 60_000);
  const db = openDatabase(':memory:');
  let now = 0;
  const auth = new LaunchAuth({ db, now: () => now });
  const token = auth.exchange(auth.secret);
  const stored = () =>
    db.query<{ last_used_at: number }, []>('SELECT last_used_at FROM sessions').get()?.last_used_at;
  try {
    now = 20_000;
    expect(auth.isSession(token, true)).toBe(true);
    expect(stored()).toBe(0);
    now = 59_999;
    expect(auth.isSession(token, true)).toBe(true);
    expect(stored()).toBe(0);
    now = 60_000;
    expect(auth.isSession(token, true)).toBe(true);
    expect(stored()).toBe(now);
    now = 90_000;
    expect(auth.isSession(token, true)).toBe(true);
    expect(stored()).toBe(60_000);
    now = 90_000 + SESSION_IDLE_MS - 1;
    expect(auth.isSession(token)).toBe(true); // in-memory activity is authoritative
    now++;
    expect(auth.isSession(token)).toBe(false);
  } finally {
    db.close();
  }
});

test('configured idle timeout renews the cookie and expires after the last counted request', async () => {
  const previous = process.env.ALEXAGENT_SESSION_IDLE_MS;
  const db = openDatabase(':memory:');
  let now = 0;
  let auth: LaunchAuth;
  try {
    process.env.ALEXAGENT_SESSION_IDLE_MS = '2000';
    auth = new LaunchAuth({ db, now: () => now });
  } finally {
    if (previous === undefined) delete process.env.ALEXAGENT_SESSION_IDLE_MS;
    else process.env.ALEXAGENT_SESSION_IDLE_MS = previous;
  }
  const agent = await startAgent(undefined, {}, { auth });
  try {
    const first = await agent.app.request(`/?launch=${auth.secret}`, {
      headers: { host: '127.0.0.1:4317' },
    });
    const cookie = first.headers.get('set-cookie')?.split(';')[0] ?? '';
    const expected = `${cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2`;
    expect(first.headers.get('set-cookie')).toBe(expected);
    now = 1999;
    const used = await agent.request('GET', '/api/settings', undefined, { cookie });
    expect(used.status).toBe(200);
    expect(used.headers.get('set-cookie')).toBe(expected);
    auth.flush();
    expect(db.query('SELECT expires_at FROM sessions').get()).toEqual({ expires_at: 3999 });
    now = 3998;
    expect(auth.isSession(cookie.split('=')[1])).toBe(true);
    now++;
    expect((await agent.request('GET', '/api/settings', undefined, { cookie })).status).toBe(401);
  } finally {
    await agent.dispose();
    db.close();
  }
});

test('invalid idle timeout is rejected; internal single-session revocation remains available', () => {
  const previous = process.env.ALEXAGENT_SESSION_IDLE_MS;
  const db = openDatabase(':memory:');
  try {
    for (const value of ['', '0', '-1', 'NaN', 'Infinity', '1.5']) {
      process.env.ALEXAGENT_SESSION_IDLE_MS = value;
      expect(() => new LaunchAuth({ db })).toThrow('ALEXAGENT_SESSION_IDLE_MS');
    }
    delete process.env.ALEXAGENT_SESSION_IDLE_MS;
    const auth = new LaunchAuth({ db });
    const first = auth.exchange(auth.secret);
    const second = auth.exchange(auth.mint());
    expect(auth.isSession(first, true)).toBe(true);
    auth.logout(first);
    auth.flush();
    expect(auth.isSession(first)).toBe(false);
    expect(auth.isSession(second)).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.ALEXAGENT_SESSION_IDLE_MS;
    else process.env.ALEXAGENT_SESSION_IDLE_MS = previous;
    db.close();
  }
});

test('pending links: independent, single-use, 2-minute expiry; startup lasts exactly 10 minutes', () => {
  const db = openDatabase(':memory:');
  let now = 0;
  const auth = new LaunchAuth({ db, now: () => now });
  try {
    const first = auth.mint();
    const second = auth.mint();
    const expired = auth.mint();
    now = LINK_TTL_MS - 1;
    expect(auth.exchange(first)).toBeDefined();
    expect(auth.exchange(first)).toBeUndefined();
    expect(auth.exchange(second)).toBeDefined();
    now++;
    expect(auth.exchange(expired)).toBeUndefined();
    now = STARTUP_LINK_TTL_MS;
    expect(auth.exchange(auth.secret)).toBeUndefined();
    const startup = new LaunchAuth({ db, now: () => now });
    now += STARTUP_LINK_TTL_MS - 1;
    expect(startup.exchange(startup.secret)).toBeDefined();
  } finally {
    db.close();
  }
});

test('HTTP: old links redirect with valid cookie; friendly screen otherwise; logout removed and revoke-all preserved', async () => {
  const agent = await startAgent(undefined, {}, { auth: true });
  const auth = agent.auth;
  if (!auth) throw new Error('Missing auth');
  const host = '127.0.0.1:4317';
  const open = (secret: string, cookie?: string) =>
    agent.app.request(`/?launch=${secret}`, { headers: { host, ...(cookie ? { cookie } : {}) } });
  try {
    const first = await open(auth.secret);
    const cookie = first.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(first.headers.get('set-cookie')).toContain('Max-Age=2592000');
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('referrer-policy')).toBe('no-referrer');
    const signInMessage =
      "This Annex link has expired or was already used, or this browser isn't signed in yet. To open Annex, run bun run open in Terminal, in Annex's folder.";
    for (const secret of [auth.secret, 'unknown']) {
      const repeat = await open(secret, cookie);
      expect(repeat.status).toBe(302);
      expect(repeat.headers.get('location')).toBe('/');
      const friendly = await open(secret);
      expect(friendly.status).toBe(401);
      expect(friendly.headers.get('content-type')).toStartWith('text/plain');
      expect(await friendly.text()).toBe(signInMessage);
    }
    const page = await agent.app.request('/', { headers: { host } });
    expect(page.status).toBe(401);
    expect(await page.text()).toBe(signInMessage);
    const api = await agent.request('GET', '/api/settings');
    expect(api.status).toBe(401);
    expect(await api.json()).toEqual({ error: { code: 'unauthorized', message: signInMessage } });
    const second = await open(auth.mint());
    const other = second.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(
      (
        await agent.request('POST', '/api/sessions/revoke-all', undefined, {
          cookie,
          origin: 'https://evil.example',
        })
      ).status,
    ).toBe(403);
    const logout = await agent.request('POST', '/api/session/logout', undefined, { cookie });
    expect(logout.status).toBe(404);
    expect(logout.headers.get('set-cookie')).not.toContain('Max-Age=0');
    expect((await agent.request('GET', '/api/settings', undefined, { cookie })).status).toBe(200);
    expect((await agent.request('GET', '/api/settings', undefined, { cookie: other })).status).toBe(
      200,
    );
    const third = await open(auth.mint());
    const thirdCookie = third.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(
      (await agent.request('POST', '/api/sessions/revoke-all', undefined, { cookie: other }))
        .status,
    ).toBe(204);
    expect(
      (await agent.request('GET', '/api/settings', undefined, { cookie: thirdCookie })).status,
    ).toBe(401);
    expect((await agent.request('GET', '/api/settings', undefined, { cookie })).status).toBe(401);
    expect(agent.db.query('SELECT * FROM sessions').all()).toEqual([]);
    expect((await agent.request('POST', '/launch-link', undefined, { cookie: other })).status).toBe(
      401,
    );
  } finally {
    await agent.dispose();
  }
});

test('two Annex ports share a browser cookie jar without interfering with sign-in or sign-out', async () => {
  const firstPort = 4462;
  const secondPort = 4470;
  const first = await startAgent(undefined, { port: firstPort }, { auth: true });
  let second: TestAgent | undefined;
  try {
    second = await startAgent(undefined, { port: secondPort }, { auth: true });
    if (!first.auth || !second.auth) throw new Error('Missing auth');

    // These apps use the same host and path, so the browser keys the jar by cookie name.
    const jar = new Map<string, string>();
    const browserFor = (app: TestAgent['app'], port: number) => {
      const host = `127.0.0.1:${port}`;
      const origin = `http://${host}`;
      return async (path: string, method = 'GET') => {
        const cookie = [...jar.values()].join('; ');
        const response = await app.request(`${origin}${path}`, {
          method,
          headers: { host, origin, cookie },
        });
        for (const setCookie of response.headers.getSetCookie()) {
          const [pair = '', ...attributes] = setCookie.split('; ');
          const name = pair.split('=')[0] ?? '';
          if (attributes.includes('Max-Age=0')) jar.delete(name);
          else jar.set(name, pair);
        }
        return response;
      };
    };
    const firstBrowser = browserFor(first.app, firstPort);
    const secondBrowser = browserFor(second.app, secondPort);
    const firstLink = `/?launch=${first.auth.secret}`;
    expect((await firstBrowser(firstLink)).status).toBe(302);
    expect((await secondBrowser(`/?launch=${second.auth.secret}`)).status).toBe(302);
    expect((await firstBrowser('/api/settings')).status).toBe(200);
    expect((await secondBrowser('/api/settings')).status).toBe(200);

    const replay = await firstBrowser(firstLink);
    expect(replay.status).toBe(302);
    expect(replay.headers.get('location')).toBe('/');
    expect(replay.headers.get('set-cookie')).toStartWith(`alexagent_session_${firstPort}=`);

    const signOut = await firstBrowser('/api/sessions/revoke-all', 'POST');
    expect(signOut.status).toBe(204);
    expect(signOut.headers.getSetCookie()).toEqual([
      `alexagent_session_${firstPort}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    ]);
    expect((await firstBrowser('/api/settings')).status).toBe(401);
    expect((await firstBrowser(firstLink)).status).toBe(401);
    expect((await secondBrowser('/api/settings')).status).toBe(200);
  } finally {
    await Promise.all([first.dispose(), second?.dispose()]);
  }
});

test('SSE initial connect, reconnect, and heartbeats never refresh expiry or renew the cookie', async () => {
  const db = openDatabase(':memory:');
  let now = 0;
  const auth = new LaunchAuth({ db, now: () => now });
  const token = auth.exchange(auth.secret);
  const agent = await startAgent(undefined, {}, { auth });
  const http = createHttpApp({
    ...agent,
    sandbox: agent.sandboxFeed,
    port: 4317,
    heartbeatMs: 5,
    auth,
  });
  try {
    now = SESSION_IDLE_MS - 1;
    for (let i = 0; i < 2; i++) {
      const res = await http.request('/api/events', {
        headers: { host: '127.0.0.1:4317', cookie: `alexagent_session_4317=${token ?? ''}` },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('set-cookie')).toBeNull();
      const reader = res.body?.getReader();
      expect(await reader?.read()).toBeDefined();
      const heartbeat = (await reader?.read()) as { done: boolean; value?: Uint8Array } | undefined;
      expect(new TextDecoder().decode(heartbeat?.value)).toContain(': heartbeat');
      await reader?.cancel();
    }
    now++;
    expect(
      (
        await agent.request('GET', '/api/settings', undefined, {
          cookie: `alexagent_session_4317=${token ?? ''}`,
        })
      ).status,
    ).toBe(401);
  } finally {
    await agent.dispose();
    db.close();
  }
});

function socketRequest(path: string, method: string, route: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: path, path: route, method }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

test('control socket: 0600 in 0700 folder, only POST /launch-link; no TCP launch endpoint', async () => {
  const dir = tempDir();
  const config = { dataDir: dir, runtimeDir: join(dir, 'rt') };
  const agent = await startAgent(dir, {}, { auth: true });
  const auth = agent.auth;
  if (!auth) throw new Error('Missing auth');
  const server = await listenControl(config, () =>
    auth.link('http://127.0.0.1:4317', false, auth.mint()),
  );
  try {
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(server.path).mode & 0o777).toBe(0o600);
    const url = await requestLaunchLink(config);
    const secret = new URL(url).searchParams.get('launch') ?? '';
    expect(auth.exchange(secret)).toBeDefined();
    expect(auth.exchange(secret)).toBeUndefined();
    expect(await socketRequest(server.path, 'GET', '/launch-link')).toBe(404);
    expect(await socketRequest(server.path, 'POST', '/healthz')).toBe(404);
    const token = auth.exchange(auth.mint());
    expect(
      (
        await agent.request('POST', '/launch-link', undefined, {
          cookie: `alexagent_session_4317=${token ?? ''}`,
        })
      ).status,
    ).toBe(404);
  } finally {
    await server.stop();
    await agent.dispose();
  }
  expect(existsSync(server.path)).toBe(false);
});

test('overlong DATA_DIR uses deterministic private fallback; unsafe existing fallback is refused', async () => {
  const dir = mkdtempSync('/tmp/al-auth-');
  const config = { dataDir: join(dir, 'long-data-'.repeat(12)), runtimeDir: join(dir, 'rt') };
  const path = controlSocketPath(config);
  expect(Buffer.byteLength(path)).toBeLessThan(104);
  expect(path).not.toBe(controlSocketPath({ ...config, dataDir: config.dataDir + 'other' }));
  const folder = join(path, '..');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o755);
  try {
    expect(listenControl(config, () => '')).rejects.toThrow('0700');
    chmodSync(folder, 0o700);
    const server = await listenControl(config, () => 'ok');
    expect(await requestLaunchLink(config)).toBe('ok');
    await server.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('logs redact launch secrets, tokens, hashes and nested request cookie/authorization headers', () => {
  const secret = 'a'.repeat(43),
    token = 'b'.repeat(43),
    hash = 'c'.repeat(64);
  const text = redactedJson({
    msg: `request /?launch=${secret} cookie alexagent_session_4317=${token}; hash ${hash}`,
    token,
    launch: secret,
    token_hash: hash,
    req: {
      headers: { cookie: `alexagent_session_4317=${token}`, authorization: 'Bearer sensitive' },
    },
  });
  for (const sensitive of [secret, token, hash, 'sensitive']) expect(text).not.toContain(sensitive);
  expect(text).toContain('[redacted]');
  expect(redactedJson('alexagent_session_4317=FAKE_TOKEN; alexagent_session=FAKE_OLD')).toBe(
    '"alexagent_session_4317=[redacted]; alexagent_session=[redacted]"',
  );
});

test('browser opener accepts only exact loopback launch links; server cannot import CLI opener', () => {
  const suffix = `?launch=${'a'.repeat(43)}`;
  expect(validLaunchUrl(`http://127.0.0.1:4393/${suffix}`)).toBe(true);
  expect(validLaunchUrl(`http://localhost:5174/api/session${suffix}`)).toBe(true);
  for (const url of [
    `https://127.0.0.1:4393/${suffix}`,
    `http://evil.example:4393/${suffix}`,
    `http://127.0.0.1:99999/${suffix}`,
    `http://user@localhost:4393/${suffix}`,
    `http://localhost:4393/${suffix}&other=1`,
    `http://localhost:4393/${suffix}#x`,
  ])
    expect(validLaunchUrl(url)).toBe(false);
  const src = join(import.meta.dir, '../src');
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
    );
  for (const file of walk(src).filter(
    (p) => p.endsWith('.ts') && p !== join(src, 'cli.ts') && !p.startsWith(join(src, 'cli/')),
  )) {
    expect(readFileSync(file, 'utf8')).not.toMatch(
      /(?:from\s*|import\s*\()['"][^'"]*cli(?:\/|['"])/,
    );
  }
});
