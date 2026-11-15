/** The Preview version and source commit captured by Vite at build time. */
declare const __ALEXAGENT_COMMIT__: string;
export function versionLabel(version: string): string {
  const commit = typeof __ALEXAGENT_COMMIT__ === 'string' ? __ALEXAGENT_COMMIT__ : '';
  return `Annex Preview ${version}${commit ? ` (${commit})` : ''}`;
}
