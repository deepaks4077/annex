/**
 * `bun run setup`: the steps, kept apart from the commands that run them so they can be tested.
 *
 * Each step says what it is, whether it's already done, what it downloads (what, how big, from
 * where) and how to do it. Setup checks every step first, shows the ones still to do with their
 * downloads, asks once, then runs only those, checking each one again afterwards. A step that is
 * still not done after running (for example a download that doesn't match its pinned fingerprint)
 * stops setup with a plain message.
 */

export type Download = { what: string; mb: number; from: string };

export type SetupStep = {
  id: string;
  /** Plain words, for the list ("smolvm 1.34.1, the program that runs Alex's computer"). */
  title: string;
  /** Done already? Throws a `SetupProblem` when it's there but wrong (damaged, not the pinned one). */
  done(): Promise<boolean>;
  /** What running it downloads (empty for local work). */
  downloads: Download[];
  /** About how long it takes, for the summary. */
  about?: string;
  run(): Promise<void>;
};

/** A problem the person can act on; the message says what to do. */
export class SetupProblem extends Error {}

export type SetupIO = {
  say(line: string): void;
  /** Asks yes/no; `true` when the answer is yes (or nobody can be asked and `--yes` was given). */
  confirm(question: string): Promise<boolean>;
};

export type SetupResult = { ran: string[]; skipped: string[]; cancelled?: boolean };

export function describeDownloads(downloads: Download[]): string[] {
  return downloads.map((d) => `  - ${d.what}: about ${String(d.mb)} MB from ${d.from}`);
}

/** Checks every step, says what's left, asks once, then runs only what's missing. */
export async function runSetup(steps: SetupStep[], io: SetupIO): Promise<SetupResult> {
  const todo: SetupStep[] = [];
  const skipped: string[] = [];
  for (const step of steps) {
    if (await step.done()) {
      io.say(`✓ ${step.title}: already done`);
      skipped.push(step.id);
    } else todo.push(step);
  }
  if (!todo.length) {
    io.say('Everything is ready. Start Annex with: bun run preview');
    return { ran: [], skipped };
  }
  const downloads = todo.flatMap((s) => s.downloads);
  io.say('');
  io.say('Setup will now:');
  for (const s of todo) io.say(`  • ${s.title}${s.about ? ` (${s.about})` : ''}`);
  if (downloads.length) {
    const total = downloads.reduce((n, d) => n + d.mb, 0);
    io.say('');
    io.say(`It downloads about ${String(total)} MB in all:`);
    for (const line of describeDownloads(downloads)) io.say(line);
    io.say('Every download is checked against its known fingerprint before it is used.');
  }
  io.say('');
  if (!(await io.confirm('Continue?'))) {
    io.say('Nothing was changed.');
    return { ran: [], skipped, cancelled: true };
  }
  const ran: string[] = [];
  for (const step of todo) {
    io.say('');
    io.say(`→ ${step.title}…`);
    await step.run();
    if (!(await step.done()))
      throw new SetupProblem(`${step.title}: still not ready after setup ran it.`);
    io.say(`✓ ${step.title}: done`);
    ran.push(step.id);
  }
  io.say('');
  io.say('Setup is finished. Start Annex with: bun run preview');
  return { ran, skipped };
}
