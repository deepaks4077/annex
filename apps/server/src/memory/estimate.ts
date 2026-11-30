import { DEFAULT_MEMORY_LIMITS } from '@alexagent/protocol';

/** Estimate the model's tokens from Unicode code points. */
export function estimateTokens(
  text: string,
  charsPerToken = DEFAULT_MEMORY_LIMITS.charsPerToken,
): number {
  return Math.ceil(countCodePoints(text) / charsPerToken);
}

export function countCodePoints(text: string): number {
  let codePoints = 0;
  for (const _ of text) codePoints++;
  return codePoints;
}
