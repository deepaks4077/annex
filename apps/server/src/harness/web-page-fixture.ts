import { z } from 'zod';
import { defineHostTool, type HostToolResult } from '../tools/types.ts';

/** Register via overrides.hostTools in offline tests. The scripted command is "web-page". */
export function createWebPageFixture({ ok, text }: Pick<HostToolResult, 'ok' | 'text'>) {
  return defineHostTool({
    name: 'web_page',
    description: 'Read a fixture web page.',
    parameters: z.object({}),
    runsIn: 'none',
    replaySafe: true,
    content: 'web-page',
    summary: () => 'Read fixture web page',
    run: () => Promise.resolve({ ok, text, details: {} }),
  });
}
