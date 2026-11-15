/**
 * The setup API types (packages/protocol/src/release.ts), plus the step numbers the screens use:
 * numbers the screens 1–8 ("Step 4 of 7"), the API names them.
 */
import { SETUP_STEPS, type SetupStep } from '@alexagent/protocol';

export type {
  AppSettings,
  KeyProblemCode,
  KeyStatus,
  KeyTestResult,
  ModelInfo,
  ModelListResponse,
  PlatformInfo,
  ProviderCard,
  ProvidersResponse,
  SandboxPrepareEvent,
  SandboxReadiness,
  SaveKeyResponse,
  SettingField,
  SetupNeed,
  SetupState,
  SetupStep,
  UpdateSettingsRequest,
  WebSearchStatus,
} from '@alexagent/protocol';

/** Steps 1–8 of (step 0, the Mac check, is silent and never saved). */
export type SetupStepNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export const STEP_NUMBERS: readonly SetupStepNumber[] = [1, 2, 3, 4, 5, 6, 7, 8];

export function stepName(step: SetupStepNumber): SetupStep {
  return SETUP_STEPS[step - 1] as SetupStep;
}

export function stepNumber(step: SetupStep): SetupStepNumber {
  return (SETUP_STEPS.indexOf(step) + 1) as SetupStepNumber;
}

/** The two keys setup asks for: the AI service (step 4) and web search (step 5). */
export type KeyService = 'openrouter' | 'tinyfish';

/** What the screens need to know about one saved key. Never the key: at most its last 4. */
export type KeyCard = {
  /** A key is saved. */
  saved: boolean;
  last4?: string | undefined;
  testedAt?: string | undefined;
  /** Set by an environment variable this launch: Replace and Remove are refused. */
  fixed?: boolean | undefined;
  /** The last thing that went wrong with it, until a Test passes. */
  problem?: string | undefined;
};

/** The non-secret choices setup saves. */
export type SetupChoices = {
  agentName: string;
  /** Shown only in the account menu. Empty: not set. */
  userName: string;
  budget: { conversationCapUsd: number; dailyCapUsd: number };
  defaultModel: string;
  webSearch: boolean;
};
