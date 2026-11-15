/** Wires the server together. Used by main.ts and by tests. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PermissionGate } from './approvals/gate.ts';
import { ApprovalService, migrateApprovals } from './approvals/service.ts';
import { ActivitySignals } from './conversations/activity.ts';
import type { Config } from './config.ts';
import { ConversationService, migrate } from './conversations/service.ts';
import { migrateWorkspace, WorkspaceService } from './conversations/workspace.ts';
import { CheckpointService, migrateCheckpoints } from './tools/checkpoints/service.ts';
import type { AppSettings } from '@alexagent/protocol';
import { Budget, migrateBudget } from './conversations/budget.ts';
import {
  addOpenRouter,
  renderInstructions,
  type InstructionsInput,
  createScriptedModels,
  HarnessPool,
} from './harness/index.ts';
import { LaunchAuth } from './http/auth.ts';
import {
  bunKeychain,
  KeyStore,
  memoryKeychain,
  type AppSecrets,
  type KeychainBackend,
} from './runtime/secrets.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { migrateSettings, SettingsStore } from './settings/store.ts';
import { SetupService, type Preparer } from './setup/service.ts';
import { removeLiveData } from './setup/remove-all.ts';
import type { PlatformProbes } from './tools/sandbox/platform.ts';
import type { HostToolDefinition } from './tools/types.ts';
import { createWebSearchTool } from './tools/web-search.ts';
import { createHttpApp } from './http/app.ts';
import { openDatabase } from './runtime/sqlite.ts';
import { SandboxFeed } from './conversations/sandbox-feed.ts';
import { LOCKED_FORBIDDEN_MOUNTS, pickSandbox } from './sandbox-choice.ts';
import { migrateToolProcesses, ToolRunner } from './tools/runner.ts';
import {
  DEFAULT_SANDBOX_CONFIG,
  type CreateSandboxManager,
  type SandboxManagerConfig,
} from './tools/sandbox/contract.ts';
import type { RealSandboxManager } from './tools/sandbox/manager.ts';
import { DEFAULT_NEEDS } from './tools/types.ts';
import { redactedJson } from './runtime/log.ts';

/** Short notes for the account menu when a real request is refused. */
const KEY_REFUSED_NOTE =
  'OpenRouter refused the key. Check you copied all of it, or create a new one.';
const NO_CREDIT_NOTE =
  'Your OpenRouter account has no credit left. Add credit on OpenRouter, then press Test again.';
export const WEB_SEARCH_OFF =
  "Web search is off: there's no TinyFish key, or it's switched off in Settings. Tell the person you can't search the web, and don't guess results.";

export type Log = (msg: string, extra?: Record<string, unknown>) => void;

export const jsonLog: Log = (msg, extra) =>
  console.log(redactedJson({ time: new Date().toISOString(), msg, ...extra }));

/** For tests: replace parts that the config can't express. `gate` replaces the ApprovalService's check. */
export type AlexAgentOverrides = {
  createSandboxManager?: CreateSandboxManager;
  sandboxConfig?: Partial<SandboxManagerConfig>;
  gate?: PermissionGate;
  /** Tests: conversation modes/presets, until the app exposes direct folders and network settings. */
  sandboxPolicyOf?(conversationId: string): Pick<InstructionsInput, 'folders' | 'network'>;
  /** Tests only: a pause before merging each file, to stop the app partway through a merge. */
  mergeDelayMs?: number;
  /**
   * Keys handed in (tests): kept in an in-memory Keychain, as if saved. Default: no keys, so the
   * scripted model. Environment variables are ignored unless `realKeychain` is set.
   */
  secrets?: AppSecrets;
  /** A Keychain stand-in (tests). */
  keychain?: KeychainBackend;
  /** main.ts: the login Keychain (`ALEXAGENT_SECRETS=keychain|app`) and, except `app`, the key environment variables. */
  realKeychain?: boolean;
  /**
   * After "Remove all Annex data" replied (main.ts: stop, wipe the folders, exit). Default: only
   * logs, so a test never wipes anything it didn't make.
   */
  onRemovedAll?: () => void;
  /** Tests: setup step 0's probes, and Prepare. */
  platformProbes?: PlatformProbes;
  preparer?: Preparer;
  /** Replaces `fetch` for the model and for web search (tests, D20). */
  fetch?: typeof globalThis.fetch;
  /** main.ts passes true for SQLite-backed auth. Tests can supply their own, or skip it. */
  auth?: LaunchAuth | true;
  /** Tests: the pause before web search's one retry. */
  searchRetryDelayMs?: number;
  now?: () => Date;
};

