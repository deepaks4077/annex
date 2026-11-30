/** Plain-language notices for the guards, shared by the real and fake managers. */
import type { SandboxNotice } from './contract.ts';

/** the next tool result after you press Reset computer. */
export const resetNotice = (): SandboxNotice => ({
  kind: 'reset',
  message:
    'The person reset your computer to a fresh start. Your files, including ~/shared, are gone.',
});

/** Update the duration in this message if unusedClearAfterMs changes. */
export const clearedNotice = (): SandboxNotice => ({
  kind: 'cleared',
  message: "Alex's computer was cleared after 3 days unused; ~/shared is empty.",
});

/** the health check failed twice in a row; the sandbox bar offers Reset computer. */
export const unresponsiveNotice = (problem?: string): SandboxNotice => ({
  kind: 'unresponsive',
  message: `Your computer isn't responding properly${problem ? ` (${problem})` : ''}. The person can reset it to a fresh start, which empties ~/shared.`,
});
