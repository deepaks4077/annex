/**
 * The OpenRouter entry of the provider registry: the key test, the
 * live model list filtered to the models Alex can use, and the plain-words error mapping.
 *
 * Verified against OpenRouter's API reference and a live public call (2026-11-12):
 * - `GET /api/v1/key` (Bearer key) → `{ data: { limit, limit_remaining, usage, … } }`; 401 for a bad key.
 * - `GET /api/v1/models?zdr=true` → `{ data: Model[] }`, only models with a zero-data-retention host.
 *   Each Model has `architecture.input_modalities`, `supported_parameters`, `context_length`,
 *   `endpoints` (request paths) and `pricing.prompt` / `pricing.completion` (USD per token, strings).
 */
import {
  DEFAULT_OPENROUTER_MODEL,
  type KeyProblemCode,
  type KeyTestResult,
  type ModelId,
  type ModelInfo,
} from '@alexagent/protocol';

export const OPENROUTER_API = 'https://openrouter.ai/api/v1';
export const OPENROUTER_KEY_PAGE = 'https://openrouter.ai/settings/keys';
/** key tests have a 10 s timeout and are never retried by themselves. */
export const KEY_TEST_TIMEOUT_MS = 10_000;
/** rule 4 [assumption]: a working conversation must fit. */
export const MIN_CONTEXT_TOKENS = 64_000;
/** the list is fetched again when it's older than a day. */
export const MODEL_LIST_TTL_MS = 24 * 60 * 60_000;
/** Models that passed the acceptance smoke test ("Tested with Alex"). */
export const TESTED_MODELS: readonly ModelId[] = [DEFAULT_OPENROUTER_MODEL];

/** with the service's name filled in. Never includes the key. */
export function keyProblemMessage(code: KeyProblemCode, service: string): string {
  switch (code) {
    case 'key_refused':
      return "That key wasn't accepted. Check you copied all of it, or create a new one.";
    case 'no_credit':
      return `Your account has no credit left. Add credit on ${service}, then press Test again.`;
    case 'unreachable':
      return `Couldn't reach ${service}. Check your internet connection and try again.`;
    case 'service_error':
      return `${service} is having problems right now. Try again in a few minutes.`;
    case 'rate_limited':
      return `${service} asked us to slow down. Wait a minute and press Test again.`;
    case 'no_private_host':
      return 'No private host offers this model right now. Pick another model, or try later.';
  }
}

/** HTTP status → code; undefined for a success. 400 and other 4xx count as a refused key. */
export function problemOfStatus(status: number): KeyProblemCode | undefined {
  if (status >= 200 && status < 300) return undefined;
  if (status === 402) return 'no_credit';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'service_error';
  return 'key_refused';
}

const failed = (code: KeyProblemCode, service: string): KeyTestResult => ({
  ok: false,
  code,
  message: keyProblemMessage(code, service),
});

/** Runs one test request with the timeout; maps the outcome to */
export async function runKeyTest(
  service: string,
  request: (signal: AbortSignal) => Promise<Response>,
  onOk: (res: Response) => Promise<Omit<Extract<KeyTestResult, { ok: true }>, 'ok' | 'testedAt'>>,
  now: () => Date,
  timeoutMs = KEY_TEST_TIMEOUT_MS,
): Promise<KeyTestResult> {
  let res: Response;
  try {
    res = await request(AbortSignal.timeout(timeoutMs));
  } catch {
    // Network error or timeout. The error text isn't shown (it could echo request details).
    return failed('unreachable', service);
  }
  const code = problemOfStatus(res.status);
  if (code) {
    await res.body?.cancel().catch(() => undefined);
    return failed(code, service);
  }
  const extra = await onOk(res).catch(() => ({}));
  return { ok: true, testedAt: now().toISOString(), ...extra };
}

const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v)
    ? v
    : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))
      ? Number(v)
      : null;

/** `GET /api/v1/key`: one small call, only to OpenRouter. Credit comes from the key's own limit. */
export function testOpenRouterKey(
  key: string,
  fetch: typeof globalThis.fetch = globalThis.fetch,
  now: () => Date = () => new Date(),
  timeoutMs?: number,
): Promise<KeyTestResult> {
  return runKeyTest(
    'OpenRouter',
    (signal) =>
      fetch(`${OPENROUTER_API}/key`, {
        headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
        signal,
      }),
    async (res) => {
      const body = (await res.json()) as { data?: Record<string, unknown> };
      const d = body.data ?? {};
      const usedUsd = num(d.usage);
      if (usedUsd === null) return {};
      return {
        credit: { remainingUsd: num(d.limit_remaining), limitUsd: num(d.limit), usedUsd },
      };
    },
    now,
    timeoutMs,
  );
}