export async function createAlexAgent(
  config: Config,
  log: Log = jsonLog,
  overrides: AlexAgentOverrides = {},
) {
  log(`policy: ${config.policy}`);
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDatabase(join(config.dataDir, 'app.sqlite'));
  migrate(db);
  migrateToolProcesses(db);
  migrateApprovals(db);
  migrateWorkspace(db);
  migrateCheckpoints(db);
  migrateBudget(db);
  migrateSettings(db);
  const userSettings = new SettingsStore(db, config);
  const auth =
    overrides.auth === true ? new LaunchAuth({ db, secret: config.launchSecret }) : overrides.auth;
  let createSandboxManager = overrides.createSandboxManager;
  let sandboxKind: 'real' | 'fake' = config.sandbox === 'real' ? 'real' : 'fake';
  if (!createSandboxManager) {
    const pick = await pickSandbox(config.sandbox, process.env, log);
    if (pick.reason)
      log('sandbox: using the fake, because the real one is not ready', { reason: pick.reason });
    else log(`sandbox: ${pick.kind}`);
    createSandboxManager = pick.create;
    sandboxKind = pick.kind;
  }
  const sandboxes = await createSandboxManager({
    config: { ...DEFAULT_SANDBOX_CONFIG, ...overrides.sandboxConfig },
    dataDir: config.dataDir,
    runtimeDir: config.runtimeDir,
    forbiddenMounts: LOCKED_FORBIDDEN_MOUNTS,
  });
  // The real manager checks the Mac's free disk at startup: warn, never refuse.
  const hostWarnings =
    'hostWarnings' in sandboxes ? (sandboxes as RealSandboxManager).hostWarnings() : [];
  for (const w of hostWarnings) log('sandbox: warning', { ...w });
  // keys live in the Keychain and are read from memory at each request.
  const keyItems = {
    openrouter: { item: config.keychain.openRouter, legacy: config.keychain.legacy.openRouter },
    tinyfish: { item: config.keychain.tinyFish, legacy: config.keychain.legacy.tinyFish },
  };
  const real = overrides.realKeychain === true;
  const keys = new KeyStore({
    source: real ? config.secrets : 'keychain',
    items: keyItems,
    backend:
      overrides.keychain ??
      (real && (config.secrets === 'keychain' || config.secrets === 'app')
        ? bunKeychain
        : memoryKeychain(
            [
              ...(overrides.secrets?.openRouter
                ? [[keyItems.openrouter.item, overrides.secrets.openRouter.reveal()] as const]
                : []),
              ...(overrides.secrets?.tinyFish
                ? [[keyItems.tinyfish.item, overrides.secrets.tinyFish.reveal()] as const]
                : []),
            ].map(([i, v]) => [i, v]),
          )),
    facts: userSettings,
    env: real ? process.env : {},
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  await keys.load();
  const models = createScriptedModels(config.speed);
  // OpenRouter is always registered; scripted replies are only for development/tests.
  const openRouterModels = addOpenRouter(models, {
    apiKey: () => keys.secret('openrouter')?.reveal(),
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    onStatus: (status) => {
      if (status === 401 || status === 403)
        keys.noteProblem('openrouter', 'key_refused', KEY_REFUSED_NOTE);
      else if (status === 402) keys.noteProblem('openrouter', 'no_credit', NO_CREDIT_NOTE);
      else if (status >= 200 && status < 300) keys.noteWorking('openrouter');
    },
  });
  const registry = new ProviderRegistry({
    keys,
    settings: userSettings,
    openRouter: openRouterModels,
    allowScriptedModels: config.allowScriptedModels && config.secrets !== 'app',
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
    log,
  });
  // web_search only with a TinyFish key and the switch on. The tool is always
  // registered, so a key saved in Settings works with no restart; without one it refuses plainly,
  // and the instructions say web search is off.
  const webSearchReady = () =>
    userSettings.values().webSearch && keys.secret('tinyfish') !== undefined;
  const searchTool = createWebSearchTool({
    apiKey: () => keys.secret('tinyfish')?.reveal() ?? '',
    timeoutMs: config.webSearch.timeoutMs,
    maxPerAnswer: config.webSearch.maxPerAnswer,
    location: config.webSearch.location,
    language: config.webSearch.language,
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    ...(overrides.searchRetryDelayMs !== undefined
      ? { retryDelayMs: overrides.searchRetryDelayMs }
      : {}),
  });
  const hostTools: HostToolDefinition<never>[] = [
    {
      ...searchTool,
      run: (
        args: Parameters<typeof searchTool.run>[0],
        ctx: Parameters<typeof searchTool.run>[1],
      ) =>
        webSearchReady()
          ? searchTool.run(args, ctx)
          : Promise.resolve({
              ok: false,
              text: WEB_SEARCH_OFF,
              details: { query: args.query, off: true },
            }),
    } as unknown as HostToolDefinition<never>,
  ];
  // everything the instructions depend on, from the conversation's state.
  const toolNames = () => [
    'read',
    'write',
    'edit',
    'bash',
    ...(webSearchReady() ? ['web_search'] : []),
  ];
  const instructionsInputOf = (id: string): InstructionsInput => {
    const folder = workspace.folderOf(id);
    return {
      policy: config.policy,
      agentName: userSettings.values().agentName,
      date: overrides.now?.() ?? new Date(),
      // The MVP has one folder per conversation: a read-write copy.
      folders: folder
        ? [
            {
              name: folder.guestPath.split('/').filter(Boolean).at(-1) ?? folder.guestPath,
              guestPath: folder.guestPath,
              mode: 'rw',
              copy: true,
            },
          ]
        : [],
      // No conversation turns network presets on yet (DEFAULT_NEEDS: network off).
      network: { presets: [] },
      ...overrides.sandboxPolicyOf?.(id),
      webSearch: webSearchReady(),
      tools: toolNames(),
    };
  };
  const budget = new Budget({
    db,
    limits: () => {
      const v = userSettings.values();
      return {
        conversationCapUsd: v.conversationCapUsd,
        dailyCapUsd: v.dailyCapUsd,
        hardCeilingPct: config.budget.hardCeilingPct,
      };
    },
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  const settings = (): AppSettings => {
    const v = userSettings.values();
    return {
      agentName: v.agentName,
      yourName: v.yourName,
      defaultModel: registry.defaultModel(),
      models: registry.available(),
      webSearch: v.webSearch,
      webSearchReady: webSearchReady(),
      budget: {
        conversationCapUsd: v.conversationCapUsd,
        dailyCapUsd: v.dailyCapUsd,
        todayUsd: budget.today(),
      },
      setByEnvironment: userSettings.setByEnvironment,
      version: config.version,
    };
  };
  // The pool, the runner and the service need each other; the closures break the cycle.
  const runner = new ToolRunner({
    db,
    sandboxes,
    agentOf: (id) => service.agentOf(id),
    // Contract decision 3: the conversation's folder copy goes to the sandbox in `needs.mounts`.
    needsOf: (id) => ({ ...DEFAULT_NEEDS, mounts: workspace.mountsOf(id) }),
    // Pi's built-in read/write/edit/bash come from the tool bridge; none of ours yet.
    tools: [],
    defaultTimeoutMs: config.toolTimeoutMs,
    log,
  });
  // "Agent (D19)": one function maps the conversation's state to the agent's activity.
  const signals = new ActivitySignals({
    agentOf: (id) => service.agentOf(id),
    noteActivity: (agentId, activity) => sandboxes.noteActivity(agentId, activity),
  });
  const approvals = new ApprovalService({
    db,
    sendFollowUp: async (id, requestId, content) => {
      await service.send(id, { requestId, content });
    },
    awaitingUser: (id) => signals.send(id, 'awaiting-user'),
    lockedRefused: (id, toolCallId) => service.noteLockedRefusal(id, toolCallId),
    changed: (id) => service.touch(id),
    workspaceOf: (id) => {
      const { policy, folders, network } = instructionsInputOf(id);
      return {
        cwd: workspace.workdirOf(id),
        mounts: workspace.mountsOf(id),
        policy,
        folders,
        network,
      };
    },
    log,
  });
  const checkpoints = new CheckpointService({ db, dataDir: config.dataDir });
  const pool: HarnessPool = new HarnessPool({
    dataDir: config.dataDir,
    models,
    modelOf: (id) => service.modelOf(id),
    onRunState: (id, s) => {
      if (!s.running && s.queued === 0) for (const t of hostTools) t.endAnswer?.(id);
      service.onRunState(id, s);
      signals.update(id, {
        working: s.running || s.queued > 0,
        awaitingUser: approvals.hasPending(id),
        finished: service.isFinished(id),
      });
    },
    idleCloseMs: config.idleCloseMs,
    retryBaseDelayMs: config.retryBaseDelayMs,
    instructionsOf: (id) => renderInstructions(instructionsInputOf(id)),
    tools: {
      gate: overrides.gate ?? approvals,
      runner,
      workdirOf: (id) => workspace.workdirOf(id),
      agentOf: (id) => service.agentOf(id),
      hostTools,
    },
    log,
  });
  const service: ConversationService = new ConversationService({
    db,
    pool,
    dataDir: config.dataDir,
    sandboxes,
    steps: runner,
    folderOf: (id) => workspace.folderOf(id),
    needsApproval: (id) => approvals.hasPending(id),
    onForget: async (id) => {
      approvals.deleteFor(id);
      await workspace.deleteFor(id);
      signals.forget(id);
    },
    budget,
    models: registry,
    agentName: config.agentName,
    log,
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  const workspace: WorkspaceService = new WorkspaceService({
    db,
    dataDir: config.dataDir,
    stagingDir: config.stagingDir,
    runtimeDir: config.runtimeDir,
    forbidden: LOCKED_FORBIDDEN_MOUNTS,
    checkpoints,
    sandboxes,
    agentOf: (id) => service.agentOf(id),
    isWorking: (id) => service.isWorking(id),
    setFinished: (id, finished) => service.setFinished(id, finished),
    onChange: (id) => {
      service.touch(id);
      // HA12: a folder granted (or removed) changes what the agent is told.
      void pool
        .refreshInstructions(id)
        .catch((error: unknown) =>
          log('could not update the instructions', { conversationId: id, error: String(error) }),
        );
    },
    onFinished: (id) => signals.send(id, 'finished'),
    log,
    mergeDelayMs: overrides.mergeDelayMs ?? config.mergeDelayMs,
  });
  const sandboxFeed = new SandboxFeed({
    sandboxes,
    agentOf: (id) => service.agentOf(id),
    conversationOfAgent: (agentId) => service.conversationOfAgent(agentId),
    note: async (id, text) => {
      await (await pool.get(id)).note(text);
    },
  });
  const setup = new SetupService({
    settings: userSettings,
    sandboxes,
    sandboxKind,
    runtimeDir: config.runtimeDir,
    dataDir: config.dataDir,
    needsProvider: () => !registry.connected(),
    ...(overrides.platformProbes ? { probes: overrides.platformProbes } : {}),
    ...(overrides.preparer ? { preparer: overrides.preparer } : {}),
  });
  const app = createHttpApp({
    service,
    pool,
    approvals,
    workspace,
    checkpoints,
    sandbox: sandboxFeed,
    port: config.port,
    devOrigin: config.devOrigin,
    settings,
    release: {
      settings: settings,
      updateSettings: async (change) => {
        if (change.defaultModel !== undefined) await registry.prepare(change.defaultModel);
        userSettings.update(change);
        return settings();
      },
      registry,
      keys,
      setup,
      removeAll: () => removeLiveData({ service, sandboxes, keys }),
      afterRemoveAll: () => {
        log('all data removed: stopping');
        overrides.onRemovedAll?.();
      },
    },
    ...(auth ? { auth } : {}),
  });
  return {
    app,
    auth,
    service,
    pool,
    runner,
    sandboxes,
    approvals,
    workspace,
    checkpoints,
    sandboxFeed,
    hostWarnings,
    budget,
    settings,
    userSettings,
    keys,
    registry,
    setup,
    db,
    /** Startup order: before any conversation resumes. */
    async boot() {
      const swept = runner.sweepOrphansOnBoot();
      const report = await sandboxes.reconcileOnBoot();
      if (report.broken.length || report.removedOrphans.length)
        log('sandboxes reconciled', { ...report });
      // Pi reports each cut-off step `interrupted` when its conversation reopens; it never re-runs it.
      service.markForRecovery(swept.interrupted.map((s) => s.conversationId));
      // A merge a crash cut off is finished before anything else touches the folder.
      await workspace.resumeOnBoot();
      await service.recoverOnBoot(log);
      // A decision whose follow-up message a crash cut off gets it now.
      await approvals.resendFollowUps();
      pool.startIdleTimer();
      return { swept };
    },
    /**
     * decision 5: running commands get up to `drainMs` to finish and keep their result.
     * Closing Pi then cancels the rest; Pi saves them as unfinished, so they report `interrupted` at the
     * next start. Last, the SandboxManager pauses the sandboxes (nothing is running by then).
     */
    async close(opts: { drainMs?: number } = {}) {
      const drainMs = opts.drainMs ?? 10_000;
      await runner.waitIdle(drainMs);
      await pool.drain();
      await sandboxes.close({ drainMs });
      sandboxFeed.close();
      auth?.flush();
      db.close();
    },
  };
}
