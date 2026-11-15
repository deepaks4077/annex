/**
 * Whether the page shows first-run setup or the app, plus the hooks
 * other parts of the app use:
 *
 * - `setupGate.runAgain` is **Settings → About → Run setup again**. Settings calls it.
 * - `setupGate.registerOpenSettings(fn)` lets Settings own where "Connect an AI service" and
 *   "Prepare again" lead. Until Settings registers, those open setup at the matching step.
 */
import { useSyncExternalStore } from 'react';
import { onSetupRequest } from '../state/setup-intent.ts';
import type { SetupState, SetupStepNumber } from './contract.ts';
import { httpSetupClient, type SetupClient } from './client.ts';
import type { SetupMode } from './controller.ts';

export type SettingsSection = 'ai-service' | 'web-search' | 'computer';

export type GateState = {
  phase: 'loading' | 'setup' | 'app';
  mode: SetupMode;
  /** Run setup again at this step (a banner's "Prepare it" or "Connect"). */
  startAt?: SetupStepNumber;
  /** The last GET /api/setup, for the banners (FS-Q4, FS-Q5). */
  status?: SetupState;
};

type Listener = () => void;

export class SetupGate {
  private state: GateState = { phase: 'loading', mode: 'first' };
  private readonly listeners = new Set<Listener>();
  private readonly client: SetupClient;
  private openSettingsHook: ((section: SettingsSection) => void) | undefined;
  private starter: { text?: string } | undefined;

  constructor(client: SetupClient = httpSetupClient) {
    this.client = client;
  }

  get = (): GateState => this.state;
  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  private set(next: GateState): void {
    this.state = next;
    for (const fn of this.listeners) fn();
  }

  /** On page load: setup until it's finished, then the app. */
  async load(): Promise<void> {
    try {
      const status = await this.client.state();
      this.set({
        phase: status.nextStep === null ? 'app' : 'setup',
        mode: 'first',
        status,
      });
    } catch {
      // A server without setup (or a passing hiccup): never lock the person out of the app.
      this.set({ phase: 'app', mode: 'first' });
    }
  }

  /** Re-reads the status for the banners, without leaving the app. */
  async refresh(): Promise<void> {
    try {
      const status = await this.client.state();
      this.set({ ...this.state, status });
    } catch {
      /* keep the last one */
    }
  }

  /**
   * Settings → Run setup again: the same screens from Welcome, filled in with the current
   * choices; keys and conversations untouched. The server clears only the progress, so closing
   * halfway resumes like a first run (FS5). With `startAt`, opens that one step (Prepare again, or a
   * banner) without clearing anything.
   */
  runAgain = async (startAt?: SetupStepNumber): Promise<void> => {
    if (startAt === undefined) {
      const status = await this.client.restart().catch(() => undefined);
      if (status) this.state = { ...this.state, status };
    }
    this.set({
      phase: 'setup',
      mode: 'again',
      ...(startAt ? { startAt } : {}),
      ...(this.state.status ? { status: this.state.status } : {}),
    });
  };

  /** Setup's last button. `starter` is a starter idea to send in the first conversation. */
  finished = async (starter?: string): Promise<void> => {
    // A first run opens the first conversation; Run setup again just goes back, unless an idea
    // was picked.
    this.starter =
      starter !== undefined ? { text: starter } : this.state.mode === 'first' ? {} : undefined;
    this.set({
      phase: 'app',
      mode: 'first',
      ...(this.state.status ? { status: this.state.status } : {}),
    });
    await this.refresh();
  };

  /** The first conversation to start after setup, once. */
  takeStarter(): { text?: string } | undefined {
    const starter = this.starter;
    this.starter = undefined;
    return starter;
  }

  registerOpenSettings(fn: (section: SettingsSection) => void): () => void {
    this.openSettingsHook = fn;
    return () => {
      if (this.openSettingsHook === fn) this.openSettingsHook = undefined;
    };
  }

  openSettings = (section: SettingsSection): void => {
    if (this.openSettingsHook) this.openSettingsHook(section);
    else void this.runAgain(section === 'computer' ? 3 : section === 'web-search' ? 5 : 4);
  };
}

export const setupGate = new SetupGate();

// The account menu and Settings ask for setup through state/setup-intent.ts: 'start' is
// Run setup again, 'sandbox' is Alex's computer → Prepare again.
onSetupRequest((entry) => void setupGate.runAgain(entry === 'sandbox' ? 3 : undefined));

export function useSetupGate(): GateState {
  return useSyncExternalStore(setupGate.subscribe, setupGate.get);
}
