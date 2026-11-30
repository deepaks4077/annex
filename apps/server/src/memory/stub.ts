import type { MemoryAdmin, MemoryDeps, MemoryPersonApi } from './types.ts';

const noop = () => undefined;
const memoryOff = () => ({ refused: 'memory_off' as const });

/** The disabled service until memory storage and editing are implemented. */
export function createMemoryStub(_deps: MemoryDeps): MemoryPersonApi & MemoryAdmin {
  return {
    decide: memoryOff,
    undo: memoryOff,
    apply: memoryOff,
    forgetAll: noop,
    view: () => ({ revision: 0, items: [] }),
    topics: () => [],
    conversationState: () => ({ cards: [], lines: [] }),
    subscribe: () => noop,
    onChange: () => noop,
    forgetConversation: noop,
    sweep: noop,
  };
}
