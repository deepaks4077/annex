import type { InstructionsInput } from '../src/harness/instructions.ts';

/** The real Balanced state, injected until conversation network settings have a UI/storage. */
export const networkOn = (): Pick<InstructionsInput, 'folders' | 'network'> => ({
  folders: [],
  network: { presets: [{ name: 'test-sites', domains: ['example.com'] }] },
});
