// invariant 10: Bun-only APIs live in runtime/.
import type { Hono } from 'hono';
import { serveStatic } from '@hono/bun';

export function serveWebApp(app: Hono, webDist: string): void {
  app.use('/*', serveStatic({ root: webDist }));
  // Single-page app: unknown paths get index.html.
  app.get('*', serveStatic({ root: webDist, path: 'index.html' }));
}

export function listen(app: Hono, port: number): { stop(): Promise<void> } {
  const server = Bun.serve({
    hostname: '127.0.0.1', // R15: loopback only
    port,
    fetch: app.fetch,
    idleTimeout: 60, // seconds; SSE sends a heartbeat every 15 s
  });
  return { stop: () => server.stop(true) };
}
