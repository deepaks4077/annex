import { useEffect, useSyncExternalStore } from 'react';
import { api, authState } from './api.ts';
import { Studio } from './candidates/studio/Studio.tsx';
import { StoppedScreen } from './candidates/studio/StoppedScreen.tsx';
import { dataRemovalState } from './state/data-removal.ts';
import { httpSetupClient } from './setup/client.ts';
import { setupGate, useSetupGate } from './setup/gate.ts';
import { Setup } from './setup/Setup.tsx';

export function App() {
  const unauthorized = useSyncExternalStore(authState.subscribe, authState.get);
  const removed = useSyncExternalStore(dataRemovalState.subscribe, dataRemovalState.get);
  const gate = useSetupGate();
  useEffect(() => {
    void api.settings().catch(() => undefined);
    void setupGate.load();
  }, []);
  if (removed) return <StoppedScreen />;
  if (unauthorized)
    return (
      <main className="signin-message">
        <h1>Annex is running</h1>
        <p>
          To open it, run <code>bun run open</code> in Terminal, in Annex&rsquo;s folder.
        </p>
      </main>
    );
  if (gate.phase === 'loading') return null;
  // First-run setup comes before the conversation list.
  if (gate.phase === 'setup')
    return (
      <Setup
        key={`${gate.mode}-${gate.startAt ?? ''}`}
        client={httpSetupClient}
        mode={gate.mode}
        {...(gate.startAt ? { startAt: gate.startAt } : {})}
        onFinish={(starter) => void setupGate.finished(starter)}
      />
    );
  return <Studio />;
}
