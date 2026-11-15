/** Contract between the account menu / Settings and the first-run setup flow. */
export type SetupEntry = 'start' | 'sandbox';

type Listener = (entry: SetupEntry) => void;
const listeners = new Set<Listener>();

/** Ask the setup flow to open: from the beginning, or at "Prepare Alex's computer again". */
export function requestSetup(entry: SetupEntry): void {
  for (const listener of listeners) listener(entry);
}

/** The setup flow subscribes; returns an unsubscribe function. */
export function onSetupRequest(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
