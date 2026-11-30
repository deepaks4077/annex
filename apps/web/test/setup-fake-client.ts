/** A scripted SetupClient for the setup tests, on the protocol's types. Keys here are made up. */
/* eslint-disable @typescript-eslint/require-await -- the fake answers like the real, async client */
import { DEFAULT_MEMORY_LIMITS, DEFAULT_OPENROUTER_MODEL, SETUP_STEPS } from '@alexagent/protocol';
import type { SetupClient } from '../src/setup/client.ts';
import type {
  AppSettings,
  KeyService,
  KeyStatus,
  KeyTestResult,
  ModelInfo,
  PlatformInfo,
  SandboxPrepareEvent,
  SandboxReadiness,
  SetupNeed,
  SetupState,
  SetupStep,
  SetupStepNumber,
} from '../src/setup/contract.ts';
import { stepName } from '../src/setup/contract.ts';

export const FAKE_KEY = 'sk-or-v1-made-up-test-key-0000000000wxyz';
export const FAKE_SEARCH_KEY = 'tf-made-up-search-key-1111111111abcd';

export const CHEAP_MODEL: ModelInfo = {
  id: DEFAULT_OPENROUTER_MODEL,
  label: 'DeepSeek V4.1 Flash',
  description: 'Fast and good value',
  provider: 'openrouter',
  tested: true,
  priceHint: { perAnswerUsd: 0.0013, answersPerFiveUsd: 3846 },
};
export const DEAR_MODEL: ModelInfo = {
  id: 'openrouter/example/stronger',
  label: 'A stronger model',
  description: 'Better at hard, many-step tasks',
  provider: 'openrouter',
  tested: false,
  priceHint: { perAnswerUsd: 0.022, answersPerFiveUsd: 227 },
};
export const MODELS = [CHEAP_MODEL, DEAR_MODEL];

export const GOOD_MAC: PlatformInfo = {
  appleSilicon: true,
  macos: '26.1',
  virtualization: true,
  freeDiskGb: 120,
  enoughDisk: true,
  keychain: true,
  ok: true,
};

export function mac(patch: Partial<PlatformInfo>): PlatformInfo {
  const p = { ...GOOD_MAC, ...patch };
  return {
    ...p,
    enoughDisk: patch.enoughDisk ?? (p.freeDiskGb ?? 0) >= 5,
    ok:
      p.appleSilicon &&
      p.virtualization !== false &&
      p.keychain &&
      (patch.enoughDisk ?? (p.freeDiskGb ?? 0) >= 5),
  };
}

const noKey: KeyStatus = {
  set: false,
  last4: null,
  testedAt: null,
  setByEnvironment: false,
  problem: null,
};
export const savedKey = (last4: string, patch: Partial<KeyStatus> = {}): KeyStatus => ({
  ...noKey,
  set: true,
  last4,
  testedAt: '2026-11-12T10:00:00Z',
  ...patch,
});

export type FakeOptions = {
  /** Steps already done, by number. */
  done?: SetupStepNumber[];
  needs?: SetupNeed[];
  platform?: PlatformInfo;
  sandboxState?: SandboxReadiness['state'];
  settings?: Partial<AppSettings>;
  providerKey?: KeyStatus;
  searchKey?: KeyStatus;
  /** Results of successive key tests, per service (the last one repeats). */
  tests?: Partial<Record<KeyService, KeyTestResult[]>>;
  /** Successive sandbox runs (the last one repeats). `done`/`failed` get the setup state added. */
  sandboxRuns?: ('ready' | { fail: string; message: string; details?: string } | number)[][];
  failCompleteStep?: boolean;
  modelsError?: string;
};

