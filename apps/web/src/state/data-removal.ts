/** Survives Studio unmounting if a final in-flight request notices the cleared session. */
let removed = false;
const listeners = new Set<() => void>();
export const dataRemovalState = {
  get: () => removed,
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  complete: () => {
    removed = true;
    for (const listener of listeners) listener();
  },
};
