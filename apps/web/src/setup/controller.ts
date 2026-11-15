/**
 * The first-run setup flow as a plain store, so every step, skip,
 * failure and resume can be tested without a browser. The screens (Setup.tsx) only render it.
 *
 * Keys never enter this state: a key goes from the password field straight into testKey/saveKey,
 * and only `last4` comes back.
 */
import type {
  AppSettings,
  KeyCard,
  KeyService,
  KeyStatus,
  ModelInfo,
  SandboxPrepareEvent,
  SettingField,
  SetupChoices,
  SetupState,
  SetupStepNumber,
  UpdateSettingsRequest,
} from './contract.ts';
import { stepName, stepNumber } from './contract.ts';
import type { SetupClient } from './client.ts';
import {
  agentNameError,
  checkMac,
  DEFAULT_CHOICES,
  dollars,
  failureReport,
  keyResultMessage,
  limitError,
  parseDollars,
  resumeStep,
  scrub,
  userNameError,
  type KeyMessage,
  type MacCheck,
} from './flow.ts';

export type KeyState = {
  card: KeyCard;
  test: 'idle' | 'testing' | 'passed' | 'failed';
  message?: KeyMessage | undefined;
  saving: boolean;
  /** Showing the field to paste a new key over a saved one. */
  replacing: boolean;
};

export type SandboxState = {
  status: 'idle' | 'running' | 'ready' | 'failed';
  percent: number;
  message?: string | undefined;
  /** Failed attempts so far (the server counts them). */
  failures: number;
  /** About how much disk preparing uses (FS8). */
  diskGb?: number | undefined;
  /** The development stand-in is in use: nothing to prepare. */
  fake?: boolean | undefined;
  error?: { code: string; message: string; details?: string | undefined } | undefined;
};

export type SetupMode = 'first' | 'again';

export type SetupView = {
  phase: 'loading' | 'check' | 'steps' | 'finished' | 'error';
  mode: SetupMode;
  step: SetupStepNumber;
  completed: SetupStepNumber[];
  status?: SetupState | undefined;
  check?: MacCheck | undefined;
  version?: string | undefined;
  choices: SetupChoices;
  /** Fields set by an environment variable this launch: shown read-only. */
  fixed: SettingField[];
  models: ModelInfo[];
  /** Why the model list couldn't be loaded, if it couldn't. */
  modelsError?: string | undefined;
  provider: KeyState;
  search: KeyState;
  sandbox: SandboxState;
  limits: {
    conversation: string;
    daily: string;
    errors: { conversation?: string | undefined; daily?: string | undefined };
  };
  names: {
    agent: string;
    user: string;
    errors: { agent?: string | undefined; user?: string | undefined };
  };
  /** Came here from a Change link on the summary: Continue goes back there. */
  returnToSummary: boolean;
  busy: boolean;
  /** A save that failed, in plain words. */
  error?: string | undefined;
};

const SAVE_FAILED = "Couldn't save that. Check Annex is still running, then try again.";
const LOAD_FAILED = "Couldn't start setup. Check Annex is still running, then reload this page.";

export function keyCardOf(status: KeyStatus | undefined): KeyCard {
  if (!status?.set) return { saved: false };
  return {
    saved: true,
    ...(status.last4 ? { last4: status.last4 } : {}),
    ...(status.testedAt ? { testedAt: status.testedAt } : {}),
    ...(status.setByEnvironment ? { fixed: true } : {}),
    ...(status.problem ? { problem: status.problem.code } : {}),
  };
}

function idleKey(service: KeyService, card: KeyCard = { saved: false }): KeyState {
  // A key with a known problem shows it at once, and needs a passing Test.
  return {
    card,
    test: card.problem ? 'failed' : 'idle',
    message: card.problem
      ? keyResultMessage(service, { ok: false, code: card.problem })
      : undefined,
    saving: false,
    replacing: false,
  };
}

