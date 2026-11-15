/**
 * Named network lists the user can turn on for a worker (
 * `networkPresets`). The caller expands a preset into
 * `SandboxNeeds.network.allow`. Network stays off unless the user turns one on; these
 * are the only presets, and adding one is an owner decision.
 */
export const NETWORK_PRESETS = {
  /** Python and JavaScript package sites. */
  'package-downloads': ['pypi.org', 'files.pythonhosted.org', 'registry.npmjs.org'],
} as const satisfies Record<string, readonly string[]>;

export type NetworkPresetName = keyof typeof NETWORK_PRESETS;

/** The allowlist for a set of turned-on presets. */
export const allowFor = (presets: NetworkPresetName[]): string[] =>
  [...new Set(presets.flatMap((p) => NETWORK_PRESETS[p]))].sort();
