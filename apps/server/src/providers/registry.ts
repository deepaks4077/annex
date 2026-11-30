/**
 * AI services and web search as Settings, setup and the account menu see them (
 *): cards, key tests, the model list, and which models a conversation may use.
 *
 * - Without an OpenRouter key the scripted stand-ins are offered (development and tests), as before.
 * - With one: the default model (DeepSeek V4.1 Flash unless changed in Settings) and every model in
 * the last fetched list that passes
 */
import {
  DEFAULT_OPENROUTER_MODEL,
  isScriptedModel,
  MODELS,
  SCRIPTED_MODEL,
  SCRIPTED_SLOW_MODEL,
  splitModelId,
  type KeyTestResult,
  type ModelId,
  type ModelInfo,
  type ModelListResponse,
  type ProviderCard,
  type WebSearchStatus,
} from '@alexagent/protocol';
import { Refused } from '../conversations/errors.ts';
import {
  fetchOpenRouterModels,
  keyProblemMessage,
  MODEL_LIST_TTL_MS,
  modelInfoOf,
  OPENROUTER_KEY_PAGE,
  openRouterModelId,
  runKeyTest,
  testOpenRouterKey,
  type OpenRouterModel,
  type OpenRouterModels,
} from '../harness/index.ts';
import type { KeyStore } from '../runtime/secrets.ts';
import type { SettingsStore } from '../settings/store.ts';
import { TINYFISH_SEARCH_URL } from '../tools/web-search.ts';

export const TINYFISH_KEY_PAGE = 'https://agent.tinyfish.ai/api-keys';

type CachedList = { fetchedAt: string; models: OpenRouterModel[] };
const LIST_KEY = 'openrouter.models';

export class ProviderRegistry {
  private readonly keys: KeyStore;
  private readonly settings: SettingsStore;
  private readonly openRouter: OpenRouterModels;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => Date;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;
  private readonly allowScriptedModels: boolean;
  private list: CachedList | undefined;
  private refreshing: Promise<void> | undefined;
  private lastError: string | undefined;

  constructor(deps: {
    keys: KeyStore;
    settings: SettingsStore;
    openRouter: OpenRouterModels;
    allowScriptedModels: boolean;
    fetch?: typeof globalThis.fetch;
    now?: () => Date;
    log?: (msg: string, extra?: Record<string, unknown>) => void;
  }) {
    this.keys = deps.keys;
    this.settings = deps.settings;
    this.openRouter = deps.openRouter;
    this.allowScriptedModels = deps.allowScriptedModels;
    this.fetch = deps.fetch ?? globalThis.fetch;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? (() => undefined);
    this.list = this.settings.get<CachedList>(LIST_KEY);
  }

  // ---------- which models ----------

  hasKey(): boolean {
    return this.keys.secret('openrouter') !== undefined;
  }

  /** A key is set and nothing says it doesn't work. */
  connected(): boolean {
    const s = this.keys.status('openrouter');
    return s.set && s.problem?.code !== 'key_refused' && s.problem?.code !== 'no_credit';
  }

  private info(id: ModelId): OpenRouterModel | undefined {
    const { provider, model } = splitModelId(id);
    if (provider !== 'openrouter') return undefined;
    return this.list?.models.find((m) => m.slug === model);
  }

  contextWindow(id: ModelId): number | undefined {
    return this.info(id)?.contextWindow;
  }

  /** Whether a conversation may use `id` now. */
  isOffered(id: ModelId): boolean {
    if (!this.hasKey()) return this.allowScriptedModels && isScriptedModel(id);
    if (id === DEFAULT_OPENROUTER_MODEL) return true;
    return this.info(id) !== undefined && this.openRouter.ensure(id, this.info(id));
  }

  /** The model new conversations use. */
  defaultModel(): ModelId {
    if (!this.hasKey()) return this.allowScriptedModels ? SCRIPTED_MODEL : DEFAULT_OPENROUTER_MODEL;
    const chosen = this.settings.values().defaultModel;
    return this.isOffered(chosen) ? chosen : DEFAULT_OPENROUTER_MODEL;
  }

  /** The models a conversation can switch to now, the default first. */
  available(): ModelId[] {
    if (!this.hasKey())
      return this.allowScriptedModels ? [SCRIPTED_MODEL, SCRIPTED_SLOW_MODEL] : [];
    const ids = new Set<ModelId>([this.defaultModel(), DEFAULT_OPENROUTER_MODEL]);
    for (const m of this.list?.models ?? []) ids.add(openRouterModelId(m.slug));
    return [...ids];
  }

  /** Labels and prices for `ids` (unknown ones get their id as the label). */
  describe(ids: readonly ModelId[]): ModelInfo[] {
    return ids.map((id) => {
      const info = this.info(id);
      if (info) return modelInfoOf(info);
      const builtIn = MODELS.find((m) => m.id === id);
      return (
        builtIn ?? {
          id,
          label: splitModelId(id).model,
          description: '',
          provider: splitModelId(id).provider,
          tested: false,
        }
      );
    });
  }