function choicesOf(settings: AppSettings | undefined): SetupChoices {
  if (!settings) return DEFAULT_CHOICES;
  return {
    agentName: settings.agentName,
    userName: settings.yourName ?? '',
    budget: {
      conversationCapUsd: settings.budget.conversationCapUsd,
      dailyCapUsd: settings.budget.dailyCapUsd,
    },
    defaultModel: settings.defaultModel,
    webSearch: settings.webSearch,
  };
}

function draftsFor(choices: SetupChoices): Pick<SetupView, 'limits' | 'names'> {
  return {
    limits: {
      conversation: dollars(choices.budget.conversationCapUsd),
      daily: dollars(choices.budget.dailyCapUsd),
      errors: {},
    },
    names: { agent: choices.agentName, user: choices.userName, errors: {} },
  };
}

function sandboxOf(status: SetupState): SandboxState {
  const s = status.sandbox;
  const base = { failures: s.failures, diskGb: s.diskGb };
  if (s.state === 'ready' || s.state === 'fake')
    return { ...base, status: 'ready', percent: 100, fake: s.state === 'fake' };
  if (s.state === 'failed')
    return {
      ...base,
      status: 'failed',
      percent: 0,
      error: { code: 'failed', message: s.message ?? 'The last try failed.' },
    };
  return { ...base, status: 'idle', percent: 0 };
}

export function initialView(mode: SetupMode = 'first'): SetupView {
  return {
    phase: 'loading',
    mode,
    step: 1,
    completed: [],
    choices: DEFAULT_CHOICES,
    fixed: [],
    models: [],
    provider: idleKey('openrouter'),
    search: idleKey('tinyfish'),
    sandbox: { status: 'idle', percent: 0, failures: 0 },
    ...draftsFor(DEFAULT_CHOICES),
    returnToSummary: false,
    busy: false,
  };
}

type Listener = () => void;

export class SetupController {
  private state: SetupView;
  private readonly listeners = new Set<Listener>();
  private readonly client: SetupClient;
  private readonly onFinish: (starter?: string) => void;
  private sandboxAbort: AbortController | undefined;

  constructor(
    client: SetupClient,
    onFinish: (starter?: string) => void = () => undefined,
    mode: SetupMode = 'first',
  ) {
    this.client = client;
    this.onFinish = onFinish;
    this.state = initialView(mode);
  }

  get = (): SetupView => this.state;
  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  private set(patch: Partial<SetupView>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }
  private keyOf(service: KeyService): KeyState {
    return service === 'openrouter' ? this.state.provider : this.state.search;
  }
  private setKey(service: KeyService, patch: Partial<KeyState>): void {
    const field = service === 'openrouter' ? 'provider' : 'search';
    this.set({ [field]: { ...this.state[field], ...patch } });
  }
  private setStatus(status: SetupState): void {
    this.set({ status, completed: status.completedSteps.map(stepNumber) });
  }

  // ---------- loading and resuming ----------

  /** Opens setup: at the first unfinished step (FS5), or at `startAt`. */
  async load(startAt?: SetupStepNumber): Promise<void> {
    let status: SetupState;
    try {
      status = await this.client.state();
    } catch {
      this.set({ phase: 'error', error: LOAD_FAILED });
      return;
    }
    const [settings, provider, search, models] = await Promise.all([
      this.client.settings().catch(() => undefined),
      this.client.provider().catch(() => undefined),
      this.client.webSearch().catch(() => undefined),
      this.client.models().catch(() => undefined),
    ]);
    const choices = choicesOf(settings);
    const check = checkMac(status.platform);
    const completed = status.completedSteps.map(stepNumber);
    const step = startAt ?? (status.nextStep ? stepNumber(status.nextStep) : resumeStep(completed));
    this.set({
      phase: check.ok ? 'steps' : 'check',
      status,
      check,
      version: settings?.version,
      step,
      completed,
      choices,
      fixed: settings?.setByEnvironment ?? [],
      models: models?.models ?? [],
      modelsError: models?.error,
      provider: idleKey('openrouter', keyCardOf(provider?.key)),
      search: idleKey('tinyfish', keyCardOf(search?.key)),
      sandbox: sandboxOf(status),
      ...draftsFor(choices),
      // Opened at one step from the app (a banner, or Prepare again): Continue leads to the summary.
      returnToSummary: startAt !== undefined && startAt !== 8,
      error: undefined,
    });
    // Preparing already (another tab, or a reload mid-way): follow the same run.
    if (status.sandbox.state === 'preparing') void this.prepare();
  }

