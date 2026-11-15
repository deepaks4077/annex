import { useCallback, useSyncExternalStore } from 'react';

/** The open conversation lives in the URL (#/c/<id>) so reloads and the back button work. */
function read(): string | null {
  const m = /^#\/c\/([\w-]+)$/.exec(window.location.hash);
  return m?.[1] ?? null;
}

function subscribe(cb: () => void) {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
}

export function useSelectedId(): [string | null, (id: string | null) => void] {
  const id = useSyncExternalStore(subscribe, read);
  const select = useCallback((next: string | null) => {
    window.location.hash = next ? `#/c/${next}` : '';
  }, []);
  return [id, select];
}
