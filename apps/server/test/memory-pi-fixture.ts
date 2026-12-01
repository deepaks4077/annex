import type { Message } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  createRegistry,
  Harness,
  type Conversation,
  type EntryDraft,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

export const SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';

export const FIXTURE_TIME = Date.UTC(2026, 10, 20);

/** Seed older or unusual Pi records while Annex is closed. No memory code is installed here. */
export async function seedPi(path: string, write: (root: Conversation) => Promise<void>) {
  const harness = await Harness.open(
    await openNodeSqliteStorage(path),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  try {
    await write(await harness.root(BACKGROUND_CONTEXT));
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

export function appendPi(root: Conversation, entries: EntryDraft[]) {
  return root.commit(async (tx) => {
    for (const entry of entries) await tx.appendEntry(root.id, entry);
  }, BACKGROUND_CONTEXT);
}

export function userEntry(
  requestId: string,
  text: string,
  timestamp = FIXTURE_TIME,
  content: Extract<Message, { role: 'user' }>['content'] = text,
): EntryDraft {
  return {
    kind: 'app.user',
    model: [{ role: 'user', content, timestamp }],
    data: { requestId, text },
  };
}