  /** Step 0's Check again (only offered for disk space). */
  async recheck(): Promise<void> {
    try {
      const status = await this.client.state();
      const check = checkMac(status.platform);
      this.setStatus(status);
      this.set({ check, phase: check.ok ? 'steps' : 'check' });
    } catch {
      this.set({ error: LOAD_FAILED });
    }
  }

  // ---------- moving between steps ----------

  /** Records this step as done, then moves on. False if the save failed. */
  private async advance(skipped = false): Promise<boolean> {
    const step = this.state.step;
    this.set({ busy: true, error: undefined });
    try {
      this.setStatus(await this.client.completeStep(stepName(step), skipped));
    } catch {
      this.set({ busy: false, error: SAVE_FAILED });
      return false;
    }
    const next: SetupStepNumber = this.state.returnToSummary
      ? 8
      : (Math.min(step + 1, 8) as SetupStepNumber);
    this.set({
      busy: false,
      step: next,
      returnToSummary: next === 8 ? false : this.state.returnToSummary,
    });
    return true;
  }

  private async save(patch: UpdateSettingsRequest): Promise<boolean> {
    this.set({ busy: true, error: undefined });
    try {
      const settings = await this.client.saveSettings(patch);
      this.set({ busy: false, choices: choicesOf(settings), fixed: settings.setByEnvironment });
      return true;
    } catch {
      this.set({ busy: false, error: SAVE_FAILED });
      return false;
    }
  }

  next = (): Promise<boolean> => this.advance();

  back = (): void => {
    if (this.state.step <= 1) return;
    this.set({
      step: (this.state.step - 1) as SetupStepNumber,
      returnToSummary: false,
      error: undefined,
    });
  };

  /** A Change link on the summary. */
  change = (step: SetupStepNumber): void => {
    this.set({ step, returnToSummary: true, error: undefined });
  };

  // ---------- step 3: Alex's computer ----------

  async prepare(): Promise<void> {
    if (this.state.sandbox.status === 'running') return;
    this.sandboxAbort?.abort();
    const abort = new AbortController();
    this.sandboxAbort = abort;
    this.set({
      sandbox: {
        ...this.state.sandbox,
        status: 'running',
        percent: 0,
        message: 'Checking its Linux system…',
        error: undefined,
      },
    });
    const run = { ended: false };
    const fail = (code: string, message: string, details?: string, failures?: number) => {
      run.ended = true;
      this.set({
        sandbox: {
          ...this.state.sandbox,
          status: 'failed',
          message: undefined,
          failures: failures ?? this.state.sandbox.failures + 1,
          error: { code, message, details },
        },
      });
    };
    const onEvent = (event: SandboxPrepareEvent) => {
      if (run.ended) return;
      if (event.type === 'progress')
        this.set({
          sandbox: {
            ...this.state.sandbox,
            percent:
              event.percent === undefined
                ? this.state.sandbox.percent
                : Math.max(this.state.sandbox.percent, Math.min(100, event.percent)),
            message: event.message,
          },
        });
      else if (event.type === 'done') {
        run.ended = true;
        this.setStatus(event.setup);
        this.set({
          sandbox: {
            ...this.state.sandbox,
            status: 'ready',
            percent: 100,
            message: undefined,
            error: undefined,
            failures: event.setup.sandbox.failures,
          },
        });
      } else {
        this.setStatus(event.setup);
        fail(event.code, event.message, event.details, event.setup.sandbox.failures);
      }
    };
    try {
      await this.client.prepareSandbox(onEvent, abort.signal);
      if (!run.ended) fail('interrupted', 'The preparation stopped before it finished.');
    } catch {
      if (!run.ended && !abort.signal.aborted)
        fail('unreachable', "Couldn't talk to Annex while preparing.");
    }
  }

