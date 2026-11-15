import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConversationEvent, ConversationSummary } from '@alexagent/protocol';
import { createAlexAgent, type AlexAgentOverrides } from '../src/app.ts';
import { loadConfig, type Config } from '../src/config.ts';

export const PORT = 4317;
export const ORIGIN = `http://127.0.0.1:${PORT}`;
const HEADERS = { host: `127.0.0.1:${PORT}`, origin: ORIGIN, 'content-type': 'application/json' };

/**
 * Every temp folder a test makes is removed after the run by test/temp-cleanup.ts (a bunfig preload),
 * even if the test failed or stopped early, including the data folders of the kill -9 tests.
 */
export const madeTempDirs = new Set<string>();
const made = madeTempDirs;

export function tempDir(prefix = 'alexagent-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.add(dir);
  return dir;
}

/** The staging folder that goes with a test data folder: next to it, never inside (D21). */
export function stagingDirFor(dataDir: string): string {
  const dir = `${dataDir}-staging`;
  made.add(dir);
  return dir;
}

export function testConfig(dataDir: string, overrides: Partial<Config> = {}): Config {
  return {
    ...loadConfig({}),
    port: PORT,
    allowScriptedModels: true,
    dataDir,
    speed: { normal: 5000, slow: 20 },
    retryBaseDelayMs: 20,
    runtimeDir: join(dataDir, 'rt'),
    stagingDir: stagingDirFor(dataDir),
    // Tests use the fake; the real-VM tests (ALEXAGENT_REAL_VM=1) ask for `real` themselves.
    sandbox: 'fake',
    ...overrides,
  };
}

export type TestAgent = Awaited<ReturnType<typeof startAgent>>;

export async function startAgent(
  dataDir = tempDir(),
  overrides: Partial<Config> = {},
  parts: AlexAgentOverrides = {},
) {
  const agent = await createAlexAgent(testConfig(dataDir, overrides), () => undefined, parts);
  const booted = await agent.boot();
  const request = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    agent.app.request(path, {
      method,
      headers: { ...HEADERS, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return {
    ...agent,
    dataDir,
    booted,
    request,
    async create(body: unknown = {}): Promise<ConversationSummary> {
      const res = await request('POST', '/api/conversations', body);
      return (await res.json()) as ConversationSummary;
    },
    send(id: string, content: string, requestId: string = crypto.randomUUID()) {
      return request('POST', `/api/conversations/${id}/messages`, { requestId, content });
    },
    events(id: string) {
      return openEvents(agent.app.request(`/api/conversations/${id}/events`, { headers: HEADERS }));
    },
    async dispose(removeData = true) {
      await agent.close({ drainMs: 0 });
      if (removeData) {
        rmSync(dataDir, { recursive: true, force: true });
        rmSync(stagingDirFor(dataDir), { recursive: true, force: true });
      }
    },
  };
}

/** Reads an SSE response; `until` waits for an event matching a predicate. */
export function openEvents(response: Promise<Response> | Response) {
  const events: ConversationEvent[] = [];
  const waiters: {
    match: (e: ConversationEvent) => boolean;
    resolve: (e: ConversationEvent) => void;
  }[] = [];
  let cancel: (() => Promise<void>) | undefined;
  void (async () => {
    const res = await response;
    if (!res.body) return;
    const reader = res.body.getReader();
    cancel = () => reader.cancel();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const chunk: { done: boolean; value?: Uint8Array | undefined } = await reader
        .read()
        .catch(() => ({ done: true, value: undefined }));
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      let cut: number;
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const data = block
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (!data) continue;
        const event = JSON.parse(data) as ConversationEvent;
        events.push(event);
        for (const w of [...waiters]) {
          if (w.match(event)) {
            waiters.splice(waiters.indexOf(w), 1);
            w.resolve(event);
          }
        }
      }
    }
  })();
  return {
    events,
    until(
      match: (e: ConversationEvent) => boolean,
      timeoutMs = 10_000,
    ): Promise<ConversationEvent> {
      const found = events.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for event')), timeoutMs);
        waiters.push({
          match,
          resolve: (e) => {
            clearTimeout(timer);
            resolve(e);
          },
        });
      });
    },
    close: () => void cancel?.().catch(() => undefined),
  };
}

export const isAssistantItem = (e: ConversationEvent) =>
  e.type === 'item' && e.item.role === 'assistant';

/**
 * For subprocess tests: a known startup link and no external keys. Sessions survive restart in SQLite.
 */
export const TEST_LAUNCH_SECRET = 'test-launch-secret-0123456789abcdefghijklmnop';
export const SUBPROCESS_ENV = {
  NODE_ENV: 'test',
  ALEXAGENT_LAUNCH_SECRET: TEST_LAUNCH_SECRET,
  ALEXAGENT_SECRETS: 'none',
} as const;

/** Exchange once per origin, then carry the random cookie across subprocess restarts. */
export function authedFetch(): typeof fetch {
  const sessions = new Map<string, Promise<string>>();
  const f = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/healthz') return fetch(input, init);
    const sessionFor = () => {
      const cached = sessions.get(url.origin);
      if (cached) return cached;
      const next = fetch(`${url.origin}/?launch=${TEST_LAUNCH_SECRET}`, {
        redirect: 'manual',
      }).then((res) => {
        const cookie = res.headers.get('set-cookie')?.split(';')[0];
        if (res.status !== 302 || !cookie) throw new Error('Test sign-in failed');
        return cookie;
      });
      sessions.set(url.origin, next);
      return next;
    };
    const session = sessionFor();
    const headers = new Headers(init.headers);
    headers.set('cookie', await session);
    const response = await fetch(input, {
      ...init,
      headers,
    });
    if (response.status !== 401) return response;
    // A later test may reuse this port with a new temporary data folder and a new startup link.
    if (sessions.get(url.origin) === session) sessions.delete(url.origin);
    headers.set('cookie', await sessionFor());
    return fetch(input, { ...init, headers });
  };
  return f as typeof fetch;
}
