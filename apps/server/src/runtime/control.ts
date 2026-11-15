/** Private launcher channel. Never mounted by the HTTP app or exposed on TCP. */
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import type { Config } from '../config.ts';

type Paths = Pick<Config, 'dataDir' | 'runtimeDir'>;
export function controlSocketPath(config: Paths): string {
  const normal = join(config.dataDir, 'control.sock');
  if (Buffer.byteLength(normal) < 104) return normal;
  const id = createHash('sha256').update(resolve(config.dataDir)).digest('hex').slice(0, 16);
  const fallback = join(config.runtimeDir, `control-${id}`, 'control.sock');
  if (Buffer.byteLength(fallback) >= 104)
    throw new Error(
      'Control socket path is too long; set ALEXAGENT_RUNTIME_DIR to a shorter private folder.',
    );
  return fallback;
}

/** Refuse symlinks and folders belonging to somebody else, including a preexisting fallback. */
export function privateDirectory(path: string, strict = false): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.())
    throw new Error('The control folder must be a directory owned by your account.');
  if (strict && (stat.mode & 0o777) !== 0o700)
    throw new Error('The fallback control folder must have mode 0700.');
  chmodSync(path, 0o700);
}

/** Caller holds the process lock, so any socket left here is from an exited server. */
export async function listenControl(config: Paths, mintLink: () => string) {
  const path = controlSocketPath(config);
  privateDirectory(config.dataDir);
  privateDirectory(dirname(path), dirname(path) !== config.dataDir);
  try {
    const stat = lstatSync(path);
    if (!stat.isSocket() || stat.uid !== process.getuid?.())
      throw new Error('Refusing to replace an unexpected control socket file.');
    rmSync(path);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST' || req.url !== '/launch-link') {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ url: mintLink() }));
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  await new Promise<void>((accept, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      try {
        chmodSync(path, 0o600);
        accept();
      } catch (error) {
        server.close();
        reject(error instanceof Error ? error : new Error('Could not secure the control socket'));
      }
    });
  });
  return {
    path,
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((accept, reject) =>
        server.close((error) => (error ? reject(error) : accept())),
      );
      rmSync(path, { force: true });
    },
  };
}

/** Uses only a Unix socket; the server's reply supplies the actual origin (including Vite). */
export async function requestLaunchLink(config: Paths): Promise<string> {
  return new Promise((accept, reject) => {
    const req = request(
      {
        socketPath: controlSocketPath(config),
        path: '/launch-link',
        method: 'POST',
        timeout: 5000,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
          if (body.length > 4096) req.destroy(new Error('Invalid launcher reply'));
        });
        res.on('end', () => {
          try {
            const reply: unknown = JSON.parse(body);
            if (
              res.statusCode !== 200 ||
              typeof reply !== 'object' ||
              !reply ||
              !('url' in reply) ||
              typeof reply.url !== 'string'
            )
              throw new Error('Invalid launcher reply');
            accept(reply.url);
          } catch {
            reject(new Error('Invalid launcher reply'));
          }
        });
        res.on('error', () => reject(new Error('Could not read the launcher reply')));
      },
    );
    req.on('timeout', () => req.destroy(new Error('Annex did not answer in time')));
    req.on('error', () =>
      reject(
        new Error(
          `Annex is not running in ${config.dataDir}. Start it with bun run start. For the development app, use bun run dev and bun run open:dev.`,
        ),
      ),
    );
    req.end();
  });
}
