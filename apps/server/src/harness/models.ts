/**
 * The provider registry. At release it has one real entry, OpenRouter (AP-Q1),
 * plus the scripted stand-ins for development and tests.
 *
 * Our own small OpenRouter provider is built from pi-ai's parts rather than using
 * `openrouterProvider()` as is:
 * - the key comes from the app (`apiKey()`, read at each request from the KeyStore), never from
 *   pi-ai's env lookup or OAuth, so a key saved in Settings is used by the next request;
 * - the catalog holds only the models Alex may use, each with the Locked routing;
 * - tests (D20) and the live smoke test can pass their own `fetch`.
 */
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import {
  createModels,
  createProvider,
  type MutableModels,
  type Provider,
} from '@earendil-works/pi-ai/models';
import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter';
import { DEFAULT_OPENROUTER_MODEL, splitModelId, type ModelId } from '@alexagent/protocol';
import { OPENROUTER_API, type OpenRouterModel } from './openrouter.ts';

export const OPENROUTER_MODEL: ModelId = DEFAULT_OPENROUTER_MODEL;

/**
 * Locked (`openRouterRouting`): only zero-data-retention hosts that don't
 * collect data and support every field we send, cheapest first, with fallback only among those.
 */
export const OPENROUTER_ROUTING = {
  zdr: true,
  data_collection: 'deny',
  require_parameters: true,
  sort: 'price',
  allow_fallbacks: true,
} as const;

/** What the run ends with when OpenRouter has no host that meets the routing rules. */
export const NO_PRIVATE_HOST =
  'No private host is available for this model right now. Try again later.';

/** OpenRouter's answer when no endpoint meets the filters (404, "No endpoints found …"). */
export const isNoEndpointsError = (text: string): boolean =>
  /no endpoints found|no allowed providers|no providers? (?:are )?available/i.test(text);

/** What the run ends with when OpenRouter refuses the key (missing, wrong or expired). */
export const KEY_REFUSED =
  'OpenRouter refused the key: it is missing, wrong or expired. Change it with "Change OpenRouter key…" in the account menu (bottom left), or in Settings → AI service.';

/** OpenRouter's answer to a bad key (401, e.g. "API key expired", "No auth credentials found"). */
export const isKeyRefusedError = (text: string): boolean =>
  /^401\b|invalid_token|api key expired|no auth credentials|user not found/i.test(text);

/** What the run ends with when the OpenRouter account has no credit left (402). */
export const NO_CREDIT =
  'Your OpenRouter account has no credit left. Add credit on OpenRouter, then send your message again.';

export const isNoCreditError = (text: string): boolean =>
  /^402\b|insufficient credits|requires more credits|payment required/i.test(text);

export type OpenRouterOptions = {
  /** The key now, or undefined; called at each request (KeyStore). */
  apiKey: () => string | undefined;
  /** Replaces `globalThis.fetch` for model requests (tests, D20). */
  fetch?: typeof globalThis.fetch;
  /** Each model request's HTTP status, so a refused key or no credit shows in the account menu. */
  onStatus?: (status: number) => void;
};

/**
 * Invariant 8: an error reply that repeats the key (e.g. "invalid key sk-or-…") would otherwise be
 * saved in the record and shown in the conversation. The key is cut out before Pi reads the reply.
 */
export function redactingFetch(
  inner: typeof globalThis.fetch,
  apiKey: () => string | undefined,
  onStatus?: (status: number) => void,
): typeof globalThis.fetch {
  const f = async (input: string | URL | Request, init?: RequestInit) => {
    const res = await inner(input, init);
    onStatus?.(res.status);
    if (res.ok) return res;
    const key = apiKey();
    const text = await res.text();
    return new Response(key ? text.split(key).join('[secret]') : text, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };
  return f as typeof globalThis.fetch;
}

type PiModel = ReturnType<MutableModels['getModel']> & object;

/** pi-ai's own entry when its catalog has the model (it knows the compat details), else one from the list. */
function piModelFor(slug: string, info: OpenRouterModel | undefined): PiModel | undefined {
  const catalog = createModels();
  catalog.setProvider(openrouterProvider());
  const known = catalog.getModel('openrouter', slug);
  const base: PiModel | undefined =
    known ??
    (info
      ? ({
          type: 'chat',
          id: slug,
          name: info.name,
          api: 'openai-completions',
          baseUrl: OPENROUTER_API,
          provider: 'openrouter',
          reasoning: info.reasoning,
          input: ['text', 'image'],
          cost: {
            input: info.promptPrice * 1e6,
            output: info.completionPrice * 1e6,
            cacheRead: 0,
            cacheWrite: 0,
          },
          contextWindow: info.contextWindow,
          maxTokens: info.maxTokens ?? Math.min(32_000, info.contextWindow),
          compat: { supportsDeveloperRole: false, thinkingFormat: 'openrouter' },
        } as unknown as PiModel)
      : undefined);
  if (!base) return undefined;
  // Set for every model this provider serves, so a model added later gets the same rule.
  return {
    ...base,
    compat: { ...base.compat, openRouterRouting: { ...OPENROUTER_ROUTING } },
  };
}

/** The OpenRouter provider serving `models` (pi-ai entries), routing Locked on every one. */
export function createOpenRouterProvider(opts: OpenRouterOptions, models: PiModel[]): Provider {
  const api = openAICompletionsApi();
  const fetch = redactingFetch(opts.fetch ?? globalThis.fetch, opts.apiKey, opts.onStatus);
  const withFetch: typeof api = {
    ...api,
    stream: (m, c, o) => api.stream(m, c, { ...o, fetch }),
    streamSimple: (m, c, o) => api.streamSimple(m, c, { ...o, fetch }),
  };
  return createProvider({
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: OPENROUTER_API,
    auth: {
      apiKey: {
        name: 'OpenRouter API key',
        // No key: an empty one, which OpenRouter refuses (401), so the run ends with KEY_REFUSED.
        resolve: () =>
          Promise.resolve({ auth: { apiKey: opts.apiKey() ?? '' }, source: 'AlexAgent' }),
      },
    },
    models: models as never,
    api: { 'openai-completions': withFetch },
  });
}

/**
 * Keeps the OpenRouter provider in a model set up to date: the default model always, plus every
 * model a conversation or the default setting uses. Adding one replaces the provider with a bigger one.
 */
export class OpenRouterModels {
  private readonly models: MutableModels;
  private readonly opts: OpenRouterOptions;
  private readonly registered = new Map<string, PiModel>();

  constructor(models: MutableModels, opts: OpenRouterOptions) {
    this.models = models;
    this.opts = opts;
    this.ensure(OPENROUTER_MODEL, undefined);
  }

  has(id: ModelId): boolean {
    return this.registered.has(splitModelId(id).model);
  }

  /**
   * Makes `id` usable by Pi. `info` comes from the live list; without it only pi-ai's catalog can
   * describe the model. Returns false if neither knows it.
   */
  ensure(id: ModelId, info: OpenRouterModel | undefined): boolean {
    const { provider, model: slug } = splitModelId(id);
    if (provider !== 'openrouter') return false;
    if (this.registered.has(slug)) return true;
    const entry = piModelFor(slug, info);
    if (!entry) return false;
    this.registered.set(slug, entry);
    this.models.setProvider(createOpenRouterProvider(this.opts, [...this.registered.values()]));
    return true;
  }
}

/** Adds OpenRouter (with the default model) to a model set. */
export function addOpenRouter(models: MutableModels, opts: OpenRouterOptions): OpenRouterModels {
  return new OpenRouterModels(models, opts);
}
