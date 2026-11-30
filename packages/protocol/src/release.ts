/**
 * The release API: stored settings, AI service and
 * web-search keys, the OpenRouter model list, and setup state. Every route is same-origin and signed
 * in, like the rest of /api. **No response ever contains a key**: at most its last 4 characters.
 */
import { z } from 'zod';

// ---------- model ids ----------

/**
 * `"<provider>/<model>"`: the provider id, a slash, then that provider's own model id, which may
 * contain more slashes (OpenRouter's do). Examples: `openrouter/deepseek/deepseek-v4.1-flash-1017`,
 * `scripted/scripted-1`. Stored conversations from before this change hold the old short ids
 * (`scripted`, `scripted-slow`, `deepseek-v4.1-flash`); the server migrates them, and
 * `normalizeModelId` maps them for anything else that still has one.
 */
export const ModelId = z
  .string()
  .max(200)
  .regex(/^[a-z0-9][a-z0-9-]*\/[A-Za-z0-9._:/-]+$/, 'A model id is "<provider>/<model>"');
export type ModelId = z.infer<typeof ModelId>;

export const SCRIPTED_MODEL: ModelId = 'scripted/scripted-1';
export const SCRIPTED_SLOW_MODEL: ModelId = 'scripted-slow/scripted-slow-1';
/** The default real model (owner, 2026-11-12, AP-Q4) and the first "Tested with Alex" one. */
export const DEFAULT_OPENROUTER_MODEL: ModelId = 'openrouter/deepseek/deepseek-v4.1-flash-1017';

/** The ids stored before `"<provider>/<model>"`. */
export const LEGACY_MODEL_IDS: Readonly<Record<string, ModelId>> = {
  scripted: SCRIPTED_MODEL,
  'scripted-slow': SCRIPTED_SLOW_MODEL,
  'deepseek-v4.1-flash': DEFAULT_OPENROUTER_MODEL,
};

/** A stored model id in today's form (old short ids are mapped; anything else is returned as is). */
export function normalizeModelId(id: string): string {
  return LEGACY_MODEL_IDS[id] ?? id;
}

/** `openrouter/deepseek/x` → `{ provider: 'openrouter', model: 'deepseek/x' }`. */
export function splitModelId(id: ModelId): { provider: string; model: string } {
  const i = id.indexOf('/');
  return { provider: id.slice(0, i), model: id.slice(i + 1) };
}

/** Whether a model is one of the scripted stand-ins (development and tests only). */
export const isScriptedModel = (id: string): boolean =>
  id === SCRIPTED_MODEL || id === SCRIPTED_SLOW_MODEL;

/** A model as the pickers show it (GET /api/models, GET /api/providers/openrouter/models). */
export const ModelInfo = z.object({
  id: ModelId,
  /** e.g. "DeepSeek V4.1 Flash". */
  label: z.string(),
  description: z.string(),
  /** The provider id: `openrouter`, or `scripted` / `scripted-slow` in development. */
  provider: z.string(),
  /** Tokens. Absent for the scripted models. */
  contextWindow: z.number().optional(),
  /** Published prices, US dollars per million tokens. Absent for the scripted models. */
  price: z.object({ inputPerMTokUsd: z.number(), outputPerMTokUsd: z.number() }).optional(),
  /**
   * a typical answer (3,000 words in, 500 out) costs about `perAnswerUsd`, so $5
   * buys about `answersPerFiveUsd` answers. An estimate, not a bill.
   */
  priceHint: z.object({ perAnswerUsd: z.number(), answersPerFiveUsd: z.number() }).optional(),
  /** "Tested with Alex" (passed the acceptance smoke test) or "Not yet tested with Alex". */
  tested: z.boolean(),
});
export type ModelInfo = z.infer<typeof ModelInfo>;

// ---------- settings ----------

