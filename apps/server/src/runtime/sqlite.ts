// invariant 10: Bun-only APIs live in runtime/.
import { Database } from 'bun:sqlite';

export type SqlDatabase = Database;

export function openDatabase(path: string): SqlDatabase {
  const db = new Database(path, { create: true, strict: true });
  db.run('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  return db;
}
