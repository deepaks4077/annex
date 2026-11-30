/** Local sign-in: single-use links and durable, hashed idle sessions. */
import { createHash, randomBytes } from 'node:crypto';
import type { SqlDatabase } from '../runtime/sqlite.ts';
import { openDatabase } from '../runtime/sqlite.ts';

export const LAUNCH_PARAM = 'launch';
export const SESSION_IDLE_MS = 30 * 24 * 60 * 60_000;

function sessionIdleMs(): number {
  const value = process.env.ALEXAGENT_SESSION_IDLE_MS;
  if (value === undefined) return SESSION_IDLE_MS;
  const ms = Number(value);
  if (!Number.isSafeInteger(ms) || ms <= 0)
    throw new Error('ALEXAGENT_SESSION_IDLE_MS must be a positive integer');
  return ms;
}
export const LINK_TTL_MS = 2 * 60_000;
export const STARTUP_LINK_TTL_MS = 10 * 60_000;
const WRITE_INTERVAL_MS = 60_000;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
type Session = { last_used_at: number; expires_at: number };

export class LaunchAuth {
  readonly secret: string;
  readonly sessionIdleMs: number;
  private readonly db: SqlDatabase;
  private readonly now: () => number;
  private readonly pending = new Map<string, number>();
  private readonly recent = new Map<string, Session>();

  constructor(opts: { db?: SqlDatabase; secret?: string | undefined; now?: () => number }) {
    this.sessionIdleMs = sessionIdleMs();
    this.db = opts.db ?? openDatabase(':memory:');
    this.now = opts.now ?? Date.now;
    this.db.run(`CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    )`);
    this.secret = opts.secret ?? randomBytes(32).toString('base64url');
    this.pending.set(hash(this.secret), this.now() + STARTUP_LINK_TTL_MS);
    this.db.run('DELETE FROM sessions WHERE expires_at <= ?', [this.now()]);
  }

  mint(): string {
    const now = this.now();
    for (const [key, expires] of this.pending) if (expires <= now) this.pending.delete(key);
    if (this.pending.size >= 128) {
      const oldest = this.pending.keys().next().value;
      if (oldest) this.pending.delete(oldest);
    }
    const secret = randomBytes(32).toString('base64url');
    this.pending.set(hash(secret), now + LINK_TTL_MS);
    return secret;
  }

  exchange(candidate: string): string | undefined {
    const key = hash(candidate);
    const expires = this.pending.get(key);
    this.pending.delete(key);
    if (expires === undefined || expires <= this.now()) return undefined;
    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    this.db.run('INSERT INTO sessions VALUES (?, ?, ?, ?)', [
      hash(token),
      now,
      now,
      now + this.sessionIdleMs,
    ]);
    return token;
  }

  /** SSE (including reconnects) authenticates without counting as activity. */
  isSession(token: string | undefined, touch = false): boolean {
    if (!token) return false;
    const key = hash(token);
    const stored = this.db
      .query<Session, [string]>(
        'SELECT last_used_at, expires_at FROM sessions WHERE token_hash = ?',
      )
      .get(key);
    if (!stored) {
      this.recent.delete(key);
      return false;
    }
    const session = this.recent.get(key) ?? stored;
    const now = this.now();
    if (session.expires_at <= now) {
      this.db.run('DELETE FROM sessions WHERE token_hash = ?', [key]);
      this.recent.delete(key);
      return false;
    }
    if (touch) {
      const latest = { last_used_at: now, expires_at: now + this.sessionIdleMs };
      if (now - stored.last_used_at >= WRITE_INTERVAL_MS) {
        this.write(key, latest);
        this.recent.delete(key);
      } else this.recent.set(key, latest);
    }
    return true;
  }

  /** Graceful shutdown saves activity since the last throttled write. A crash can lose <1 minute. */
  flush(): void {
    for (const [key, session] of this.recent) this.write(key, session);
    this.recent.clear();
  }
  private write(key: string, session: Session): void {
    this.db.run('UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE token_hash = ?', [
      session.last_used_at,
      session.expires_at,
      key,
    ]);
  }
  logout(token: string | undefined): void {
    if (!token) return;
    const key = hash(token);
    this.db.run('DELETE FROM sessions WHERE token_hash = ?', [key]);
    this.recent.delete(key);
  }
  revokeAll(): void {
    this.db.run('DELETE FROM sessions');
    this.recent.clear();
  }
  link(base: string, dev: boolean, secret = this.secret): string {
    return `${base}${dev ? '/api/session' : '/'}?${LAUNCH_PARAM}=${secret}`;
  }
}

export function cookieOf(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}
export const sessionCookieName = (port: number) => `alexagent_session_${port}`;
export const sessionCookie = (name: string, token: string, idleMs = SESSION_IDLE_MS) =>
  `${name}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.ceil(idleMs / 1000)}`;
export const clearSessionCookie = (name: string) =>
  `${name}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
export const OPEN_AGAIN =
  "This Annex link has expired or was already used, or this browser isn't signed in yet. To open Annex, run bun run open in Terminal, in Annex's folder.";
