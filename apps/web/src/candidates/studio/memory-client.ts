import {
  DecideResult,
  MemoryCard,
  PersonChangeResult,
  UndoResult,
  type CardDecisionRequest,
  type MemoryLimits,
  type MemoryView,
  type ModelInfo,
  type PersonChange,
  type Topic,
} from '@alexagent/protocol';
import { ApiFailure, call } from '../../api.ts';

export type MemoryPageData = MemoryView & {
  enabled: boolean;
  askFirst: boolean;
  topics: Topic[];
  used: { tokens: number; limitTokens: number };
  limits: MemoryLimits;
};

export const memoryApi = {
  read: (signal: AbortSignal) => call<MemoryPageData>('GET', '/api/memory', undefined, { signal }),
  async cards(conversationId: string): Promise<MemoryCard[]> {
    const result: unknown = await call('GET', memoryCardsPath(conversationId));
    if (!Array.isArray(result)) throw new Error('Invalid memory cards response');
    return result.map((card: unknown) => MemoryCard.parse(card));
  },
  async decide(conversationId: string, cardId: string, decision: CardDecisionRequest) {
    const path = `${memoryCardsPath(conversationId)}/${encodeURIComponent(cardId)}/decide`;
    try {
      return DecideResult.parse(await call('POST', path, decision));
    } catch (error) {
      if (error instanceof ApiFailure && [400, 404, 409, 422].includes(error.status)) {
        const result = DecideResult.safeParse(error.payload);
        if (result.success) return result.data;
      }
      throw error;
    }
  },
  async undo(undoId: string) {
    try {
      return UndoResult.parse(await call('POST', `/api/memory/undo/${encodeURIComponent(undoId)}`));
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 422) {
        const result = UndoResult.safeParse(error.payload);
        if (result.success) return result.data;
      }
      throw error;
    }
  },
  forgetAll: (revision: number) =>
    call<undefined>(
      'POST',
      '/api/memory/forget-all',
      { confirm: 'forget' },
      {
        headers: { 'X-Memory-Revision': String(revision) },
      },
    ),
  async apply(change: PersonChange): Promise<PersonChangeResult> {
    try {
      if (change.kind === 'add') {
        const { text, topics } = change;
        return await call<PersonChangeResult>('POST', '/api/memory', { text, topics });
      }
      const { memoryId, expectedVersion } = change;
      const path = `/api/memory/${encodeURIComponent(memoryId)}`;
      if (change.kind === 'forget') {
        const query = new URLSearchParams({ expectedVersion: String(expectedVersion) });
        return await call<PersonChangeResult>('DELETE', `${path}?${query.toString()}`);
      }
      const { text, topics } = change;
      return await call<PersonChangeResult>('PATCH', path, { text, topics, expectedVersion });
    } catch (error) {
      if (error instanceof ApiFailure && [400, 409, 422].includes(error.status)) {
        const result = PersonChangeResult.safeParse(error.payload);
        if (result.success) return result.data;
      }
      throw error;
    }
  },
};

const memoryCardsPath = (id: string) => `/api/conversations/${encodeURIComponent(id)}/memory-cards`;

export function memoryModelWarning(
  memory: MemoryPageData | undefined,
  model: Pick<ModelInfo, 'contextWindow'>,
): string | undefined {
  if (!memory?.enabled) return undefined;
  const { limits, used } = memory;
  const limit =
    model.contextWindow === undefined
      ? limits.maxTokens
      : Math.min(limits.maxTokens, Math.floor((model.contextWindow * limits.contextPercent) / 100));
  if (used.tokens <= limit) return undefined;
  const percent = Math.floor((limit / used.tokens) * 100);
  return `Your memories don’t all fit this model. Alex will see about ${percent}% of them.`;
}
