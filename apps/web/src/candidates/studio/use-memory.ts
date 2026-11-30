import { useEffect, useRef, useState } from 'react';
import type { AppSettings, MemoryCount, MemoryItem } from '@alexagent/protocol';
import { settingsStore } from '../../state/stores.ts';
import { memoryApi, type MemoryPageData } from './memory-client.ts';

export type MemoryLoad = { view?: MemoryPageData; error?: true; awaitingRevision?: boolean };
export type MemoryPageState = MemoryLoad & {
  refresh: () => void;
  updateItems: (update: (view: MemoryPageData) => MemoryItem[]) => void;
};
const empty: MemoryLoad = {};

export function useMemory(
  active: boolean,
  revision: MemoryCount | undefined,
  settings: AppSettings | undefined,
): MemoryPageState {
  const [result, setResult] = useState<MemoryLoad>(empty);
  const [reload, setReload] = useState(0);
  const reading = useRef<AbortController>(null);
  const enabled = settings?.memory.enabled;
  const askFirst = settings?.memory.askFirst;
  const defaultModel = settings?.defaultModel;
  if (!active && result !== empty) setResult(empty);
  useEffect(() => {
    if (!active) return;
    const request = new AbortController();
    reading.current = request;
    const confirmSettings = settingsStore.beginMemoryRead();
    void memoryApi.read(request.signal).then(
      (view) => {
        if (request.signal.aborted) return;
        confirmSettings(view);
        setResult({ view });
      },
      () => {
        if (request.signal.aborted) return;
        setResult((previous) => {
          const { view } = previous;
          if (view && revision && view.revision < revision.revision)
            return { view: { ...view, items: [] }, error: true };
          return { ...previous, error: true };
        });
      },
    );
    return () => request.abort();
  }, [active, revision, reload, enabled, askFirst, defaultModel]);
  const awaitingRevision = !!revision && !!result.view && result.view.revision < revision.revision;
  return {
    ...result,
    awaitingRevision,
    refresh: () => setReload((number) => number + 1),
    updateItems(update) {
      // A read sent before this write was confirmed could restore the old rows.
      reading.current?.abort();
      setResult((previous) => {
        const { view } = previous;
        if (!view) return previous;
        const items = update(view);
        const used = items.length === 0 ? { ...view.used, tokens: 0 } : view.used;
        return { ...previous, view: { ...view, items, used } };
      });
    },
  };
}
