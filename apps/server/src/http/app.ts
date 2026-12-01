/**
 * HTTP + SSE layer. Local-only guard: Host and Origin checks (R15).
 */
import {
  ApprovalStatus,
  CreateConversationRequest,
  DecideApprovalRequest,
  PROTOCOL_VERSION,
  SendMessageRequest,
  UpdateConversationRequest,
  type ApiError,
  type ApiErrorCode,
  type AppSettings,
  type BudgetTotals,
  type ConversationEvent,
  type ListEvent,
} from '@alexagent/protocol';
import { Hono, type Context } from 'hono';
import { streamSSE, type SSEStreamingApi } from 'hono/streaming';
import { isAbsolute } from 'node:path';
import { z, ZodError } from 'zod';
import type { ApprovalService } from '../approvals/service.ts';
import { BudgetExceeded } from '../conversations/budget.ts';
import { Refused, ShareRefused } from '../conversations/errors.ts';
import {
  clearSessionCookie,
  cookieOf,
  LAUNCH_PARAM,
  OPEN_AGAIN,
  sessionCookie,
  sessionCookieName,
  type LaunchAuth,
} from './auth.ts';
import { Conflict, NotFound, type ConversationService } from '../conversations/service.ts';
import { SharedDownloadFailed } from '../files/shared-download.ts';
import type { SharedFiles } from '../files/shared-files.ts';
import type { SandboxFeed } from '../conversations/sandbox-feed.ts';
import { ConversationBroken, type HarnessPool, type ProjectedView } from '../harness/index.ts';
import type { MemoryPersonApi } from '../memory/types.ts';
import { redactedJson } from '../runtime/log.ts';
import { MacPermissionDenied, MacPrivateFolder, type MacFiles } from '../runtime/mac-files.ts';
import { addMemoryRoutes } from './memory-routes.ts';
import { addReleaseRoutes, type ReleaseDeps } from './release-routes.ts';

export type HttpDeps = {
  service: ConversationService;
  memory: MemoryPersonApi;
  log?: (code: string) => void;
  pool: HarnessPool;
  approvals: ApprovalService;
  sharedFiles: SharedFiles;
  macFiles: MacFiles;
  sandbox: SandboxFeed;
  port: number;
  devOrigin?: string | undefined;
  heartbeatMs?: number;
  /** The launch secret and sessions (R15). Absent only in tests of other layers. */
  auth?: LaunchAuth;
  settings: () => AppSettings;
  /** Stored settings, keys, AI services and setup. Absent in some layer tests. */
  release?: ReleaseDeps;
};

const FileQuery = z.string().refine((value) => !value.includes('\0'), 'Invalid file query');
const ListPath = FileQuery.refine(
  (value) => isAbsolute(value) || value === '~' || value.startsWith('~/'),
  'Use an absolute path or a path starting with ~/',
).optional();

function fail(
  status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 503,
  code: ApiErrorCode,
  message: string,
  budget?: BudgetTotals,
) {
  const body: ApiError = { error: { code, message, ...(budget ? { budget } : {}) } };
  return Response.json(body, { status });
}

function allowedLists(port: number, devOrigin: string | undefined) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  if (devOrigin) {
    const u = new URL(devOrigin);
    for (const name of ['localhost', '127.0.0.1']) {
      hosts.add(`${name}:${u.port}`);
      origins.add(`${u.protocol}//${name}:${u.port}`);
    }
  }
  return { hosts, origins };
}

