/** What the model reads for a finished step: the output, then one plain line on how it ended. */
import type { ToolResult } from './types.ts';

const minutes = (ms: number) =>
  ms >= 60_000 ? `${String(Math.round(ms / 60_000))} min` : `${String(Math.round(ms / 1000))} s`;

export function resultText(result: ToolResult): string {
  const out = result.output.length ? result.output.replace(/\n?$/, '\n') : '';
  const notice = result.details.sandboxNotice
    ? `[Sandbox notice: ${result.details.sandboxNotice}]\n`
    : '';
  switch (result.status) {
    case 'ok':
    case 'failed':
      return `${notice}${out}[exit code ${String(result.exitCode)}]`;
    case 'timed-out':
      return `${notice}${out}[Stopped: the command ran longer than its time limit of ${minutes(result.details.timeoutMs ?? 0)}.]`;
    case 'stopped':
      return `${notice}${out}[Stopped before it finished.]`;
    case 'capacity':
    case 'error':
      return `${notice}${out}`.trimEnd();
  }
}
