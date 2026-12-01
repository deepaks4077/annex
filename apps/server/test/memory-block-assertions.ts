import { expect } from 'bun:test';

type BlockTag = 'annex-memory' | 'annex-memory-changes';

/** Check an opening wrapper at a line or JSON string boundary and a closing wrapper anywhere.
 * Pi stores entries as JSON, so the opening line can end in an escaped newline on disk.
 */
export function expectNoMemoryBlock(text: string, tag: BlockTag): void {
  expect(text).not.toMatch(new RegExp(String.raw`(?:^|["\n]|\\n)<${tag}>(?=$|["\n]|\\n)`));
  expect(text).not.toContain(`</${tag}>`);
}
