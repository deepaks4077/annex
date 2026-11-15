/**
 * The rules of first-run setup, kept apart from the screens so they can be tested plainly
 *
 */
import { DEFAULT_OPENROUTER_MODEL, MAX_LIMIT_USD, NAME_PATTERN } from '@alexagent/protocol';
import type {
  KeyService,
  KeyTestResult,
  ModelInfo,
  PlatformInfo,
  SetupChoices,
  SetupStepNumber,
} from './contract.ts';
import { STEP_NUMBERS } from './contract.ts';

/** The steps counted by the thin progress line ("Step 4 of 7"). */
export const COUNTED_STEPS = 7;

export const DEFAULT_CHOICES: SetupChoices = {
  agentName: 'Alex',
  userName: '',
  budget: { conversationCapUsd: 2, dailyCapUsd: 5 },
  defaultModel: DEFAULT_OPENROUTER_MODEL,
  webSearch: false,
};

/** The three starter ideas (step 8). */
export const STARTER_IDEAS = [
  'Summarise a PDF',
  'Plan a weekend trip',
  'Tidy a folder of receipts',
] as const;

export const MIN_FREE_DISK_GB = 5;
export { MAX_LIMIT_USD };

/** Where setup opens: the first unfinished step (FS5). */
export function resumeStep(completed: readonly SetupStepNumber[]): SetupStepNumber {
  return STEP_NUMBERS.find((step) => !completed.includes(step)) ?? 8;
}

export function progressLabel(step: SetupStepNumber): string | undefined {
  // The mock-up hides the line on Welcome and on the summary.
  return step > 1 && step <= COUNTED_STEPS ? `Step ${step} of ${COUNTED_STEPS}` : undefined;
}

// ---------- step 0: the Mac check ----------

export type CheckItem = { label: string; ok: boolean; detail?: string };
export type MacCheck = {
  ok: boolean;
  /** Only the disk can be fixed here: offer Check again. */
  canRetry: boolean;
  title: string;
  message: string;
  items: CheckItem[];
};

export function checkMac(platform: PlatformInfo): MacCheck {
  const disk = platform.freeDiskGb === null ? undefined : Math.floor(platform.freeDiskGb);
  const items: CheckItem[] = [
    platform.appleSilicon
      ? { label: 'Apple silicon', ok: true }
      : { label: 'Apple silicon', ok: false, detail: 'Intel processor found' },
    platform.virtualization === false
      ? { label: 'Virtual machines allowed', ok: false, detail: 'not allowed on this Mac' }
      : { label: 'Virtual machines allowed', ok: true },
    {
      label:
        disk === undefined
          ? `${MIN_FREE_DISK_GB} GB free disk space needed`
          : `${disk} GB free disk space (${MIN_FREE_DISK_GB} GB needed)`,
      ok: platform.enoughDisk,
    },
    platform.keychain
      ? { label: 'Keychain available', ok: true }
      : { label: 'Keychain available', ok: false, detail: "can't be used" },
  ];
  if (platform.macos) items.splice(1, 0, { label: `macOS ${platform.macos}`, ok: true });
  const fatal = !platform.appleSilicon || platform.virtualization === false || !platform.keychain;
  let message = '';
  if (!platform.appleSilicon)
    message =
      "Annex needs a Mac with Apple silicon (M1 or newer). This Mac has an Intel processor, so Alex's computer can't run here.";
  else if (platform.virtualization === false)
    message =
      "This Mac doesn't allow Annex to start the small separate computer Alex works in. This happens inside some virtual machines and on some Macs managed by a school or company.";
  else if (!platform.keychain)
    message =
      "Annex can't use this Mac's Keychain, where it keeps your keys safely. Sign in to your Mac user account normally, then open Annex again.";
  else if (!platform.enoughDisk)
    message = `Annex needs at least ${MIN_FREE_DISK_GB} GB of free disk space${
      disk === undefined ? '' : `. This Mac has ${disk} GB free`
    }. Free some space, then press Check again.`;
  return {
    ok: platform.ok,
    canRetry: !fatal,
    title: fatal ? "This Mac can't run Annex" : 'Not enough disk space',
    message,
    items,
  };
}

// ---------- keys ----------

const SERVICE_NAMES: Record<KeyService, string> = {
  openrouter: 'OpenRouter',
  tinyfish: 'TinyFish',
};

export function serviceName(service: KeyService): string {
  return SERVICE_NAMES[service];
}

export type KeyMessage = { tone: 'ok' | 'warn' | 'err'; text: string; getKey?: boolean };

/** in plain words. Never includes the key. */
export function keyResultMessage(
  service: KeyService,
  result: KeyTestResult | { ok: false; code: string; message?: string },
): KeyMessage {
  const name = serviceName(service);
  if (result.ok) {
    const remaining = result.credit?.remainingUsd;
    const credit =
      remaining === undefined || remaining === null
        ? ''
        : ` This key has $${remaining.toFixed(2)} left of its limit.`;
    return { tone: 'ok', text: `✓ Connected.${credit}` };
  }
  switch (result.code) {
    case 'key_refused':
      return {
        tone: 'err',
        text: "That key wasn't accepted. Check you copied all of it, or create a new one.",
        getKey: true,
      };
    case 'no_credit':
      return {
        tone: 'warn',
        text: `Your ${name} account has no credit left. Add credit on ${name}, then press Test again.`,
      };
    case 'unreachable':
      return {
        tone: 'err',
        text: `Couldn't reach ${name}. Check your internet connection and try again.`,
      };
    case 'service_error':
      return {
        tone: 'err',
        text: `${name} is having problems right now. Try again in a few minutes.`,
      };
    case 'rate_limited':
      return {
        tone: 'warn',
        text: `${name} asked us to slow down. Wait a minute and press Test again.`,
      };
    case 'no_private_host':
      return {
        tone: 'warn',
        text: 'No private host offers this model right now. Pick another model, or try later.',
      };
    default:
      return {
        tone: 'err',
        text: result.message || `Couldn't check the key with ${name}. Try again in a few minutes.`,
      };
  }
}

