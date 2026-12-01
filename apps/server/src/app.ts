/** Wires the server together. Used by main.ts and by tests. */
import { mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { PermissionGate } from './approvals/gate.ts';
import { ApprovalService, migrateApprovals, type ToolHandOff } from './approvals/service.ts';
import { ActivitySignals } from './conversations/activity.ts';
import type { Config } from './config.ts';
import { ConversationService, migrate } from './conversations/service.ts';
import { workdirOf, workspaceNeeds } from './conversations/workspace.ts';
import { SharedFiles } from './files/shared-files.ts';
import { migrateShares, Shares } from './files/shares.ts';
import { migrateSnapshot } from './files/shared-snapshot.ts';
import type { ZipConverter } from './files/shared-download.ts';
import { tarToZip } from './files/zip/index.ts';
import { realSharePath, resolveSharePolicy } from './runtime/share-paths.ts';
import { DEFAULT_MEMORY_LIMITS, type AppSettings } from '@alexagent/protocol';
import { Budget, migrateBudget } from './conversations/budget.ts';
import {
  addOpenRouter,
  renderInstructions,
  type InstructionsInput,
  createMemoryTool,
  createScriptedModels,
  HarnessPool,
  memoryExtraReserve,
  MEMORY_TOOL_NAME,
  validateToolHandOffs,
} from './harness/index.ts';
import { LaunchAuth } from './http/auth.ts';
import { tokenLimit } from './memory/blocks.ts';
import { migrateMemory } from './memory/migrate.ts';
import { createMemoryService } from './memory/service.ts';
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
import { defineHostTool, hostToolRegistration, type RegisteredHostTool } from './tools/types.ts';
import { createWebSearchTool } from './tools/web-search.ts';
import { createHttpApp } from './http/app.ts';
import { MacFiles } from './runtime/mac-files.ts';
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
  /** Additional host tools for tests. */
  hostTools?: readonly RegisteredHostTool[];
  /** Tests: network presets before the app exposes them. */
  sandboxPolicyOf?(conversationId: string): Pick<InstructionsInput, 'network'>;
  zip?: ZipConverter;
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
  const additionalHostTools = [...(overrides.hostTools ?? [])];
  const additionalRegistrations = additionalHostTools.map(hostToolRegistration);
  log(`policy: ${config.policy}`);
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDatabase(join(config.dataDir, 'app.sqlite'));
  migrate(db);
  migrateToolProcesses(db);
  migrateApprovals(db);
  migrateShares(db);
  migrateSnapshot(db);
  const shares = new Shares(db);
  migrateBudget(db);
  migrateSettings(db);
  migrateMemory(db);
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
  const webSearch = defineHostTool({
    ...searchTool,
    run: (args, ctx) =>
      webSearchReady()
        ? searchTool.run(args, ctx)
        : Promise.resolve({
            ok: false,
            text: WEB_SEARCH_OFF,
            details: { query: args.query, off: true },
          }),
  });
  // everything the instructions depend on, from the conversation's state.
  const toolNames = () => [
    'read',
    'write',
    'edit',
    'bash',
    MEMORY_TOOL_NAME,
    ...(webSearchReady() ? ['web_search'] : []),
  ];
  const instructionsInputOf = (id: string): InstructionsInput => {
    const { agentName, aboutYou, howToWork, memoryEnabled, memoryAskFirst } = userSettings.values();
    return {
      policy: config.policy,
      agentName,
      date: overrides.now?.() ?? new Date(),
      // No conversation turns network presets on yet (DEFAULT_NEEDS: network off).
      network: { presets: [] },
      ...overrides.sandboxPolicyOf?.(id),
      webSearch: webSearchReady(),
      tools: toolNames(),
      custom: {
        ...(aboutYou ? { aboutYou } : {}),
        ...(howToWork ? { howToWork } : {}),
      },
      memory: {
        enabled: memoryEnabled,
        askFirst: memoryAskFirst,
        topics: memoryTopics,
        itemChars: { min: memoryLimits.itemMinChars, max: memoryLimits.itemMaxChars },
      },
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
      aboutYou: v.aboutYou,
      howToWork: v.howToWork,
      memory: { enabled: v.memoryEnabled, askFirst: v.memoryAskFirst },
      memoryLimits: config.memoryLimits,
      memoryLimitsSetByEnvironment: config.memoryLimitsSetByEnvironment,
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
  const stagingDir = realSharePath(config.stagingDir);
  const needsOf = workspaceNeeds(stagingDir, config.dataDir);
  const sharePaths = {
    ownData: [config.dataDir, stagingDir, config.runtimeDir],
    forbidden: LOCKED_FORBIDDEN_MOUNTS,
  };
  const now = overrides.now;
  const clock = now ? () => now().getTime() : undefined;
  const memoryNow = now ?? (() => new Date());
  const memoryLimits = 'memoryLimits' in config ? config.memoryLimits : DEFAULT_MEMORY_LIMITS;
  const memory = createMemoryService({
    db,
    limits: memoryLimits,
    settings: () => ({
      enabled: userSettings.get<boolean>('user.memoryEnabled') ?? true,
      askFirst: userSettings.get<boolean>('user.memoryAskFirst') ?? true,
    }),
    windowOf: (model) => registry.contextWindow(model),
    defaultModel: () => registry.defaultModel(),
    modelOf: (id) => service.modelOf(id),
    titleOf: (id) => service.titleOf(id),
    isLive: (id) => service.isLive(id),
    sendFollowUp: async (id, requestId, content) => {
      await service.send(id, { requestId, content }, { preserveTitle: true });
    },
    followUpPlacement: (id, requestId) => service.inputPlacement(id, requestId),
    cardsChanged: (id) => service.touch(id),
    secretPatterns: undefined,
    now: memoryNow,
    log,
  });
  const memoryTopics = memory.topics();
  const memoryWrite = createMemoryTool(
    { propose: (ticket, input) => memory.propose(ticket, input) },
    memoryTopics,
    memoryLimits,
  );
  const hostTools = [webSearch, memoryWrite, ...additionalHostTools];
  const hostToolRegistrations = [
    hostToolRegistration(webSearch),
    hostToolRegistration(memoryWrite),
    ...additionalRegistrations,
  ];
  const handOffs = [
    { tool: MEMORY_TOOL_NAME, to: 'memory', lockedText: 'skip' },
  ] as const satisfies readonly ToolHandOff[];
  validateToolHandOffs(handOffs, hostTools);
  let memorySweepTimer: ReturnType<typeof setInterval> | undefined;
  let closing = false;
  const sweepMemory = () => {
    if (closing) return;
    try {
      memory.sweep(memoryNow());
    } catch {
      log('memory_unavailable');
    }
  };
  // The pool, the runner and the service need each other; the closures break the cycle.
  const runner = new ToolRunner({
    db,
    sandboxes,
    agentOf: (id) => service.agentOf(id),
    needsOf,
    startSandbox: (agent, id) => sharedFiles.startForStep(id, agent),
    stepEnded: (id, handle) => sharedFiles.refresh(id, handle),
    ...(clock ? { now: clock } : {}),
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
    handOffs,
    sendFollowUp: async (id, requestId, content) => {
      await service.send(id, { requestId, content });
    },
    awaitingUser: (id) => signals.send(id, 'awaiting-user'),
    lockedRefused: (id, toolCallId) => service.noteLockedRefusal(id, toolCallId),
    changed: (id) => service.touch(id),
    workspaceOf: (id) => {
      const { policy, network } = instructionsInputOf(id);
      return { cwd: workdirOf(), policy, network };
    },
    log,
  });
  const pool: HarnessPool = new HarnessPool({
    dataDir: config.dataDir,
    models,
    modelOf: (id) => service.modelOf(id),
    onInputPlacement: (id, requestId, placement) =>
      memory.recordFollowUpPlacement(id, requestId, placement),
    onRunState: (id, s) => {
      if (!s.running && s.queued === 0) for (const t of hostToolRegistrations) t.endAnswer?.(id);
      service.onRunState(id, s);
      signals.update(id, {
        working: s.running || s.queued > 0,
        awaitingUser: approvals.hasPending(id),
      });
    },
    idleCloseMs: config.idleCloseMs,
    retryBaseDelayMs: config.retryBaseDelayMs,
    compactionRoomCap: config.compactionRoomCap,
    compactionExtraReserve: ({ provider, id }) => {
      const contextWindow = models.getModel(provider, id)?.contextWindow;
      if (!contextWindow) return 0;
      const total = tokenLimit(memoryLimits, registry.contextWindow(`${provider}/${id}`));
      return memoryExtraReserve(total, contextWindow, config.compactionRoomCap);
    },
    memory,
    onReport: ({ kind }) => log('harness report', { kind }),
    instructionsOf: (id) => renderInstructions(instructionsInputOf(id)),
    sharesFor: (id, requestId) => shares.messageShares(id, requestId),
    tools: {
      gate: overrides.gate ?? approvals,
      runner,
      workdirOf,
      agentOf: (id) => service.agentOf(id),
      hostTools,
      log,
    },
    log,
  });
  const sharedFiles: SharedFiles = new SharedFiles({
    db,
    shares,
    stagingDir,
    sandboxes,
    needsOf,
    agentOf: (id): ReturnType<ConversationService['agentOf']> => service.agentOf(id),
    conversationOf: (agent): string | undefined => service.conversationOfAgent(agent),
    note: async (id, text, requestId) => (await pool.get(id)).note(text, requestId),
    ...(clock ? { now: clock } : {}),
    zip: overrides.zip ?? tarToZip,
    log,
  });
  const service: ConversationService = new ConversationService({
    db,
    pool,
    dataDir: config.dataDir,
    sandboxes,
    steps: runner,
    sharedFiles,
    shares,
    sharePolicy: resolveSharePolicy(sharePaths),
    needsApproval: (id) => approvals.hasPending(id),
    needsMemoryDecision: (id) => memory.hasOpenCards(id),
    onForget: async (id) => {
      memory.forgetConversation(id);
      approvals.deleteFor(id);
      await sharedFiles.deleteFor(id);
      signals.forget(id);
    },
    budget,
    models: registry,
    agentName: config.agentName,
    log,
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  const sandboxFeed = new SandboxFeed({
    sandboxes,
    agentOf: (id) => service.agentOf(id),
    conversationOfAgent: (agentId) => service.conversationOfAgent(agentId),
    cleared: (id) => sharedFiles.clearSnapshot(id),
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
  const macFiles = new MacFiles({ ...sharePaths, recentShares: () => shares.recent() });
  const app = createHttpApp({
    service,
    memory,
    log,
    pool,
    approvals,
    sharedFiles,
    macFiles,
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
    memory,
    pool,
    runner,
    sandboxes,
    approvals,
    sharedFiles,
    macFiles,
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
      // The retired undo points have their own storage, separate from the staging copies.
      await rm(join(config.dataDir, 'checkpoints'), { recursive: true, force: true });
      sweepMemory();
      const swept = runner.sweepOrphansOnBoot();
      const report = await sandboxes.reconcileOnBoot();
      if (report.broken.length || report.removedOrphans.length)
        log('sandboxes reconciled', { ...report });
      // Pi reports each cut-off step `interrupted` when its conversation reopens; it never re-runs it.
      await sharedFiles.recoverPending();
      service.markForRecovery(swept.interrupted.map((s) => s.conversationId));
      await service.recoverOnBoot(log);
      // A decision whose follow-up message a crash cut off gets it now.
      await approvals.resendFollowUps();
      await memory.resendFollowUps();
      pool.startIdleTimer();
      if (!closing && memorySweepTimer === undefined) {
        memorySweepTimer = setInterval(sweepMemory, 60_000);
        memorySweepTimer.unref();
      }
      return { swept };
    },
    /**
     * decision 5: running commands get up to `drainMs` to finish and keep their result.
     * Closing Pi then cancels the rest; Pi saves them as unfinished, so they report `interrupted` at the
     * next start. Last, the SandboxManager pauses the sandboxes (nothing is running by then).
     */
    async close(opts: { drainMs?: number } = {}) {
      closing = true;
      clearInterval(memorySweepTimer);
      const drainMs = opts.drainMs ?? 10_000;
      await runner.waitIdle(drainMs);
      await pool.drain();
      await sandboxes.close({ drainMs });
      sandboxFeed.close();
      sharedFiles.close();
      auth?.flush();
      db.close();
    },
  };
}
