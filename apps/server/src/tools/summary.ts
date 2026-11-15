/**
 * One line that says what a step does, for step cards and approval cards: the command for `bash`,
 * otherwise the tool and its file (e.g. `write /work/Receipts/summary.csv`).
 */
export function stepSummary(tool: string, args: unknown): string {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  if (typeof a.command === 'string') return a.command;
  if (tool === 'web_search' && typeof a.query === 'string') return a.query;
  if (typeof a.path === 'string')
    return typeof a.pages === 'string' && a.pages
      ? `${tool} ${a.path} (pages ${a.pages})`
      : `${tool} ${a.path}`;
  return `${tool} ${JSON.stringify(args ?? {})}`;
}
