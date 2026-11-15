/**
 * The OpenRouter and TinyFish keys (R8, invariant 8). Bun-only
 * (`Bun.secrets`), so it lives in runtime/ (invariant 10).
 *
 * - A key is wrapped in `Secret`, which prints as `[secret]` in a log line, a JSON body, an error or a
 *   template string; only `reveal()` gives the value, and only the code that makes the HTTP request
 *   calls it.
 * - Keys are saved and removed with `Bun.secrets.set` / `Bun.secrets.delete` (never the `security`
 *   command with the key as an argument), under generic item names (`AlexAgent – OpenRouter`, …).
 * - The earlier hand-made items (`AlexAI-OpenRouter`, `TinyFish - Alex`) are still read when the new
 *   item is missing, but never written, renamed or deleted. Once a key is saved or removed in the app,
 *   the old item is no longer read.
 * - `ALEXAGENT_SECRETS=app` (the Preview) reads only the app's own items: never an environment
 *   variable, never an earlier item.
 * - The value is kept in memory and read from there at each request, so a saved key is used by the
 *   next request with no restart.
 * - No API ever returns a key: `status()` gives at most the last 4 characters.
 */
import type { KeyProblemCode, KeyStatus, SaveKeyResponse } from '@alexagent/protocol';
import type { KeychainItem, SecretSource } from '../config.ts';
import { Refused } from '../conversations/errors.ts';

export class Secret {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  /** The key itself. Call it only to put it in the request that needs it. */
  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return '[secret]';
  }
  toJSON(): string {
    return '[secret]';
  }
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return '[secret]';
  }
}

/** Keys handed in directly (tests). */
export type AppSecrets = {
  openRouter: Secret | undefined;
  tinyFish: Secret | undefined;
  sources?: { openRouter: string; tinyFish: string };
};

export const NO_SECRETS: AppSecrets = { openRouter: undefined, tinyFish: undefined };

export type KeyKind = 'openrouter' | 'tinyfish';
export const KEY_KINDS: readonly KeyKind[] = ['openrouter', 'tinyfish'];

/** Where generic-password items are read, written and removed. Tests use `memoryKeychain`. */
export type KeychainBackend = {
  get(item: KeychainItem): Promise<string | null>;
  set(item: KeychainItem, value: string): Promise<void>;
  delete(item: KeychainItem): Promise<boolean>;
};

/** The login Keychain. macOS may ask once whether Annex may read an item. */
export const bunKeychain: KeychainBackend = {
  get: (item) => Bun.secrets.get({ service: item.service, name: item.account }),
  set: (item, value) => Bun.secrets.set({ service: item.service, name: item.account, value }),
  delete: (item) => Bun.secrets.delete({ service: item.service, name: item.account }),
};

/** Setup step 0: reading an item that doesn't exist must not throw. */
export async function keychainUsable(): Promise<boolean> {
  try {
    await Bun.secrets.get({ service: 'AlexAgent – setup check', name: 'none' });
    return true;
  } catch {
    return false;
  }
}

/** An in-memory stand-in (tests, and `ALEXAGENT_SECRETS=env|none`: keys saved for this launch only). */
export function memoryKeychain(initial: [KeychainItem, string][] = []): KeychainBackend & {
  items: Map<string, string>;
} {
  const id = (item: KeychainItem) => `${item.service}\u0000${item.account}`;
  const items = new Map(initial.map(([item, value]) => [id(item), value]));
  return {
    items,
    get: (item) => Promise.resolve(items.get(id(item)) ?? null),
    set: (item, value) => {
      items.set(id(item), value);
      return Promise.resolve();
    },
    delete: (item) => Promise.resolve(items.delete(id(item))),
  };
}

export type KeyItems = Record<KeyKind, { item: KeychainItem; legacy?: KeychainItem }>;

/** Where KeyStore keeps the non-secret facts about each key (app.sqlite `settings`). */
export type KeyFacts = {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
};

const ENV_VARS: Record<KeyKind, string> = {
  openrouter: 'OPENROUTER_API_KEY',
  tinyfish: 'TINYFISH_API_KEY',
};

