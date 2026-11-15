/**
 * Stored settings: a `settings` table in app.sqlite, one JSON value per
 * key. Never holds a key: only names, limits, the default model, the web-search switch, setup
 * progress and when a key last passed Test.
 *
 * Environment variables (`ALEXAGENT_AGENT_NAME`, `ALEXAGENT_CONVERSATION_CAP_USD`,
 * `ALEXAGENT_DAILY_CAP_USD`) stay as overrides: a field in `config.envSet` always uses the config's
 * value and can't be changed here.
 */
import {
  DEFAULT_OPENROUTER_MODEL,
  type ModelId,
  type SettingField,
  type UpdateSettingsRequest,
} from '@alexagent/protocol';
import type { Config } from '../config.ts';
import { Refused } from '../conversations/errors.ts';
import type { SqlDatabase } from '../runtime/sqlite.ts';

export function migrateSettings(db: SqlDatabase): void {
  db.run(`CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
}

/** The values a person can set. */
export type UserSettings = {
  agentName: string;
  yourName: string | null;
  /** The real default model (used when an AI service key is set). */
  defaultModel: ModelId;
  webSearch: boolean;
  conversationCapUsd: number;
  dailyCapUsd: number;
};

type Listener = (changed: (keyof UserSettings)[]) => void;

export class SettingsStore {
  private readonly db: SqlDatabase;
  private readonly config: Pick<Config, 'agentName' | 'budget' | 'envSet'>;
  private readonly listeners = new Set<Listener>();

  constructor(db: SqlDatabase, config: Pick<Config, 'agentName' | 'budget' | 'envSet'>) {
    this.db = db;
    this.config = config;
  }

  // ---------- raw values (also used by the key and setup services) ----------

  // The caller names the type of what it stored under `key` (JSON, written by `set`).
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  get<T>(key: string): T | undefined {
    const row = this.db
      .query<{ value: string }, [string]>('SELECT value FROM settings WHERE key = ?')
      .get(key);
    if (!row) return undefined;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return undefined;
    }
  }

  set(key: string, value: unknown): void {
    if (value === undefined) {
      this.db.query('DELETE FROM settings WHERE key = ?').run(key);
      return;
    }
    this.db
      .query(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  // ---------- user settings ----------

  get setByEnvironment(): SettingField[] {
    return [...this.config.envSet];
  }

  private fixed(field: SettingField): boolean {
    return this.config.envSet.includes(field);
  }

  values(): UserSettings {
    const stored = <T>(field: SettingField, fallback: T): T =>
      this.fixed(field) ? fallback : (this.get<T>(`user.${field}`) ?? fallback);
    return {
      agentName: stored('agentName', this.config.agentName),
      yourName: stored<string | null>('yourName', null),
      defaultModel: stored('defaultModel', DEFAULT_OPENROUTER_MODEL),
      webSearch: stored('webSearch', true),
      conversationCapUsd: stored('conversationCapUsd', this.config.budget.conversationCapUsd),
      dailyCapUsd: stored('dailyCapUsd', this.config.budget.dailyCapUsd),
    };
  }

  /**
   * Applies a validated change. A field set by the environment is refused (422) and nothing is
   * written. `defaultModel` is checked by the caller (it must be an offered model).
   */
  update(change: UpdateSettingsRequest): UserSettings {
    const flat: Partial<Record<SettingField, unknown>> = {
      ...(change.agentName !== undefined ? { agentName: change.agentName } : {}),
      ...(change.yourName !== undefined ? { yourName: change.yourName || null } : {}),
      ...(change.defaultModel !== undefined ? { defaultModel: change.defaultModel } : {}),
      ...(change.webSearch !== undefined ? { webSearch: change.webSearch } : {}),
      ...(change.budget?.conversationCapUsd !== undefined
        ? { conversationCapUsd: change.budget.conversationCapUsd }
        : {}),
      ...(change.budget?.dailyCapUsd !== undefined
        ? { dailyCapUsd: change.budget.dailyCapUsd }
        : {}),
    };
    const fields = Object.keys(flat) as SettingField[];
    const locked = fields.filter((f) => this.fixed(f));
    if (locked.length)
      throw new Refused(
        `Set when Annex was started (by the environment), so it can't be changed here: ${locked.join(', ')}.`,
      );
    const before = this.values();
    this.db.transaction(() => {
      for (const f of fields) this.set(`user.${f}`, flat[f]);
    })();
    const after = this.values();
    const changed = (Object.keys(after) as (keyof UserSettings)[]).filter(
      (k) => after[k] !== before[k],
    );
    if (changed.length) for (const l of this.listeners) l(changed);
    return after;
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
