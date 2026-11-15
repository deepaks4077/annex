/** The only browser-spawning code. Imported only by the CLI, never by the server. */
import { spawn } from 'node:child_process';
import type { Config } from '../config.ts';
import { requestLaunchLink } from '../runtime/control.ts';

export function validLaunchUrl(value: string): boolean {
  // Exact loopback HTTP URL, no credentials, fragments, extra queries, or shell interpretation.
  if (
    !/^http:\/\/(127\.0\.0\.1|localhost):[0-9]+\/(api\/session)?\?launch=[A-Za-z0-9_-]{43}$/.test(
      value,
    )
  )
    return false;
  try {
    const port = Number(new URL(value).port);
    return port >= 1 && port <= 65535;
  } catch {
    return false;
  }
}

export async function openAlexAgent(
  config: Pick<Config, 'dataDir' | 'runtimeDir'>,
  printOnly = false,
  opts: { quiet?: boolean } = {},
): Promise<void> {
  const url = await requestLaunchLink(config);
  if (!validLaunchUrl(url)) throw new Error('Annex returned an invalid launch link.');
  // This intentional launcher output is the one place, besides startup, a link is shown.
  // `quiet` (bun run preview): the browser opens by itself, so the link isn't printed.
  if (!opts.quiet || printOnly || process.platform !== 'darwin') console.log(`Open Annex: ${url}`);
  if (printOnly || process.platform !== 'darwin') return;
  await new Promise<void>((resolve) => {
    const child = spawn('/usr/bin/open', [url], { stdio: 'ignore', shell: false });
    child.once('error', () => resolve());
    child.once('exit', () => resolve());
  });
}
