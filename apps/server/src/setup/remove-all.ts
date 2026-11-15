/**
 * Remove all Annex data (FS-Q6). Two halves:
 * - `removeLiveData`, while the app runs: every conversation through the normal delete (its sandbox,
 *   folder copy, undo points and record), then Annex's own Keychain items.
 * - `wipeFolders`, after a clean shutdown: the data folder's contents, the sandbox folder (the
 *   prepared system) and the folder-copies folder. Never a person's real folders.
 */
import { readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { RemoveAllDataResponse } from '@alexagent/protocol';
import type { ConversationService } from '../conversations/service.ts';
import { KEY_KINDS, type KeyStore } from '../runtime/secrets.ts';
import type { SandboxManager } from '../tools/sandbox/contract.ts';

export async function removeLiveData(deps: {
  service: ConversationService;
  sandboxes: SandboxManager;
  keys: KeyStore;
}): Promise<RemoveAllDataResponse['removed']> {
  const sandboxes = deps.sandboxes
    .list()
    .filter((s) => !['deleted', 'deleting', 'none'].includes(s.state)).length;
  const conversations = deps.service.list();
  for (const c of conversations) await deps.service.delete(c.id);
  let keychainItems = 0;
  for (const kind of KEY_KINDS)
    if (deps.keys.removable(kind) && (await deps.keys.remove(kind))) keychainItems++;
  return { conversations: conversations.length, sandboxes, keychainItems };
}

/** A folder that may be emptied: absolute, and not `/` or the home folder itself (or above it). */
export function safeToWipe(dir: string, home = homedir()): boolean {
  const d = resolve(dir);
  if (!isAbsolute(dir) || d === '/' || home.startsWith(d)) return false;
  return true;
}

/** Empties each folder (keeps the folder itself, as the data folder's lock may live in it). */
export function wipeFolders(dirs: string[], home = homedir()): string[] {
  const refused: string[] = [];
  for (const dir of dirs) {
    if (!safeToWipe(dir, home)) {
      refused.push(dir);
      continue;
    }
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) rmSync(resolve(dir, name), { recursive: true, force: true });
  }
  return refused;
}