  /**
   * Just before a conversation switches model, or the default changes: the list is fetched
   * again if it's stale, and the model must still pass. Refused (422) if it doesn't.
   */
  async prepare(id: ModelId): Promise<void> {
    if (isScriptedModel(id) || !this.hasKey()) {
      if (!this.isOffered(id)) throw new Refused(this.notOffered(id));
      return;
    }
    if (id !== DEFAULT_OPENROUTER_MODEL) await this.refreshIfStale();
    if (!this.isOffered(id)) throw new Refused(this.notOffered(id));
  }

  private notOffered(id: ModelId): string {
    if (!this.hasKey() && (!this.allowScriptedModels || !isScriptedModel(id)))
      return 'This model needs an OpenRouter key. Add one with "Add key…" in the account menu (bottom left), or in Settings → AI service.';
    if (this.hasKey() && isScriptedModel(id))
      return `The model ${id} isn't offered while an AI service is connected.`;
    return 'This model is not available: it needs to see pictures, use tools and have a private (zero-data-retention) host on OpenRouter. Pick another model.';
  }

  // ---------- the live list ----------

  private stale(): boolean {
    return !this.list || this.now().getTime() - Date.parse(this.list.fetchedAt) > MODEL_LIST_TTL_MS;
  }

  async refreshIfStale(): Promise<void> {
    if (!this.stale()) return;
    this.refreshing ??= (async () => {
      try {
        const models = await fetchOpenRouterModels(this.fetch);
        this.list = { fetchedAt: this.now().toISOString(), models };
        this.settings.set(LIST_KEY, this.list);
        this.lastError = undefined;
      } catch (error) {
        this.lastError =
          "Couldn't reach OpenRouter to load its models. Check your internet connection and try again.";
        this.log('openrouter: model list failed', { error: String(error) });
      }
    })().finally(() => {
      this.refreshing = undefined;
    });
    await this.refreshing;
  }

  /** GET /api/providers/openrouter/models: the passing models, the default first, then by name. */
  async modelList(): Promise<ModelListResponse> {
    await this.refreshIfStale();
    const models = (this.list?.models ?? []).map(modelInfoOf);
    models.sort((a, b) => a.label.localeCompare(b.label));
    const first = this.describe([DEFAULT_OPENROUTER_MODEL])[0];
    const rest = models.filter((m) => m.id !== DEFAULT_OPENROUTER_MODEL);
    return {
      models: first ? [first, ...rest] : rest,
      fetchedAt: this.list?.fetchedAt ?? null,
      ...(this.lastError && this.stale() ? { error: this.lastError } : {}),
    };
  }

  // ---------- cards and tests ----------

  cards(): ProviderCard[] {
    return [
      {
        id: 'openrouter',
        name: 'OpenRouter',
        privacy: 'zdr-locked',
        connected: this.connected(),
        key: this.keys.status('openrouter'),
        defaultModel: this.hasKey() ? this.defaultModel() : this.settings.values().defaultModel,
        keyPageUrl: OPENROUTER_KEY_PAGE,
      },
    ];
  }

  webSearch(): WebSearchStatus {
    const enabled = this.settings.values().webSearch;
    const key = this.keys.status('tinyfish');
    return {
      name: 'TinyFish',
      enabled,
      ready: enabled && key.set,
      key,
      keyPageUrl: TINYFISH_KEY_PAGE,
    };
  }

  /** One call to OpenRouter (`GET /api/v1/key`): the pasted key, or the saved one. */
  async testOpenRouter(pasted?: string): Promise<KeyTestResult> {
    const key = pasted ?? this.keys.secret('openrouter')?.reveal();
    if (!key) throw new Refused('There is no OpenRouter key to test. Paste one first.');
    const result = await testOpenRouterKey(key, this.fetch, this.now);
    this.record('openrouter', 'OpenRouter', result, pasted);
    return result;
  }

  /** One small search (TinyFish has no key-check call). */
  async testTinyFish(pasted?: string): Promise<KeyTestResult> {
    const key = pasted ?? this.keys.secret('tinyfish')?.reveal();
    if (!key) throw new Refused('There is no TinyFish key to test. Paste one first.');
    const url = new URL(TINYFISH_SEARCH_URL);
    url.searchParams.set('query', 'weather');
    url.searchParams.set('domain_type', 'web');
    const result = await runKeyTest(
      'TinyFish',
      (signal) =>
        this.fetch(url, {
          headers: { 'X-API-Key': key, accept: 'application/json' },
          signal,
        }),
      async (res) => {
        await res.body?.cancel().catch(() => undefined);
        return {};
      },
      this.now,
    );
    this.record('tinyfish', 'TinyFish', result, pasted);
    return result;
  }

  private record(
    kind: 'openrouter' | 'tinyfish',
    service: string,
    result: KeyTestResult,
    pasted: string | undefined,
  ) {
    if (result.ok) this.keys.notePassed(kind, new Date(result.testedAt), result.credit, pasted);
    else if (pasted === undefined || pasted === this.keys.secret(kind)?.reveal())
      this.keys.noteProblem(kind, result.code, keyProblemMessage(result.code, service));
  }
}