export function fakeClient(options: FakeOptions = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  const completed = new Set<SetupStep>((options.done ?? []).map(stepName));
  const skipped = new Set<SetupStep>();
  let needs = new Set<SetupNeed>(options.needs ?? []);
  let failures = 0;
  let sandboxState: SandboxReadiness['state'] =
    options.sandboxState ?? (needs.has('sandbox') ? 'not-prepared' : 'ready');
  let settings: AppSettings = {
    agentName: 'Alex',
    yourName: null,
    aboutYou: null,
    howToWork: null,
    memory: { enabled: true, askFirst: true },
    memoryLimits: { ...DEFAULT_MEMORY_LIMITS },
    memoryLimitsSetByEnvironment: [],
    defaultModel: DEFAULT_OPENROUTER_MODEL,
    models: [DEFAULT_OPENROUTER_MODEL],
    webSearch: false,
    webSearchReady: false,
    budget: { conversationCapUsd: 2, dailyCapUsd: 5, todayUsd: 0 },
    setByEnvironment: [],
    version: '0.1.0',
    ...options.settings,
  };
  let providerKey = options.providerKey ?? noKey;
  let searchKey = options.searchKey ?? noKey;
  const tests = { openrouter: 0, tinyfish: 0 };
  let sandboxRun = 0;

  const state = (): SetupState => ({
    completedSteps: SETUP_STEPS.filter((s) => completed.has(s)),
    skippedSteps: SETUP_STEPS.filter((s) => skipped.has(s)),
    nextStep: SETUP_STEPS.find((s) => !completed.has(s)) ?? null,
    needs: [...needs],
    platform: options.platform ?? GOOD_MAC,
    sandbox: {
      state: sandboxState,
      failures,
      diskGb: 1,
      totals: { count: 0, running: 0, paused: 0, diskUsedGb: null },
    },
  });

  const client: SetupClient = {
    state: async () => {
      calls.push({ method: 'state', args: [] });
      return state();
    },
    restart: async () => {
      calls.push({ method: 'restart', args: [] });
      completed.clear();
      skipped.clear();
      return state();
    },
    settings: async () => settings,
    provider: async () => ({
      id: 'openrouter',
      name: 'OpenRouter',
      privacy: 'zdr-locked',
      connected: providerKey.set && !providerKey.problem,
      key: providerKey,
      defaultModel: settings.defaultModel,
      keyPageUrl: 'https://openrouter.ai/settings/keys',
    }),
    models: async () => ({
      models: options.modelsError ? [CHEAP_MODEL] : MODELS,
      fetchedAt: options.modelsError ? null : '2026-11-12T10:00:00Z',
      ...(options.modelsError ? { error: options.modelsError } : {}),
    }),
    webSearch: async () => ({
      name: 'TinyFish',
      enabled: settings.webSearch,
      ready: settings.webSearch && searchKey.set,
      key: searchKey,
      keyPageUrl: 'https://tinyfish.ai',
    }),
    testKey: async (service, key) => {
      calls.push({ method: 'testKey', args: [service, key] });
      const list = options.tests?.[service] ?? [
        {
          ok: true,
          testedAt: '2026-11-12T10:05:00Z',
          ...(service === 'openrouter'
            ? { credit: { remainingUsd: 8.4, limitUsd: null, usedUsd: 1.6 } }
            : {}),
        },
      ];
      return list[Math.min(tests[service]++, list.length - 1)] as KeyTestResult;
    },
    saveKey: async (service, key) => {
      calls.push({ method: 'saveKey', args: [service, key] });
      const last4 = key.slice(-4);
      if (service === 'openrouter') {
        providerKey = savedKey(last4);
        needs.delete('provider');
      } else searchKey = savedKey(last4);
      return { last4 };
    },
    removeKey: async (service) => {
      calls.push({ method: 'removeKey', args: [service] });
      if (service === 'openrouter') {
        providerKey = noKey;
        needs.add('provider');
      } else searchKey = noKey;
    },
    saveSettings: async (patch) => {
      calls.push({ method: 'saveSettings', args: [patch] });
      settings = {
        ...settings,
        ...(patch.agentName !== undefined ? { agentName: patch.agentName } : {}),
        ...(patch.yourName !== undefined ? { yourName: patch.yourName || null } : {}),
        ...(patch.defaultModel !== undefined ? { defaultModel: patch.defaultModel } : {}),
        ...(patch.webSearch !== undefined ? { webSearch: patch.webSearch } : {}),
        budget: {
          ...settings.budget,
          ...(patch.budget?.conversationCapUsd !== undefined
            ? { conversationCapUsd: patch.budget.conversationCapUsd }
            : {}),
          ...(patch.budget?.dailyCapUsd !== undefined
            ? { dailyCapUsd: patch.budget.dailyCapUsd }
            : {}),
        },
      };
      return settings;
    },
    completeStep: async (step, skip) => {
      calls.push({ method: 'completeStep', args: [step, skip ?? false] });
      if (options.failCompleteStep) throw new Error('offline');
      completed.add(step);
      if (skip) skipped.add(step);
      return state();
    },
    prepareSandbox: async (onEvent) => {
      calls.push({ method: 'prepareSandbox', args: [] });
      const runs = options.sandboxRuns ?? [[40, 'ready']];
      const run = runs[Math.min(sandboxRun++, runs.length - 1)] ?? [];
      for (const step of run) {
        let event: SandboxPrepareEvent;
        if (typeof step === 'number')
          event = {
            type: 'progress',
            stage: step < 50 ? 'verifying' : 'preparing',
            message: step < 50 ? 'Checking its Linux system…' : 'Getting it ready…',
            percent: step,
          };
        else if (step === 'ready') {
          sandboxState = 'ready';
          needs = new Set([...needs].filter((n) => n !== 'sandbox'));
          event = { type: 'done', setup: state() };
        } else {
          failures++;
          sandboxState = 'failed';
          event = {
            type: 'failed',
            code: step.fail as 'image_damaged',
            message: step.message,
            details: step.details ?? `Step: sandbox\nError: ${step.fail}`,
            setup: state(),
          };
        }
        onEvent(event);
      }
    },
  };
  return {
    client,
    calls,
    completed,
    skipped,
    get settings() {
      return settings;
    },
    called: (method: string) => calls.filter((c) => c.method === method),
  };
}