  /** After two failures (step 3; FS-Q4). */
  continueWithoutSandbox = async (): Promise<void> => {
    if (this.state.sandbox.failures < 2) return;
    await this.advance(true);
  };

  /** Copy details for step 3: the server's report, or one made here. */
  sandboxReport(): string {
    const error = this.state.sandbox.error;
    if (error?.details) return scrub(error.details);
    return failureReport({
      step: "3 Prepare Alex's computer",
      code: error?.code ?? 'unknown',
      message: error?.message,
      version: this.state.version,
      macos: this.state.status?.platform.macos,
    });
  }

  // ---------- steps 4 and 5: keys ----------

  /** The person changed the key field: an earlier test result no longer applies. */
  keyEdited = (service: KeyService): void => {
    if (this.keyOf(service).test !== 'idle')
      this.setKey(service, { test: 'idle', message: undefined });
  };

  /** Tests the pasted key (without saving it), or the saved one when no field is shown. */
  async testKey(service: KeyService, typed: string): Promise<void> {
    const key = typed.trim();
    const current = this.keyOf(service);
    const useSaved = current.card.saved && !current.replacing;
    if (!key && !useSaved) {
      this.setKey(service, {
        test: 'failed',
        message: { tone: 'err', text: 'Paste your key first, then press Test.' },
      });
      return;
    }
    this.setKey(service, { test: 'testing', message: undefined });
    let result;
    try {
      result = await this.client.testKey(service, useSaved ? undefined : key);
    } catch {
      result = { ok: false as const, code: 'unreachable' };
    }
    this.setKey(service, {
      test: result.ok ? 'passed' : 'failed',
      message: keyResultMessage(service, result),
      ...(result.ok && useSaved
        ? { card: { ...current.card, testedAt: result.testedAt, problem: undefined } }
        : {}),
    });
    if (result.ok && service === 'openrouter' && this.state.models.length <= 1) {
      const list = await this.client.models().catch(() => undefined);
      if (list) this.set({ models: list.models, modelsError: list.error });
    }
  }

  /** A passing Test, or a saved key with no known problem, is enough to go on. */
  canContinueWithKey(service: KeyService): boolean {
    const current = this.keyOf(service);
    if (current.test === 'passed') return true;
    if (current.test === 'failed' || current.test === 'testing') return false;
    return current.card.saved && !current.replacing && !current.card.problem;
  }

  /**
   * Saves a newly tested key (if one was typed) and moves on. Returns true once the key is in the
   * Keychain, so the screen can clear its field.
   */
  private async saveKeyThenContinue(service: KeyService, typed: string): Promise<boolean> {
    if (!this.canContinueWithKey(service)) return false;
    const current = this.keyOf(service);
    const key = typed.trim();
    if (key && (!current.card.saved || current.replacing)) {
      this.setKey(service, { saving: true });
      try {
        const saved = await this.client.saveKey(service, key);
        this.setKey(service, {
          saving: false,
          replacing: false,
          card: { saved: true, last4: saved.last4, testedAt: saved.testedAt },
        });
      } catch {
        this.setKey(service, { saving: false });
        this.set({ error: SAVE_FAILED });
        return false;
      }
    }
    return true;
  }

  chooseModel = (id: string): void => {
    this.set({ choices: { ...this.state.choices, defaultModel: id } });
  };

  async continueProvider(typed: string): Promise<boolean> {
    if (!(await this.saveKeyThenContinue('openrouter', typed))) return false;
    if (
      this.fixedField('defaultModel') ||
      (await this.save({ defaultModel: this.state.choices.defaultModel }))
    )
      await this.advance();
    return true;
  }

  /** "I'll do this later" (FS-Q5): setup goes on, and the app opens with a banner. */
  later = async (): Promise<void> => {
    await this.advance(true);
  };