type Entry = {
  secret: Secret | undefined;
  from: 'environment' | 'keychain' | 'legacy-keychain' | 'none';
  /** Why there's no key, for the startup log (never a value). */
  note?: string;
  problem: KeyStatus['problem'];
  credit?: KeyStatus['credit'];
};

const digest = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex');

export class KeyStore {
  private readonly source: SecretSource;
  private readonly items: KeyItems;
  private readonly backend: KeychainBackend;
  private readonly env: Record<string, string | undefined>;
  private readonly facts: KeyFacts;
  private readonly now: () => Date;
  private readonly entries = new Map<KeyKind, Entry>();
  /** The last key that passed Test without being saved yet (a digest only, in memory). */
  private readonly passed = new Map<
    KeyKind,
    { digest: string; at: string; credit?: KeyStatus['credit'] }
  >();
  private readonly listeners = new Set<(kind: KeyKind) => void>();

  constructor(deps: {
    source: SecretSource;
    items: KeyItems;
    backend: KeychainBackend;
    facts: KeyFacts;
    env?: Record<string, string | undefined>;
    now?: () => Date;
  }) {
    this.source = deps.source;
    this.items = deps.items;
    this.backend = deps.backend;
    this.facts = deps.facts;
    this.env = deps.env ?? process.env;
    this.now = deps.now ?? (() => new Date());
  }

  /** Reads every key once (at startup). A Keychain that can't be read counts as "no key". */
  async load(): Promise<void> {
    await Promise.all(KEY_KINDS.map((k) => this.reload(k)));
  }

  private async reload(kind: KeyKind): Promise<void> {
    const old = this.entries.get(kind);
    const keep = { problem: old?.problem ?? null, ...(old?.credit ? { credit: old.credit } : {}) };
    // `app` (the Preview) never reads environment variables or the earlier items.
    const envValue =
      this.source === 'none' || this.source === 'app'
        ? undefined
        : this.env[ENV_VARS[kind]]?.trim();
    if (envValue) {
      this.entries.set(kind, { secret: new Secret(envValue), from: 'environment', ...keep });
      return;
    }
    if (this.source === 'none') {
      this.entries.set(kind, { secret: undefined, from: 'none', note: 'off', ...keep });
      return;
    }
    const { item, legacy } = this.items[kind];
    const read = async (it: KeychainItem) => (await this.backend.get(it))?.trim() || undefined;
    try {
      const value = await read(item);
      if (value) {
        this.entries.set(kind, { secret: new Secret(value), from: 'keychain', ...keep });
        return;
      }
      if (
        legacy &&
        this.source !== 'app' &&
        !this.facts.get<boolean>(`keys.${kind}.legacyIgnored`)
      ) {
        const old = await read(legacy);
        if (old) {
          this.entries.set(kind, { secret: new Secret(old), from: 'legacy-keychain', ...keep });
          return;
        }
      }
      this.entries.set(kind, { secret: undefined, from: 'none', ...keep });
    } catch (error) {
      // The message can't contain the key: there is no key when this fails.
      this.entries.set(kind, {
        secret: undefined,
        from: 'none',
        note: `Keychain unreadable: ${error instanceof Error ? error.message : String(error)}`,
        ...keep,
      });
    }
  }

  /** The key now, or undefined. Read at each request. */
  secret(kind: KeyKind): Secret | undefined {
    return this.entries.get(kind)?.secret;
  }

  /** For the startup log: where each key came from (never a value). */
  sources(): Record<KeyKind, string> {
    const one = (kind: KeyKind) => {
      const e = this.entries.get(kind);
      const { item, legacy } = this.items[kind];
      switch (e?.from) {
        case 'environment':
          return ENV_VARS[kind];
        case 'keychain':
          return `Keychain "${item.service}"`;
        case 'legacy-keychain':
          return `Keychain "${legacy?.service ?? ''}" (earlier name)`;
        default:
          return e?.note ? `none (${e.note})` : 'none';
      }
    };
    return { openrouter: one('openrouter'), tinyfish: one('tinyfish') };
  }

