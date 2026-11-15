/**
 * Spending limits (CS4, Q1, Q2): $2 per conversation and $5 per day by
 * default, counted from Pi's usage (`cost.total`, the billed cost when OpenRouter reports it).
 *
 * - Before a message is accepted: refused if the conversation or today is already at or over its limit.
 * - While an answer runs: it may go on until 120% of a limit (the hard ceiling), then it's stopped.
 */
import type { BudgetTotals } from '@alexagent/protocol';
import type { SqlDatabase } from '../runtime/sqlite.ts';

export type BudgetLimits = {
  conversationCapUsd: number;
  dailyCapUsd: number;
  hardCeilingPct: number;
};

export class BudgetExceeded extends Error {
  readonly totals: BudgetTotals;
  constructor(totals: BudgetTotals) {
    super(budgetMessage(totals));
    this.totals = totals;
  }
}

const usd = (n: number) => `$${n.toFixed(n < 0.1 && n > 0 ? 4 : 2)}`;

/** The plain reason shown when a message is refused. */
export function budgetMessage(t: BudgetTotals): string {
  return t.limit === 'conversation'
    ? `This conversation has reached its spending limit: ${usd(t.spentUsd)} of ${usd(t.conversationCapUsd)}. Start a new conversation, or raise the limit.`
    : `Today's spending limit is reached: ${usd(t.todayUsd)} of ${usd(t.dailyCapUsd)}. It resets at midnight, or you can raise the limit.`;
}

export function migrateBudget(db: SqlDatabase): void {
  db.run(`CREATE TABLE IF NOT EXISTS daily_spend (day TEXT PRIMARY KEY, usd REAL NOT NULL)`);
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(conversations)').all();
  if (!columns.some((c) => c.name === 'spent_usd'))
    db.run('ALTER TABLE conversations ADD COLUMN spent_usd REAL NOT NULL DEFAULT 0');
}

/** Today as a local date, e.g. 2026-11-12 (the daily limit resets at local midnight). */
export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export class Budget {
  private readonly db: SqlDatabase;
  private readonly limitsOf: () => BudgetLimits;
  private readonly now: () => Date;

  /** `limits` may be a function, so a change in Settings applies to the next check. */
  constructor(deps: {
    db: SqlDatabase;
    limits: BudgetLimits | (() => BudgetLimits);
    now?: () => Date;
  }) {
    this.db = deps.db;
    const limits = deps.limits;
    this.limitsOf = typeof limits === 'function' ? limits : () => limits;
    this.now = deps.now ?? (() => new Date());
  }

  get limits(): BudgetLimits {
    return this.limitsOf();
  }

  spentOf(id: string): number {
    return (
      this.db
        .query<{ spent_usd: number }, [string]>('SELECT spent_usd FROM conversations WHERE id = ?')
        .get(id)?.spent_usd ?? 0
    );
  }

  today(): number {
    return (
      this.db
        .query<{ usd: number }, [string]>('SELECT usd FROM daily_spend WHERE day = ?')
        .get(localDay(this.now()))?.usd ?? 0
    );
  }

  private totals(id: string, limit: BudgetTotals['limit']): BudgetTotals {
    return {
      limit,
      spentUsd: this.spentOf(id),
      conversationCapUsd: this.limits.conversationCapUsd,
      todayUsd: this.today(),
      dailyCapUsd: this.limits.dailyCapUsd,
    };
  }

  /** Before a message is accepted: at or over a limit → refused (CS4). */
  check(id: string): void {
    if (this.spentOf(id) >= this.limits.conversationCapUsd)
      throw new BudgetExceeded(this.totals(id, 'conversation'));
    if (this.today() >= this.limits.dailyCapUsd) throw new BudgetExceeded(this.totals(id, 'daily'));
  }

  /**
   * Records the conversation's total cost as Pi now counts it. Only the increase is added to today,
   * so calling it again with the same total changes nothing. Returns whether the answer must stop.
   */
  record(id: string, totalUsd: number): { spentUsd: number; overCeiling: boolean } {
    const spentUsd = this.db.transaction(() => {
      const before = this.spentOf(id);
      if (!(totalUsd > before)) return before;
      this.db.query('UPDATE conversations SET spent_usd = ? WHERE id = ?').run(totalUsd, id);
      this.db
        .query(
          `INSERT INTO daily_spend (day, usd) VALUES (?, ?)
           ON CONFLICT (day) DO UPDATE SET usd = usd + excluded.usd`,
        )
        .run(localDay(this.now()), totalUsd - before);
      return totalUsd;
    })();
    const ceiling = this.limits.hardCeilingPct / 100;
    const overCeiling =
      spentUsd > this.limits.conversationCapUsd * ceiling ||
      this.today() > this.limits.dailyCapUsd * ceiling;
    return { spentUsd, overCeiling };
  }
}