export function createHttpApp(deps: HttpDeps): Hono {
  const { service, pool, approvals, sharedFiles, macFiles, sandbox, memory } = deps;
  const heartbeatMs = deps.heartbeatMs ?? 15_000;
  const { hosts, origins } = allowedLists(deps.port, deps.devOrigin);
  // Browsers share cookies across ports. Use the server port even through the dev proxy.
  const cookieName = sessionCookieName(deps.port);
  const app = new Hono();

  // nothing from the agent can run as script; no third-party content.
  app.use('*', async (c, next) => {
    await next();
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
  });

  // Open, so a launcher can tell the server is up; it says nothing about your conversations.
  app.get('/healthz', (c) => c.json({ ok: true, openConversations: pool.openCount() }));

  // Other websites and other devices must not drive the agent.
  app.use('/api/*', async (c, next) => {
    const host = c.req.header('host');
    if (!host || !hosts.has(host)) return fail(403, 'forbidden', 'Unexpected Host header');
    const origin = c.req.header('origin');
    if (origin ? !origins.has(origin) : c.req.method !== 'GET') {
      return fail(403, 'forbidden', 'Unexpected or missing Origin header');
    }
    await next();
  });

  // R15, D13: only the browser that opened this launch's link may use the app.
  app.use('*', async (c, next) => {
    if (!deps.auth) return next();
    const url = new URL(c.req.url);
    const offered = url.searchParams.get(LAUNCH_PARAM);
    const token = cookieOf(c.req.header('cookie'), cookieName);
    if (offered !== null && c.req.method === 'GET') {
      const host = c.req.header('host');
      if (!host || !hosts.has(host)) return fail(403, 'forbidden', 'Unexpected Host header');
      const exchanged = deps.auth.exchange(offered);
      c.header('Cache-Control', 'no-store');
      if (exchanged)
        c.header('Set-Cookie', sessionCookie(cookieName, exchanged, deps.auth.sessionIdleMs));
      else if (token && deps.auth.isSession(token, true))
        c.header('Set-Cookie', sessionCookie(cookieName, token, deps.auth.sessionIdleMs));
      else return c.text(OPEN_AGAIN, 401);
      return c.redirect('/', 302);
    }
    const stream =
      url.pathname === '/api/events' || /^\/api\/conversations\/[^/]+\/events$/.test(url.pathname);
    const memoryRecovery =
      c.req.method === 'GET' &&
      url.searchParams.get('includeLines') === '1' &&
      /^\/api\/conversations\/[^/]+\/memory-cards$/.test(url.pathname);
    // Background reads must not keep an unattended tab signed in.
    const counted =
      !stream &&
      !memoryRecovery &&
      (url.pathname.startsWith('/api/') ||
        (c.req.method === 'GET' && !url.pathname.startsWith('/assets/')));
    c.header('Cache-Control', 'no-store');
    if (deps.auth.isSession(token, counted)) {
      if (counted && token)
        c.header('Set-Cookie', sessionCookie(cookieName, token, deps.auth.sessionIdleMs));
      return next();
    }
    if (url.pathname.startsWith('/api/')) return fail(401, 'unauthorized', OPEN_AGAIN);
    return c.text(OPEN_AGAIN, 401);
  });

  app.onError((error) => {
    if (error instanceof ZodError)
      return fail(400, 'bad_request', error.issues.map((i) => i.message).join('; '));
    if (error instanceof SyntaxError) return fail(400, 'bad_request', 'Body must be JSON');
    if (error instanceof MacPrivateFolder) return fail(403, 'forbidden', error.message);
    if (error instanceof MacPermissionDenied)
      return Response.json(
        {
          error: { code: 'mac_access_denied', message: error.message, macAccess: error.access },
        } satisfies ApiError,
        { status: 403 },
      );
    if (error instanceof NotFound) return fail(404, 'not_found', error.message);
    if (error instanceof Conflict) return fail(409, 'conflict', error.message);
    if (error instanceof ShareRefused) return fail(400, 'refused', error.message);
    if (error instanceof Refused) return fail(422, 'refused', error.message);
    if (error instanceof BudgetExceeded)
      return fail(429, 'budget_exceeded', error.message, error.totals);
    if (error instanceof ConversationBroken) return fail(503, 'cant_open', error.message);
    if (error instanceof SharedDownloadFailed) return fail(500, 'internal', error.message);
    console.error(redactedJson({ error: String(error) }));
    return fail(500, 'internal', 'Something went wrong');
  });

  app.post('/api/sessions/revoke-all', (c) => {
    deps.auth?.revokeAll();
    c.header('Set-Cookie', clearSessionCookie(cookieName));
    return c.body(null, 204);
  });

  // The models a conversation can switch to now, with labels and prices.
  app.get('/api/models', (c) => {
    const models = deps.settings().models;
    return c.json(deps.release ? deps.release.registry.describe(models) : []);
  });

  if (deps.release) addReleaseRoutes(app, deps.release);
  addMemoryRoutes(app, deps);

  // What this launch offers (models, whether web search is set up, limits). Never a key.
  app.get('/api/settings', (c) => c.json(deps.settings()));

  app.get('/api/conversations', (c) => c.json(service.list()));

  app.post('/api/conversations', async (c) => {
    const body = CreateConversationRequest.parse(await c.req.json().catch(() => ({})));
    return c.json(service.create(body), 201);
  });

  app.get('/api/conversations/:id', (c) => c.json(service.get(c.req.param('id'))));

  app.patch('/api/conversations/:id', async (c) => {
    const body = UpdateConversationRequest.parse(await c.req.json());
    return c.json(await service.update(c.req.param('id'), body));
  });

  app.delete('/api/conversations/:id', async (c) => {
    await service.delete(c.req.param('id'));
    return c.body(null, 204);
  });

  app.post('/api/conversations/:id/messages', async (c) => {
    const body = SendMessageRequest.parse(await c.req.json());
    return c.json(await service.send(c.req.param('id'), body), 202);
  });

  app.post('/api/conversations/:id/abort', async (c) => {
    await service.abort(c.req.param('id'));
    return c.body(null, 204);
  });

  // ----- approvals -----

  app.get('/api/conversations/:id/approvals', (c) => {
    const id = c.req.param('id');
    service.get(id); // 404 for an unknown conversation
    const raw = c.req.query('status');
    const status = raw === undefined ? undefined : ApprovalStatus.parse(raw);
    return c.json(approvals.list(id, status));
  });

  // The only way to approve (invariant 7): a person, through this route.
  app.post('/api/approvals/:approvalId', async (c) => {
    const body = DecideApprovalRequest.parse(await c.req.json());
    return c.json(await approvals.decide(c.req.param('approvalId'), body));
  });

  app.get('/api/files/list', async (c) =>
    c.json(await macFiles.list(ListPath.parse(c.req.query('path')))),
  );

  app.get('/api/files/recent', async (c) => c.json(await macFiles.recent()));

  app.get('/api/files/search', async (c) =>
    c.json(await macFiles.search(FileQuery.parse(c.req.query('q') ?? ''), c.req.raw.signal)),
  );

  app.get('/api/conversations/:id/shared', (c) => {
    const id = c.req.param('id');
    service.get(id);
    return c.json(sharedFiles.listing(id));
  });

  app.get('/api/conversations/:id/shared/download', async (c) => {
    const id = c.req.param('id');
    service.get(id);
    const name = FileQuery.parse(c.req.query('name'));
    const download = await sharedFiles.download(id, name, c.req.raw.signal);
    const filename = encodeURIComponent(download.filename).replace(
      /['()*]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return new Response(download.body, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${filename}`,
        'Cache-Control': 'no-store',
      },
    });
  });

  // Internal pause route. 202: a pause asked during a command happens when it ends.
  app.post('/api/conversations/:id/sandbox/pause', (c) => {
    const id = c.req.param('id');
    service.get(id); // 404
    void sandbox.pause(id).catch((error: unknown) => {
      console.error('sandbox pause failed', error);
    });
    return c.body(null, 202);
  });

  // (G5): Reset computer, only from your click. 204 when done; 409 while a
  // step runs.
  app.post('/api/conversations/:id/sandbox/reset', async (c) => {
    const id = c.req.param('id');
    service.get(id); // 404
    await sandbox.reset(id);
    return c.body(null, 204);
  });

  // ----- live updates -----

  // A memory error can include private text. Record only the fixed code.
  function readMemory<T>(read: () => T): T | undefined {
    try {
      return read();
    } catch {
      deps.log?.('memory_unavailable');
      return undefined;
    }
  }

  function sse(
    c: Context,
    run: (
      send: (data: unknown) => void,
      stream: SSEStreamingApi,
      closed: Promise<void>,
      close: () => void,
    ) => Promise<void>,
  ) {
    return streamSSE(c, async (stream) => {
      let close!: () => void;
      const closed = new Promise<void>((resolve) => (close = resolve));
      stream.onAbort(close);
      const send = (data: unknown) =>
        void stream.writeSSE({ data: JSON.stringify(data) }).catch(close);
      const heartbeat = setInterval(() => {
        if (deps.auth && !deps.auth.isSession(cookieOf(c.req.header('cookie'), cookieName))) {
          close();
          return;
        }
        void stream.write(': heartbeat\n\n').catch(close);
      }, heartbeatMs);
      try {
        await run(send, stream, closed, close);
      } finally {
        clearInterval(heartbeat);
      }
    });
  }

  app.get('/api/events', (c) =>
    sse(c, async (send, _stream, closed) => {
      let snapshotSent = false;
      const unsubscribe = service.subscribe((e) => {
        if (snapshotSent) send(e);
      });
      const unsubMemory = readMemory<() => void>(() =>
        memory.onChange(({ revision, items }) => {
          if (snapshotSent && unsubMemory)
            send({ type: 'memory', revision, count: items.length } satisfies ListEvent);
        }),
      );
      try {
        const view = unsubMemory ? readMemory(() => memory.view()) : undefined;
        send({
          type: 'snapshot',
          protocolVersion: PROTOCOL_VERSION,
          conversations: service.list(),
          memory: { revision: view?.revision ?? 0, count: view?.items.length ?? 0 },
        } satisfies ListEvent);
        snapshotSent = true;
        await closed;
      } finally {
        snapshotSent = false;
        unsubscribe();
        if (unsubMemory) readMemory(unsubMemory);
      }
    }),
  );

  app.get('/api/conversations/:id/events', (c) => {
    const id = c.req.param('id');
    service.get(id); // 404 before the stream starts
    return sse(c, async (send, _stream, closed, close) => {
      const emit = (e: ConversationEvent) => send(e);
      const unsubDeleted = service.onDeleted(id, () => {
        emit({ type: 'deleted' });
        close();
      });
      let snapshotSent = false;
      const unsubList = service.subscribe((e) => {
        if (snapshotSent && e.type === 'upsert' && e.conversation.id === id)
          emit({ type: 'conversation', conversation: e.conversation });
      });
      // Approvals that change before the snapshot is sent are already in it; later ones follow.
      const unsubApprovals = approvals.subscribe(id, (approval) => {
        if (snapshotSent) emit({ type: 'approval', approval });
      });
      // Changes before the snapshot are already in it (`snapshot.sandbox`); later ones follow.
      const unsubSandbox = sandbox.subscribe(id, (view) => {
        if (snapshotSent) emit({ type: 'sandbox', sandbox: view });
      });
      const subscribeMemory = () =>
        readMemory<() => void>(() =>
          memory.subscribe(id, (event) => {
            if (!snapshotSent || !unsubMemory) return;
            if ('card' in event) {
              if (event.card.conversationId === id) emit({ type: 'memory.card', card: event.card });
            } else emit({ type: 'memory.line', line: event.line });
          }),
        );
      let unsubMemory = subscribeMemory();
      let memoryRetry: ReturnType<typeof setTimeout> | undefined;
      let latestView: ProjectedView | undefined;
      function sendSnapshot(view: ProjectedView) {
        const memoryState = unsubMemory
          ? readMemory(() => memory.conversationState(id))
          : undefined;
        emit({
          type: 'snapshot',
          protocolVersion: PROTOCOL_VERSION,
          conversation: service.get(id),
          items: view.items,
          hasEarlier: view.hasEarlier,
          live: view.live,
          queued: view.queued,
          pendingApprovals: approvals.list(id, 'pending'),
          sandbox: sandbox.view(id),
          memoryCards: memoryState?.cards.filter((card) => card.conversationId === id) ?? [],
          memoryLines: memoryState?.lines ?? [],
          ...(memoryState ? {} : { memoryUnavailable: true }),
        });
      }
      function retryMemorySubscription(delay: number) {
        memoryRetry = setTimeout(() => {
          unsubMemory = subscribeMemory();
          if (!unsubMemory) retryMemorySubscription(Math.min(delay * 2, 10_000));
          // A new subscription may have missed changes after the browser's recovery read.
          else if (latestView) sendSnapshot(latestView);
        }, delay);
      }
      let lease: Awaited<ReturnType<HarnessPool['lease']>> | undefined;
      let stopWatch: (() => Promise<void>) | undefined;
      try {
        lease = await pool.lease(id);
        const sent = new Set<string>();
        let lastLive = '';
        stopWatch = await lease.harness.watch((view) => {
          latestView = view;
          const liveKey = JSON.stringify([view.live, view.queued]);
          if (!snapshotSent) {
            for (const item of view.items) sent.add(item.id);
            lastLive = liveKey;
            sendSnapshot(view);
            snapshotSent = true;
            return;
          }
          for (const item of view.items) {
            if (sent.has(item.id)) continue;
            sent.add(item.id);
            emit({ type: 'item', item });
          }
          if (liveKey !== lastLive) {
            lastLive = liveKey;
            emit({ type: 'live', live: view.live, queued: view.queued });
          }
        });
        if (!unsubMemory) retryMemorySubscription(500);
        await closed;
      } catch (error) {
        if (!(error instanceof ConversationBroken)) throw error;
        emit({ type: 'conversation', conversation: service.get(id) });
        close();
      } finally {
        snapshotSent = false;
        clearTimeout(memoryRetry);
        unsubDeleted();
        unsubList();
        unsubApprovals();
        unsubSandbox();
        if (unsubMemory) readMemory(unsubMemory);
        await stopWatch?.().catch(() => undefined);
        lease?.release();
      }
    });
  });

  return app;
}
