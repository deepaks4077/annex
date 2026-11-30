/** Storage policy for full command output, shared by the real and fake sandboxes. */
export const TOOL_OUTPUT_CONFIG = {
  dir: '/var/lib/tool-output',
  // Keep this much command output. Any closing lines are appended after the cap.
  maxFileBytes: 5 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  saveTimeoutMs: 10_000,
} as const;

export const TOOL_OUTPUT_TEMP_AGE_MS = 60_000;
