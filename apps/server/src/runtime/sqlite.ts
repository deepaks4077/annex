// invariant 10: Bun-only APIs live in runtime/.
import { Database } from 'bun:sqlite';
import { basename } from 'node:path';

export type SqlDatabase = Database;

export function openDatabase(path: string): SqlDatabase {
  const db = new Database(path, { create: true, strict: true });
  db.run('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  // Full page erasure is required for the store that holds memories.
  if (basename(path) === 'app.sqlite') db.run('PRAGMA secure_delete = ON');
  return db;
}