  async continueSearch(typed: string): Promise<boolean> {
    if (!(await this.saveKeyThenContinue('tinyfish', typed))) return false;
    if (this.fixedField('webSearch') || (await this.save({ webSearch: true })))
      await this.advance();
    return true;
  }

  /** Skip: web search stays as it was (off on a first run). */
  skipSearch = async (): Promise<void> => {
    await this.advance(true);
  };

  replaceKey = (service: KeyService): void => {
    this.setKey(service, { replacing: true, test: 'idle', message: undefined });
  };

  cancelReplace = (service: KeyService): void => {
    this.setKey(service, { replacing: false, test: 'idle', message: undefined });
  };

  async removeKey(service: KeyService): Promise<void> {
    try {
      await this.client.removeKey(service);
    } catch {
      this.set({ error: SAVE_FAILED });
      return;
    }
    this.setKey(service, { card: { saved: false }, test: 'idle', message: undefined });
    const status = await this.client.state().catch(() => undefined);
    if (status) this.setStatus(status);
  }

  fixedField(field: SettingField): boolean {
    return this.state.fixed.includes(field);
  }

  // ---------- step 6: spending limits ----------

  setLimit = (field: 'conversation' | 'daily', text: string): void => {
    this.set({
      limits: {
        ...this.state.limits,
        [field]: text,
        errors: { ...this.state.limits.errors, [field]: undefined },
      },
    });
  };

  async continueLimits(): Promise<void> {
    const conversationFixed = this.fixedField('conversationCapUsd');
    const dailyFixed = this.fixedField('dailyCapUsd');
    const errors = {
      conversation: conversationFixed ? undefined : limitError(this.state.limits.conversation),
      daily: dailyFixed ? undefined : limitError(this.state.limits.daily),
    };
    if (errors.conversation || errors.daily) {
      this.set({ limits: { ...this.state.limits, errors } });
      return;
    }
    const budget = {
      ...(conversationFixed
        ? {}
        : { conversationCapUsd: parseDollars(this.state.limits.conversation) ?? 0 }),
      ...(dailyFixed ? {} : { dailyCapUsd: parseDollars(this.state.limits.daily) ?? 0 }),
    };
    if (Object.keys(budget).length > 0 && !(await this.save({ budget }))) return;
    this.set(draftsFor(this.state.choices));
    await this.advance();
  }

  /** Skip keeps the limits as they were ($2 and $5 on a first run). */
  skipLimits = async (): Promise<void> => {
    this.set({ limits: draftsFor(this.state.choices).limits });
    await this.advance(true);
  };

  // ---------- step 7: names ----------

  setName = (field: 'agent' | 'user', text: string): void => {
    this.set({
      names: {
        ...this.state.names,
        [field]: text,
        errors: { ...this.state.names.errors, [field]: undefined },
      },
    });
  };

  async continueNames(): Promise<void> {
    const agentFixed = this.fixedField('agentName');
    const userFixed = this.fixedField('yourName');
    const errors = {
      agent: agentFixed ? undefined : agentNameError(this.state.names.agent),
      user: userFixed ? undefined : userNameError(this.state.names.user),
    };
    if (errors.agent || errors.user) {
      this.set({ names: { ...this.state.names, errors } });
      return;
    }
    const user = this.state.names.user.trim();
    const patch: UpdateSettingsRequest = {
      ...(agentFixed ? {} : { agentName: this.state.names.agent.trim() }),
      ...(userFixed ? {} : { yourName: user || null }),
    };
    if (Object.keys(patch).length > 0 && !(await this.save(patch))) return;
    await this.advance();
  }

  /** Skip keeps the names as they were (Alex, and no name for you, on a first run). */
  skipNames = async (): Promise<void> => {
    this.set({ names: draftsFor(this.state.choices).names });
    await this.advance(true);
  };

  // ---------- step 8 ----------

  async finish(starter?: string): Promise<void> {
    if (await this.advance()) {
      this.set({ phase: 'finished' });
      this.onFinish(starter);
    }
  }

  dispose(): void {
    this.sandboxAbort?.abort();
    this.listeners.clear();
  }
}