export function maskedKey(last4: string | undefined): string {
  return last4 ? `•••• ${last4}` : '';
}

// ---------- spending limits ----------

/** "$2.00", "2", " 2.5 " → a number of dollars; undefined if it isn't one. */
export function parseDollars(text: string): number | undefined {
  const cleaned = text
    .trim()
    .replace(/^\$\s*/, '')
    .replace(/,/g, '');
  if (!/^\d+(\.\d{0,2})?$|^\.\d{1,2}$/.test(cleaned)) return undefined;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : undefined;
}

export function limitError(text: string): string | undefined {
  const value = parseDollars(text);
  if (value === undefined) return 'Enter an amount in dollars, for example $5.';
  if (value <= 0) return 'Enter an amount above $0.';
  if (value > MAX_LIMIT_USD) return `Enter at most $${MAX_LIMIT_USD.toLocaleString('en-US')}.`;
  return undefined;
}

export function dollars(value: number): string {
  return `$${value.toFixed(2)}`;
}

/** "$5", "$2.50". */
export function shortDollars(value: number): string {
  return Number.isInteger(value) ? `$${value}` : dollars(value);
}

/** A typical answer's cost, from the server's estimate. */
export function answerCostUsd(model: ModelInfo): number | undefined {
  return model.priceHint?.perAnswerUsd;
}

function roundAnswers(n: number): number {
  if (n >= 1000) return Math.round(n / 100) * 100;
  if (n >= 100) return Math.round(n / 10) * 10;
  return Math.max(1, Math.round(n));
}

/** "about 1¢ an answer · ≈ 400 answers for $5" */
export function priceHint(model: ModelInfo): string | undefined {
  const cost = answerCostUsd(model);
  if (cost === undefined) return undefined;
  if (cost === 0) return 'Free to run';
  const cents = cost * 100;
  const each = cents < 1 ? 'under 1¢ an answer' : `about ${Math.round(cents)}¢ an answer`;
  return `${each} · ≈ ${roundAnswers(5 / cost)} answers for $5`;
}

export function budgetHint(model: ModelInfo | undefined, dailyUsd: number): string | undefined {
  if (!model) return undefined;
  const cost = answerCostUsd(model);
  if (cost === undefined) return undefined;
  if (cost === 0) return "This model is free to run; limits don't apply.";
  return `With ${model.label}, ${shortDollars(dailyUsd)} is roughly ${roundAnswers(dailyUsd / cost)} typical answers (an estimate).`;
}

// ---------- names ----------

/** `agentName`: the protocol's NAME_PATTERN, at most 40 characters. */
export function agentNameError(text: string): string | undefined {
  const name = text.trim();
  if (!name) return 'Enter a name, or press Skip to keep Alex.';
  if (name.length > 40) return 'Use at most 40 characters.';
  if (!NAME_PATTERN.test(name)) return "Use only letters, numbers, spaces, and . ' -";
  return undefined;
}

/** Your name: optional, the same rule when given (UpdateSettingsRequest.yourName). */
export function userNameError(text: string): string | undefined {
  const name = text.trim();
  if (!name) return undefined;
  if (name.length > 40) return 'Use at most 40 characters.';
  if (!NAME_PATTERN.test(name)) return "Use only letters, numbers, spaces, and . ' -";
  return undefined;
}

// ---------- Copy details ----------

export type FailureDetails = {
  step: string;
  code: string;
  version?: string | undefined;
  macos?: string | null | undefined;
  message?: string | undefined;
};

/**
 * A short report for support: step, error code, versions, macOS.
 * No keys, no paths under the person's home, no conversation content.
 */
export function failureReport(details: FailureDetails): string {
  const lines = [
    'Annex setup problem',
    `Step: ${details.step}`,
    `Error: ${details.code}`,
    `Annex: ${details.version ?? 'unknown'}`,
    `macOS: ${details.macos ?? 'unknown'}`,
  ];
  if (details.message) lines.push(`Message: ${details.message}`);
  return scrub(lines.join('\n'));
}

/** Home paths become ~, and anything shaped like a key is cut out. */
export function scrub(text: string): string {
  return text
    .replace(/\/(?:Users|home)\/[^/\s'"]+/g, '~')
    .replace(/\b(?:sk|tf|key)[-_][A-Za-z0-9_-]{8,}/gi, '[key removed]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[removed]');
}

/** A model's description as one short line: its first sentence, cut at about 90 characters. */
export function shortDescription(text: string | undefined): string {
  const trimmed = text?.trim() ?? '';
  if (!trimmed) return '';
  const first = (/^.+?[.!?](?=\s|$)/.exec(trimmed)?.[0] ?? trimmed).replace(/\.$/, '');
  return first.length <= 90
    ? `${first}.`
    : `${first
        .slice(0, 87)
        .replace(/\s+\S*$/, '')
        .replace(/[,;:]$/, '')}…`;
}
