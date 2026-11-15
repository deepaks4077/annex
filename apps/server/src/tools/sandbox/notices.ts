/** Plain-language notices for the guards, shared by the real and fake managers. */
import type { SandboxNotice } from './contract.ts';

/** the next tool result after you press Reset computer. */
export const resetNotice = (): SandboxNotice => ({
  kind: 'reset',
  message:
    'The person reset your computer to a fresh start. Files in /work are kept; anything else you installed or made (your home folder, /tmp) is gone.',
});

/** the health check failed twice in a row; the sandbox bar offers Reset computer. */
export const unresponsiveNotice = (problem?: string): SandboxNotice => ({
  kind: 'unresponsive',
  message: `Your computer isn't responding properly${problem ? ` (${problem})` : ''}. The person can reset it to a fresh start; files in /work would be kept.`,
});