  status(kind: KeyKind): KeyStatus {
    const e = this.entries.get(kind);
    const value = e?.secret?.reveal();
    return {
      set: value !== undefined,
      last4: value ? value.slice(-4) : null,
      testedAt: value ? (this.facts.get<string>(`keys.${kind}.testedAt`) ?? null) : null,
      setByEnvironment: e?.from === 'environment',
      problem: value ? (e?.problem ?? null) : null,
      ...(value && e?.credit ? { credit: e.credit } : {}),
    };
  }

  /** Saves (or replaces) a key in the Keychain. Returns only its last 4 characters. */
  async save(kind: KeyKind, value: string): Promise<SaveKeyResponse> {
    this.refuseIfEnvironment(kind);
    const key = value.trim();
    await this.backend.set(this.items[kind].item, key);
    this.facts.set(`keys.${kind}.legacyIgnored`, true);
    const passed = this.passed.get(kind);
    const tested = passed?.digest === digest(key) ? passed : undefined;
    this.facts.set(`keys.${kind}.testedAt`, tested?.at);
    this.passed.delete(kind);
    this.entries.set(kind, {
      secret: new Secret(key),
      from: 'keychain',
      problem: null,
      ...(tested?.credit ? { credit: tested.credit } : {}),
    });
    this.emit(kind);
    return { last4: key.slice(-4), ...(tested ? { testedAt: tested.at } : {}) };
  }

  /** Removes the key from the Keychain (the app's own item; an earlier item is only ignored from now on). */
  async remove(kind: KeyKind): Promise<boolean> {
    this.refuseIfEnvironment(kind);
    const deleted = await this.backend.delete(this.items[kind].item);
    this.facts.set(`keys.${kind}.legacyIgnored`, true);
    this.facts.set(`keys.${kind}.testedAt`, undefined);
    this.passed.delete(kind);
    this.entries.set(kind, { secret: undefined, from: 'none', problem: null });
    this.emit(kind);
    return deleted;
  }

  /** Whether `remove` may run (the key isn't from an environment variable). */
  removable(kind: KeyKind): boolean {
    return this.entries.get(kind)?.from !== 'environment';
  }

  /**
   * Records a passing Test. `value` is the pasted key when it isn't saved yet (only a digest is kept,
   * in memory, so Save can say it was tested); without it, the saved key passed.
   */
  notePassed(kind: KeyKind, at: Date, credit?: KeyStatus['credit'], value?: string): void {
    const iso = at.toISOString();
    const current = this.secret(kind)?.reveal();
    if (value !== undefined && value !== current) {
      this.passed.set(kind, { digest: digest(value), at: iso, ...(credit ? { credit } : {}) });
      return;
    }
    const e = this.entries.get(kind);
    if (!e?.secret) return;
    this.facts.set(`keys.${kind}.testedAt`, iso);
    this.entries.set(kind, { ...e, problem: null, ...(credit ? { credit } : {}) });
    this.emit(kind);
  }

  /** Records what went wrong with the saved key (a failed Test, or a real request refused). */
  noteProblem(kind: KeyKind, code: KeyProblemCode, message: string): void {
    const e = this.entries.get(kind);
    if (!e?.secret) return;
    if (e.problem?.code === code) return;
    this.entries.set(kind, { ...e, problem: { code, message, at: this.now().toISOString() } });
    this.emit(kind);
  }

  /** A real request with the saved key worked: a refused-key or no-credit note no longer applies. */
  noteWorking(kind: KeyKind): void {
    const e = this.entries.get(kind);
    if (!e?.problem) return;
    this.entries.set(kind, { ...e, problem: null });
    this.emit(kind);
  }

  /** Called whenever a key or its state changes. */
  onChange(listener: (kind: KeyKind) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(kind: KeyKind) {
    for (const l of this.listeners) l(kind);
  }

  private refuseIfEnvironment(kind: KeyKind) {
    if (this.entries.get(kind)?.from === 'environment')
      throw new Refused(
        `This key was set when Annex was started (${ENV_VARS[kind]}), so it can't be changed here.`,
      );
  }
}
