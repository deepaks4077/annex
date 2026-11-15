/**
 * First-run setup state: progress saved after each step in app.sqlite
 * (never a key), the Mac check (step 0), and preparing Alex's computer (step 3).
 */
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  SETUP_STEPS,
  type PlatformInfo,
  type SandboxPrepareEvent,
  type SandboxReadiness,
  type SetupNeed,
  type SetupState,
  type SetupStep,
} from '@alexagent/protocol';
import type { SandboxImplementation } from '../sandbox-choice.ts';
import { checkPlatform, type PlatformProbes } from '../tools/sandbox/platform.ts';
import type { SandboxManager } from '../tools/sandbox/contract.ts';
import { findLocalRuntime, type LocalRuntime } from '../tools/sandbox/local-runtime.ts';
import { basePackPath, createSmolvmRuntime, SMOLVM_PIN } from '../tools/sandbox/smolvm.ts';
import type { SettingsStore } from '../settings/store.ts';

/** step 3: about 1 GB for the prepared system. */
export const PREPARE_DISK_GB = 1;

type Emit = (event: SandboxPrepareEvent) => void;

/** Preparing, replaceable in tests. Reports progress through `emit`; throws a PrepareFailure. */
export type Preparer = (emit: Emit) => Promise<void>;

export class PrepareFailure extends Error {
  readonly code: Extract<SandboxPrepareEvent, { type: 'failed' }>['code'];
  constructor(code: PrepareFailure['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/** "Copy details": no keys, and paths under the home folder shown as `~`. */
export const homeless = (text: string, home = homedir()): string =>
  home ? text.split(home).join('~') : text;

export class SetupService {
  private readonly settings: SettingsStore;
  private readonly sandboxes: SandboxManager;
  private readonly sandboxKind: SandboxImplementation;
  private readonly runtimeDir: string;
  private readonly dataDir: string;
  private readonly needsProvider: () => boolean;
  private readonly probes: PlatformProbes | undefined;
  private readonly preparer: Preparer;
  private readonly env: Record<string, string | undefined>;
  private preparing:
    { listeners: Set<Emit>; done: Promise<void>; last?: SandboxPrepareEvent } | undefined;
  private lastFailure: string | undefined;

  constructor(deps: {
    settings: SettingsStore;
    sandboxes: SandboxManager;
    sandboxKind: SandboxImplementation;
    runtimeDir: string;
    dataDir: string;
    /** No working AI service key. */
    needsProvider: () => boolean;
    probes?: PlatformProbes;
    preparer?: Preparer;
    env?: Record<string, string | undefined>;
  }) {
    this.settings = deps.settings;
    this.sandboxes = deps.sandboxes;
    this.sandboxKind = deps.sandboxKind;
    this.runtimeDir = deps.runtimeDir;
    this.dataDir = deps.dataDir;
    this.needsProvider = deps.needsProvider;
    this.probes = deps.probes;
    this.env = deps.env ?? process.env;
    this.preparer = deps.preparer ?? ((emit) => this.prepareReal(emit));
  }

  // ---------- progress ----------

  private completed(): SetupStep[] {
    return this.settings.get<SetupStep[]>('setup.completed') ?? [];
  }

  private skipped(): SetupStep[] {
    return this.settings.get<SetupStep[]>('setup.skipped') ?? [];
  }

  completeStep(step: SetupStep, skipped = false): Promise<SetupState> {
    const done = new Set(this.completed()).add(step);
    const skips = new Set(this.skipped());
    if (skipped) skips.add(step);
    else skips.delete(step);
    this.settings.set(
      'setup.completed',
      SETUP_STEPS.filter((s) => done.has(s)),
    );
    this.settings.set(
      'setup.skipped',
      SETUP_STEPS.filter((s) => skips.has(s)),
    );
    return this.state();
  }

  /** "Run setup again": progress only; choices, keys and conversations stay. */
  restart(): Promise<SetupState> {
    this.settings.set('setup.completed', undefined);
    this.settings.set('setup.skipped', undefined);
    return this.state();
  }

  async state(): Promise<SetupState> {
    const completedSteps = this.completed();
    const [platform, sandbox] = await Promise.all([this.platform(), this.sandbox()]);
    const needs: SetupNeed[] = [];
    if (this.needsProvider()) needs.push('provider');
    if (sandbox.state !== 'ready' && sandbox.state !== 'fake') needs.push('sandbox');
    return {
      completedSteps,
      skippedSteps: this.skipped(),
      nextStep: SETUP_STEPS.find((s) => !completedSteps.includes(s)) ?? null,
      needs,
      platform,
      sandbox,
    };
  }

  platform(): Promise<PlatformInfo> {
    return checkPlatform([this.dataDir, this.runtimeDir], this.probes);
  }

  // ---------- Alex's computer ----------

  private async runtime(): Promise<LocalRuntime> {
    return findLocalRuntime(this.env);
  }

  async sandbox(): Promise<SandboxReadiness> {
    const failures = this.settings.get<number>('setup.sandboxFailures') ?? 0;
    const totals = await this.totals();
    const base = { failures, diskGb: PREPARE_DISK_GB, totals };
    if (this.sandboxKind === 'fake') return { state: 'fake', ...base };
    if (this.preparing) return { state: 'preparing', ...base };
    const rt = await this.runtime();
    if (rt.ok) {
      const ready = await stat(basePackPath(this.runtimeDir, rt.image)).then(
        () => true,
        () => false,
      );
      if (ready) return { state: 'ready', ...base };
    }
    if (this.lastFailure) return { state: 'failed', message: this.lastFailure, ...base };
    return { state: 'not-prepared', ...base };
  }

  private async totals(): Promise<SandboxReadiness['totals']> {
    const all = this.sandboxes
      .list()
      .filter((s) => !['deleted', 'deleting', 'none'].includes(s.state as string));
    const rt = this.sandboxKind === 'fake' ? undefined : await this.runtime();
    const pack = rt?.ok
      ? await stat(basePackPath(this.runtimeDir, rt.image)).then(
          (s) => s.size,
          () => 0,
        )
      : 0;
    const bytes = all.reduce((n, s) => n + (s.diskBytes || 0), 0) + pack;
    return {
      count: all.length,
      running: all.filter((s) => s.state === 'running').length,
      paused: all.filter((s) => s.state === 'paused').length,
      diskUsedGb: Math.round((bytes / 1e9) * 100) / 100,
    };
  }

  /**
   * Runs (or joins) a preparation. `emit` gets each event; resolves when it ends with `done` or
   * `failed`. Never throws.
   */
  async prepare(emit: Emit): Promise<void> {
    if (!this.preparing) {
      const listeners = new Set<Emit>();
      const run: { listeners: Set<Emit>; done: Promise<void>; last?: SandboxPrepareEvent } = {
        listeners,
        done: Promise.resolve(),
      };
      const send: Emit = (e) => {
        run.last = e;
        for (const l of listeners) l(e);
      };
      this.preparing = run;
      run.done = (async () => {
        let failure: PrepareFailure | undefined;
        try {
          await this.preparer(send);
        } catch (error) {
          failure =
            error instanceof PrepareFailure
              ? error
              : new PrepareFailure(
                  'failed',
                  error instanceof Error ? error.message : String(error),
                );
        }
        this.preparing = undefined;
        if (failure) {
          const failures = (this.settings.get<number>('setup.sandboxFailures') ?? 0) + 1;
          this.settings.set('setup.sandboxFailures', failures);
          this.lastFailure = homeless(failure.message);
          send({
            type: 'failed',
            code: failure.code,
            message: this.lastFailure,
            details: await this.details(failure),
            setup: await this.state(),
          });
        } else {
          this.lastFailure = undefined;
          this.settings.set('setup.sandboxFailures', 0);
          send({ type: 'done', setup: await this.state() });
        }
      })();
    }
    const run = this.preparing;
    run.listeners.add(emit);
    if (run.last) emit(run.last);
    await run.done;
    run.listeners.delete(emit);
  }

  private async details(failure: PrepareFailure): Promise<string> {
    const platform = await this.platform().catch(() => undefined);
    return homeless(
      [
        'Annex setup: Prepare Alex’s computer',
        `error: ${failure.code}`,
        `message: ${failure.message}`,
        `smolvm: ${SMOLVM_PIN.version}`,
        `macOS: ${platform?.macos ?? 'unknown'}`,
        `Apple silicon: ${String(platform?.appleSilicon ?? 'unknown')}`,
      ].join('\n'),
    );
  }

  /** The existing checks (smolvm and image verified), then `pack create`. */
  private async prepareReal(emit: Emit): Promise<void> {
    emit({ type: 'progress', stage: 'checking', message: 'Checking this Mac…', percent: 5 });
    const platform = await this.platform();
    if (platform.virtualization === false)
      throw new PrepareFailure(
        'virtualization',
        "This Mac doesn't allow virtual machines here, so Alex's computer can't run.",
      );
    if (!platform.enoughDisk)
      throw new PrepareFailure(
        'disk',
        `There isn't enough free disk space: Annex needs about ${String(PREPARE_DISK_GB)} GB now, and 5 GB free in all.`,
      );
    emit({
      type: 'progress',
      stage: 'verifying',
      message: "Checking the Linux system's fingerprint…",
      percent: 20,
    });
    const rt = await this.runtime();
    if (!rt.ok)
      throw new PrepareFailure(
        /doesn't match|damaged|sha256/i.test(rt.reason) ? 'image_damaged' : 'runtime_missing',
        rt.reason,
      );
    emit({
      type: 'progress',
      stage: 'preparing',
      message: "Preparing Alex's computer (about 10 seconds)…",
      percent: 40,
    });
    const runtime = await createSmolvmRuntime({
      cliPath: rt.cliPath,
      runtimeDir: this.runtimeDir,
      image: rt.image,
    });
    await runtime.prepare();
    emit({ type: 'progress', stage: 'preparing', message: 'Ready.', percent: 100 });
  }
}
