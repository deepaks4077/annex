/**
 * "Only looking" commands (Q1 (a)). A `bash` command counts as look-only only if
 * it is one plain command (no pipes, `;`, `&&`, redirects, `$(…)`, backticks, subshells or line breaks),
 * its program (and subcommand) is on the list, and it has no option known to write or run something.
 * Anything else may change files. Conservative on purpose: a wrong "may change" only costs a click.
 */

/** Q1 (a). Each entry is the exact leading words. */
export const LOOK_ONLY_COMMANDS: readonly (readonly string[])[] = [
  ['ls'],
  ['cat'],
  ['rg'],
  ['git', 'status'],
  ['git', 'diff'],
  ['git', 'log'],
];

/** Options that make a listed command write a file or run another program. */
const UNSAFE_OPTIONS = [/^--output(=|$)/, /^--pre(=|$)/, /^--ext-diff$/, /^-o$/];

const SHELL_SPECIAL = /[|;&<>$`()\\\n\r{}*?[\]~!#]/;

export function isLookOnly(command: string): boolean {
  if (SHELL_SPECIAL.test(command)) return false;
  if (/["']/.test(command)) return false; // keep word splitting obvious
  const words = command.trim().split(/\s+/);
  const match = LOOK_ONLY_COMMANDS.find((prefix) => prefix.every((w, i) => words[i] === w));
  if (!match) return false;
  return !words.slice(match.length).some((w) => UNSAFE_OPTIONS.some((re) => re.test(w)));
}
