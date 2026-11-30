import type { SharedEntry } from '@alexagent/protocol';
import type { SqlDatabase } from '../runtime/sqlite.ts';
import { HIDDEN_PREFIX } from './shared-guest.ts';

export function migrateSnapshot(db: SqlDatabase): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS shared_snapshots (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
      entries TEXT NOT NULL
    );
  `);
}

export type SnapshotEntry = Omit<SharedEntry, 'from' | 'realPath'> & { rawName: string };

const TAB = 9;
const NUL = 0;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Snapshot lines are NUL-terminated. The name may contain tabs, newlines and non-UTF-8 bytes. */
export async function readSnapshot(stream: ReadableStream<Uint8Array>): Promise<SnapshotEntry[]> {
  const reader = stream.getReader();
  const entries: SnapshotEntry[] = [];
  const undecodable: { entry: SnapshotEntry; escaped: string }[] = [];
  const names = new Set<string>();
  let remaining = Buffer.alloc(0);
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const data = Buffer.concat([remaining, chunk.value]);
      let start = 0;
      for (let end = data.indexOf(NUL); end !== -1; end = data.indexOf(NUL, start)) {
        const record = data.subarray(start, end);
        start = end + 1;
        const sizeEnd = record.indexOf(TAB, 2);
        const timeEnd = record.indexOf(TAB, sizeEnd + 1);
        if (record[1] !== TAB || sizeEnd < 0 || timeEnd < 0) continue;
        const type = record[0];
        if (type !== 100 && type !== 102) continue;
        const size = Number(record.toString('ascii', 2, sizeEnd));
        const modified = new Date(Number(record.toString('ascii', sizeEnd + 1, timeEnd)) * 1000);
        const raw = record.subarray(timeEnd + 1);
        if (!raw.length || !Number.isFinite(modified.valueOf()) || !Number.isSafeInteger(size))
          continue;
        if (raw.subarray(0, HIDDEN_PREFIX.length).toString() === HIDDEN_PREFIX) continue;
        const entry: SnapshotEntry = {
          name: '',
          kind: type === 100 ? 'folder' : 'file',
          size,
          modified: modified.toISOString(),
          rawName: raw.toString('base64'),
        };
        entries.push(entry);
        try {
          entry.name = decoder.decode(raw);
          names.add(entry.name);
        } catch {
          // Keep real UTF-8 names unchanged. Reserve aliases only for names the browser can't encode.
          undecodable.push({ entry, escaped: raw.toString('hex') });
        }
      }
      remaining = Buffer.from(data.subarray(start));
      if (remaining.length > 1024) throw new Error('Invalid Shared snapshot record');
    }
    if (remaining.length) throw new Error('Incomplete Shared snapshot');
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  for (const { entry, escaped } of undecodable) {
    entry.name = `File name bytes ${escaped}`;
    while (names.has(entry.name)) entry.name += ' ';
    names.add(entry.name);
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}