/** trimmed, 1-40 letters, digits, spaces, `.`, `'` and `-`. */
export const NAME_PATTERN = /^[\p{L}\p{N} .'-]+$/u;
export const MAX_NAME_LENGTH = 40;
const Name = z
  .string()
  .trim()
  .min(1, 'Use at least one character')
  .max(MAX_NAME_LENGTH, `Use at most ${String(MAX_NAME_LENGTH)} characters`)
  .regex(NAME_PATTERN, "Use only letters, digits, spaces, . ' or -");

/** step 6: a positive amount, at most $1,000. */
export const MAX_LIMIT_USD = 1000;
const Dollars = z
  .number()
  .positive('A limit must be more than $0')
  .max(MAX_LIMIT_USD, `A limit can be at most $${String(MAX_LIMIT_USD)}`);

/** Fields an environment variable can fix for this launch (shown read-only, "set by the environment"). */
export const SettingField = z.enum([
  'agentName',
  'yourName',
  'defaultModel',
  'webSearch',
  'conversationCapUsd',
  'dailyCapUsd',
]);
export type SettingField = z.infer<typeof SettingField>;

export type MemoryLimits = {
  itemMinChars: number;
  itemMaxChars: number;
  maxTokens: number;
  contextPercent: number;
  charsPerToken: number;
  maxTopics: number;
  maxOpenCards: number;
  undoSeconds: number;
  instructionsMaxChars: number;
};

export const DEFAULT_MEMORY_LIMITS: Readonly<MemoryLimits> = {
  itemMinChars: 10,
  itemMaxChars: 300,
  maxTokens: 5000,
  contextPercent: 5,
  charsPerToken: 3.5,
  maxTopics: 3,
  maxOpenCards: 3,
  undoSeconds: 30,
  instructionsMaxChars: 1500,
};

export const INSTRUCTIONS_SECRET_MESSAGE =
  "This looks like a password or key. Annex doesn't send those to the AI.";

/** The instruction limit is measured in Unicode code points. */
export function instructionsCharCount(text: string): number {
  return Array.from(text).length;
}

export function instructionsTooLongMessage(maxChars: number): string {
  return `Too long: ${maxChars.toLocaleString('en-US')} characters at most.`;
}

/** GET /api/settings, and the reply to PUT /api/settings. Never includes a key. */
export type AppSettings = {
  /** What the agent calls itself (`agentName`). */
  agentName: string;
  /** Your name: a label in the account menu only, never sent to the model. Null when not set ("You"). */
  yourName: string | null;
  aboutYou: string | null;
  howToWork: string | null;
  memory: { enabled: boolean; askFirst: boolean };
  memoryLimits: MemoryLimits;
  /** Names from MemoryLimits fixed by environment variables, separate from user-field locks. */
  memoryLimitsSetByEnvironment: string[];
  /** The model new conversations use. */
  defaultModel: ModelId;
  /** The models a conversation can switch to now (the picker shows when there's more than one). */
  models: ModelId[];
  /** Your web-search switch (Settings → Web search). */
  webSearch: boolean;
  /** Whether the agent can search now: the switch is on and a TinyFish key is set. */
  webSearchReady: boolean;
  budget: { conversationCapUsd: number; dailyCapUsd: number; todayUsd: number };
  /** Fields fixed by an environment variable for this launch: show them read-only. */
  setByEnvironment: SettingField[];
  /** The running version, e.g. "0.1.0" (R-6; account menu, Settings → About). */
  version: string;
};

/**
 * PUT /api/settings. Send only what changes. An empty string clears either instruction box.
 * `yourName: null` (or "") clears the name. A field in `setByEnvironment` is refused (422
 * `refused`). Replies with the new AppSettings.
 */
export const UpdateSettingsRequest = z
  .object({
    agentName: Name.optional(),
    yourName: z.union([Name, z.literal(''), z.null()]).optional(),
    aboutYou: z.string().trim().optional(),
    howToWork: z.string().trim().optional(),
    memory: z
      .object({ enabled: z.boolean().optional(), askFirst: z.boolean().optional() })
      .optional(),
    defaultModel: ModelId.optional(),
    webSearch: z.boolean().optional(),
    budget: z
      .object({ conversationCapUsd: Dollars.optional(), dailyCapUsd: Dollars.optional() })
      .optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to change');
export type UpdateSettingsRequest = z.infer<typeof UpdateSettingsRequest>;

// ---------- keys ----------

/** why a key test (or a real request) failed, as a code. */
export const KeyProblemCode = z.enum([
  /** 401/403: wrong, expired or revoked. */
  'key_refused',
  /** 402, or "insufficient quota". */
  'no_credit',
  /** Network error or the 10 s timeout. */
  'unreachable',
  /** 5xx. */
  'service_error',
  /** 429. */
  'rate_limited',
  /** OpenRouter: no zero-data-retention host for the model. */
  'no_private_host',
]);
export type KeyProblemCode = z.infer<typeof KeyProblemCode>;

/** A key's state. Never the key: at most its last 4 characters. */
export const KeyStatus = z.object({
  set: z.boolean(),
  /** For "•••• a1b2". Null when no key is set. */
  last4: z.string().nullable(),
  /** When this key last passed Test (ISO). Null if it hasn't since it was saved. */
  testedAt: z.string().nullable(),
  /** The key comes from an environment variable this launch: Replace and Remove are refused. */
  setByEnvironment: z.boolean(),
  /**
   * The last thing that went wrong with this key (a failed Test, or a real request refused), until a
   * Test passes or the key is replaced. Turns the account menu row amber.
   */
  problem: z.object({ code: KeyProblemCode, message: z.string(), at: z.string() }).nullable(),
  /**
   * The credit the last passing Test reported (OpenRouter), kept until the key changes or this launch
   * ends. Absent when the service didn't say.
   */
  credit: z
    .object({
      remainingUsd: z.number().nullable(),
      limitUsd: z.number().nullable(),
      usedUsd: z.number(),
    })
    .optional(),
});
export type KeyStatus = z.infer<typeof KeyStatus>;

/** PUT /api/providers/:id/key and PUT /api/web-search/key. The key is only ever in a request body. */
export const SaveKeyRequest = z.object({
  key: z
    .string()
    .trim()
    .min(8, "That's too short to be a key")
    .max(512, "That's too long to be a key")
    .regex(/^\S+$/, 'A key has no spaces in it'),
});
export type SaveKeyRequest = z.infer<typeof SaveKeyRequest>;

/** The reply to a key save: only the last 4 characters, and `testedAt` if this exact key just passed Test. */
export type SaveKeyResponse = { last4: string; testedAt?: string };

/**
 * POST /api/providers/:id/test and POST /api/web-search/test. With `key`, tests that pasted key
 * without saving it (Test before Save); without, tests the saved one. One call to that service only,
 * 10 s timeout, never retried.
 */
export const TestKeyRequest = z.object({ key: SaveKeyRequest.shape.key.optional() });
export type TestKeyRequest = z.infer<typeof TestKeyRequest>;

/** Always HTTP 200: the outcome is in `ok`. `message` is the plain text to show; never the key. */
export type KeyTestResult =
  | {
      ok: true;
      testedAt: string;
      /** OpenRouter, when it reports it: "Your OpenRouter account has $8.40 of credit left". */
      credit?: { remainingUsd: number | null; limitUsd: number | null; usedUsd: number };
    }
  | { ok: false; code: KeyProblemCode; message: string };

// ---------- AI services ----------

export const ProviderId = z.enum(['openrouter']);
export type ProviderId = z.infer<typeof ProviderId>;

/** One card in Settings → AI service and the account menu (GET /api/providers). */
export type ProviderCard = {
  id: ProviderId;
  /** "OpenRouter". */
  name: string;
  /** `zdr-locked`: only zero-data-retention hosts (Q9). */
  privacy: 'zdr-locked' | 'local' | 'provider-terms';
  /** A key is set and has no known problem. */
  connected: boolean;
  key: KeyStatus;
  defaultModel: ModelId;
  /** Where to get a key ("Get a key"). */
  keyPageUrl: string;
};

/** GET /api/providers. DELETE /api/providers/:id/key removes the key (204); conversations are kept. */
export type ProvidersResponse = { providers: ProviderCard[] };

/**
 * GET /api/providers/openrouter/models: every OpenRouter model that passes
 * (pictures in, tools, a zero-data-retention host, published prices, context ≥ 64,000), from
 * OpenRouter's live list (cached for a day). The default model is always first. If OpenRouter can't
 * be reached and nothing is cached, `models` holds just the default and `error` says why.
 */
export type ModelListResponse = {
  models: ModelInfo[];
  /** When the list was fetched from OpenRouter (ISO), or null if it never was. */
  fetchedAt: string | null;
  error?: string;
};

// ---------- web search ----------

/**
 * GET /api/web-search. PUT/DELETE /api/web-search/key and POST /api/web-search/test work like the
 * provider's. The on/off switch is `webSearch` in PUT /api/settings.
 */
export type WebSearchStatus = {
  /** "TinyFish". */
  name: string;
  /** Your switch. */
  enabled: boolean;
  /** The switch is on and a key is set: the agent has `web_search`. */
  ready: boolean;
  key: KeyStatus;
  keyPageUrl: string;
};

// ---------- setup ----------

/** the screens, in order (step 0, the Mac check, isn't one: it's `platform`). */
export const SetupStep = z.enum([
  'welcome',
  'can-and-cant',
  'sandbox',
  'provider',
  'web-search',
  'limits',
  'names',
  'ready',
]);
export type SetupStep = z.infer<typeof SetupStep>;
export const SETUP_STEPS = SetupStep.options;

/** What's missing for a fully working app. `provider`: no working AI service key. */
export const SetupNeed = z.enum(['provider', 'sandbox']);
export type SetupNeed = z.infer<typeof SetupNeed>;

/** Step 0. Null where a check couldn't tell. */
export type PlatformInfo = {
  /** `sysctl hw.optional.arm64`. */
  appleSilicon: boolean;
  /** e.g. "26.1". */
  macos: string | null;
  /** Virtual machines can be created here (false inside some VMs and on some managed Macs). */
  virtualization: boolean | null;
  /** Free space where the data and the sandboxes live (the smaller of the two). */
  freeDiskGb: number | null;
  /** At least 5 GB free [assumption, ]. */
  enoughDisk: boolean;
  /** The Keychain can be used. */
  keychain: boolean;
  /** All of the above are fine: no step-0 screen. */
  ok: boolean;
};

/** Alex's computer (step 3). `fake`: the development stand-in is in use (never in a released app). */
export type SandboxReadiness = {
  state: 'ready' | 'not-prepared' | 'preparing' | 'failed' | 'fake';
  /** Failed attempts so far: after two, setup offers "Continue without Alex's computer" (FS-Q4). */
  failures: number;
  /** Why the last attempt failed, in plain words. */
  message?: string;
  /** About how much disk preparing uses, for the consent line (FS8). */
  diskGb: number;
  /** Settings → Alex's computer: the conversations' computers now. */
  totals: {
    /** Computers kept (running or paused). */
    count: number;
    running: number;
    paused: number;
    /** Disk used by all of them and the prepared system, or null if it couldn't be measured. */
    diskUsedGb: number | null;
  };
};

/** GET /api/setup, and the reply to the POSTs below. */
export type SetupState = {
  completedSteps: SetupStep[];
  /** Steps finished with Skip (also in `completedSteps`). */
  skippedSteps: SetupStep[];
  /** The first step not done yet (where setup resumes, FS5), or null when setup is finished. */
  nextStep: SetupStep | null;
  needs: SetupNeed[];
  platform: PlatformInfo;
  sandbox: SandboxReadiness;
};

/** POST /api/setup/steps/:step (body optional). Records progress; choices go through their own routes. */
export const CompleteStepRequest = z.object({ skipped: z.boolean().optional() });
export type CompleteStepRequest = z.infer<typeof CompleteStepRequest>;

// POST /api/setup/restart: "Run setup again". Clears the progress (not the choices, keys or
// conversations) and replies with SetupState.

/**
 * POST /api/setup/sandbox replies with an event stream (`text/event-stream`, one JSON object per
 * `data:` line; read it with fetch, since EventSource can't POST). A second POST while one runs
 * follows the same run. Ends with `done` or `failed`.
 */
export const SandboxPrepareEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('progress'),
    stage: z.enum(['checking', 'verifying', 'preparing']),
    /** Plain words, e.g. "Checking the Linux system's fingerprint…". */
    message: z.string(),
    /** 0-100 when known. */
    percent: z.number().optional(),
  }),
  z.object({ type: z.literal('done'), setup: z.custom<SetupState>() }),
  z.object({
    type: z.literal('failed'),
    code: z.enum(['runtime_missing', 'image_damaged', 'virtualization', 'disk', 'failed']),
    message: z.string(),
    /** For "Copy details": step, code, versions, macOS. No keys; home paths shown as `~`. */
    details: z.string(),
    setup: z.custom<SetupState>(),
  }),
]);
export type SandboxPrepareEvent = z.infer<typeof SandboxPrepareEvent>;

// ---------- remove all data ----------

/**
 * POST /api/data/remove-all (FS-Q6): Settings → About → Remove all Annex
 * data, after typing "delete". Deletes the conversations, their sandboxes, the folder copies, the
 * data folder's contents and Annex's own Keychain items (not hand-made earlier items, which the
 * person removes in Keychain Access). Your real folders are never touched.
 */
export const RemoveAllDataRequest = z.object({ confirm: z.literal('delete') });
export type RemoveAllDataRequest = z.infer<typeof RemoveAllDataRequest>;

/**
 * The reply, sent just before Annex stops: nothing is left to serve, and the next open starts
 * first-run setup. The page should then say Annex has stopped and can be dragged to the Bin.
 */
export type RemoveAllDataResponse = {
  removed: { conversations: number; sandboxes: number; keychainItems: number };
  /** Always true: the server exits right after replying. */
  stopping: true;
};
