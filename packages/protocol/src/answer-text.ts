/** Text helpers shared by answer rendering and server-generated sidebar previews; no wire changes. */
export function outsideCode(text: string, transform: (text: string) => string): string {
  // Keep fenced/indented blocks and exact-length backtick spans byte-for-byte, including
  // unfinished fences/spans while streaming. Fence prefixes also cover lists and blockquotes.
  const protectedCode =
    /(^[ \t]*(?:>[ \t]*)*(?:[-+*] |\d+\. )?(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*(?:>[ \t]*)*\2[~`]*[ \t]*(?:\n|$)|(?![\s\S])))|(^ {4}[^\n]*(?:\n|$))|(`+)([\s\S]*?)(\4(?!`)|(?![\s\S]))/gm;
  let result = '';
  let start = 0;
  for (const match of text.matchAll(protectedCode)) {
    result += transform(text.slice(start, match.index)) + match[0];
    start = match.index + match[0].length;
  }
  return result + transform(text.slice(start));
}

export function normalizeMathDelimiters(text: string): string {
  return outsideCode(text, (part) =>
    part.replace(
      /(?<!\\)\\\(([\s\S]*?)(?<!\\)\\\)|(?<!\\)\\\[([\s\S]*?)(?<!\\)\\\]/g,
      (_, inline: string | undefined, display: string | undefined) =>
        display === undefined ? `$$${inline ?? ''}$$` : `\n\n$$\n${display}\n$$\n\n`,
    ),
  );
}

/** Replace equations before truncating so previews never expose a fragment of LaTeX. */
export function answerPlainText(text: string): string {
  return outsideCode(text, (part) =>
    normalizeMathDelimiters(part).replace(/(?<!\\)\$\$[\s\S]*?(?:\$\$|$)/g, '[maths]'),
  )
    .replace(/^\s*(`{3,}|~{3,})[^\n]*$/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '[image: $1]')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/^\s*\[[^\]]+\]:\s+.*$/gm, '')
    .replace(/<[^>]*>/g, '')
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, '')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-+*]\s+|\d+[.)]\s+|[-=]{3,}\s*$)/gm, '')
    .replace(/\[[ xX]\]\s*/g, '')
    .replace(/(?<![\p{L}\p{N}])(_{1,2})(?=\S)([\s\S]*?\S)\1(?![\p{L}\p{N}])/gu, '$2')
    .replace(/([*~`])\1*/g, '')
    .replace(/\|/g, ' ')
    .replace(/\\([\\`*{}[\]()#+.!_$>~-])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