// ---------- the model list ----------

/** What we keep of each passing model (cached in app.sqlite as plain JSON; nothing secret). */
export type OpenRouterModel = {
  /** OpenRouter's id, e.g. `deepseek/deepseek-v4.1-flash-1017`. */
  slug: string;
  name: string;
  description: string;
  contextWindow: number;
  maxTokens: number | null;
  /** USD per token. */
  promptPrice: number;
  completionPrice: number;
  reasoning: boolean;
};

type RawModel = {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  context_length?: unknown;
  architecture?: { input_modalities?: unknown };
  supported_parameters?: unknown;
  endpoints?: unknown;
  pricing?: { prompt?: unknown; completion?: unknown };
  top_provider?: { max_completion_tokens?: unknown };
};

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/**
 * pictures in, tools, a zero-data-retention host (the list is fetched with `zdr=true`), a
 * published price, and a context window of at least 64,000 tokens. Untrusted input: every field is
 * checked. Returns undefined for a model that fails a check.
 */
export function passingModel(raw: RawModel): OpenRouterModel | undefined {
  if (typeof raw.id !== 'string' || !/^[A-Za-z0-9._:/-]+$/.test(raw.id) || raw.id.length > 150)
    return undefined;
  if (!strings(raw.architecture?.input_modalities).includes('image')) return undefined;
  const params = strings(raw.supported_parameters);
  if (!params.includes('tools')) return undefined;
  const endpoints = strings(raw.endpoints);
  if (raw.endpoints !== undefined && !endpoints.includes('/api/v1/chat/completions'))
    return undefined;
  const promptPrice = num(raw.pricing?.prompt);
  const completionPrice = num(raw.pricing?.completion);
  if (promptPrice === null || completionPrice === null || promptPrice < 0 || completionPrice < 0)
    return undefined;
  const contextWindow = num(raw.context_length);
  if (contextWindow === null || contextWindow < MIN_CONTEXT_TOKENS) return undefined;
  const name = typeof raw.name === 'string' ? raw.name : raw.id;
  const description = typeof raw.description === 'string' ? raw.description : '';
  return {
    slug: raw.id,
    // "DeepSeek: DeepSeek V4.1 Flash 1017" → "DeepSeek V4.1 Flash 1017"
    name: name.includes(': ') ? name.slice(name.indexOf(': ') + 2) : name,
    description: description.length > 200 ? `${description.slice(0, 199)}…` : description,
    contextWindow,
    maxTokens: num(raw.top_provider?.max_completion_tokens),
    promptPrice,
    completionPrice,
    reasoning: params.includes('reasoning'),
  };
}

/** Fetches OpenRouter's public model list (zero-data-retention hosts only) and keeps the passing ones. */
export async function fetchOpenRouterModels(
  fetch: typeof globalThis.fetch = globalThis.fetch,
  timeoutMs = 20_000,
): Promise<OpenRouterModel[]> {
  const res = await fetch(`${OPENROUTER_API}/models?zdr=true`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`OpenRouter's model list answered ${String(res.status)}`);
  const body = (await res.json()) as { data?: unknown };
  if (!Array.isArray(body.data)) throw new Error("OpenRouter's model list has no data");
  const out: OpenRouterModel[] = [];
  for (const raw of body.data as (RawModel | null)[]) {
    const m = raw !== null && typeof raw === 'object' ? passingModel(raw) : undefined;
    if (m) out.push(m);
  }
  return out;
}

/** a typical answer is 3,000 words in and 500 out (about 4/3 tokens a word). */
export const TYPICAL_ANSWER_TOKENS = { input: 4000, output: 667 };

export const openRouterModelId = (slug: string): ModelId => `openrouter/${slug}`;

export function modelInfoOf(m: OpenRouterModel): ModelInfo {
  const perAnswerUsd =
    TYPICAL_ANSWER_TOKENS.input * m.promptPrice + TYPICAL_ANSWER_TOKENS.output * m.completionPrice;
  const id = openRouterModelId(m.slug);
  return {
    id,
    label: m.name,
    description: m.description,
    provider: 'openrouter',
    contextWindow: m.contextWindow,
    price: {
      inputPerMTokUsd: round(m.promptPrice * 1e6),
      outputPerMTokUsd: round(m.completionPrice * 1e6),
    },
    ...(perAnswerUsd > 0
      ? {
          priceHint: {
            perAnswerUsd: round(perAnswerUsd),
            answersPerFiveUsd: Math.floor(5 / perAnswerUsd),
          },
        }
      : {}),
    tested: TESTED_MODELS.includes(id),
  };
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
