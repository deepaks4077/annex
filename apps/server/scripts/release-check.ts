/**
 * What goes into the local `release` branch, and the checks on it. Kept apart from the git commands
 * (release-branch.ts) so it can be tested.
 *
 * - Private files never go: the design docs, mock-ups, and local or tool files.
 * - Secrets: anything shaped like a real key or private key fails the release, except the made-up
 *   test keys (they say FAKE, TEST or made-up).
 * - Personal details: the terms come from this Mac at run time (git's user name and email, the Mac
 *   user name, the home folder, the computer's name) plus an optional private list kept outside the
 *   repository. They're never written into the code. Findings are reported as counts and paths only.
 * - Design-doc references in code comments (a doc name, a § number, an ADR number) are removed in the
 *   copy; references outside comments are reported.
 */

/** The shared repository people clone; mask this full URL, never its owner's name. */
export const PUBLIC_REPOSITORY_URL = 'https://github.com/deepaks4077/annex';

/** The README's contact line, public by the maintainer's choice; only this exact sentence passes. */
export const PUBLIC_CONTACT_LINE =
  'Annex is a project from [Deepak Sharma](https://www.dsharma.me).';

// ---------- P3: public commit identity ----------

/** A GitHub privacy address, copied from GitHub > Settings > Emails. */
export function isGitHubNoreplyEmail(email: string): boolean {
  return /^[^\s<>@]+@users\.noreply\.github\.com$/i.test(email);
}

export function checkReleaseIdentity(authorEmail: string, committerEmail: string): void {
  if (!isGitHubNoreplyEmail(authorEmail) || !isGitHubNoreplyEmail(committerEmail))
    throw new Error(
      'Release author and committer must use a GitHub noreply email. Find it in GitHub > Settings > Emails.',
    );
}

/** Folders and files that stay private. */
export const PRIVATE_PREFIXES = [
  'docs/',
  'mockups/',
  '.claude/',
  '.data/',
  '.build/',
  '.vscode/',
  '.idea/',
  '.orca/',
] as const;

export function isPrivatePath(path: string): boolean {
  if (PRIVATE_PREFIXES.some((p) => path.startsWith(p))) return true;
  const name = path.split('/').pop() ?? '';
  return (
    /\.sqlite(-wal|-shm)?$/.test(name) ||
    /^pnpm-.*\.yaml$/.test(name) ||
    name === '.DS_Store' ||
    name === 'CLAUDE.md' ||
    name === 'AGENTS.md' ||
    name.endsWith('.lock.pid')
  );
}

// ---------- P1: secrets ----------

const SECRET_PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: 'OpenRouter key', re: /sk-or-v1-[A-Za-z0-9-]{20,}/g },
  { kind: 'Anthropic key', re: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: 'OpenAI-style key', re: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/g },
  { kind: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { kind: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'Slack token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  {
    kind: 'key in an assignment',
    re: /\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*['"][A-Za-z0-9_+/=-]{32,}['"]/gi,
  },
];

/** Made-up test keys say so, or are plainly not random (an alphabet run, words joined by dashes). */
const MADE_UP = /FAKE|TEST|made-up|example|x{8,}|0{8,}|abcdef|012345|\$\{/i;
const WORDY = /(?:-[a-z]{4,}){2,}/;

export type SecretFinding = { path: string; line: number; kind: string };

export function scanSecrets(path: string, text: string): SecretFinding[] {
  const found: SecretFinding[] = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    for (const { kind, re } of SECRET_PATTERNS) {
      for (const m of line.matchAll(re)) {
        if (MADE_UP.test(m[0]) || MADE_UP.test(line) || WORDY.test(m[0])) continue;
        found.push({ path, line: i + 1, kind });
      }
    }
  });
  return found;
}

// ---------- P2: personal details ----------

/** Terms to look for: whole values plus their longer words (a first name, a surname). */
export function personalTerms(values: (string | undefined)[]): string[] {
  const terms = new Set<string>();
  for (const raw of values) {
    const v = raw?.trim();
    if (!v || v.length < 3) continue;
    terms.add(v.toLowerCase());
    for (const word of v.split(/[\s@._/-]+/))
      if (word.length >= 4 && !COMMON_WORDS.has(word.toLowerCase())) terms.add(word.toLowerCase());
  }
  return [...terms];
}

/** Words that are in every email address or path and would only be noise. */
const COMMON_WORDS = new Set([
  'gmail',
  'icloud',
  'outlook',
  'hotmail',
  'yahoo',
  'proton',
  'protonmail',
  'users',
  'home',
  'local',
  'macbook',
  'users',
  'github',
  'noreply',
  'users.noreply',
  'mail',
  'library',
  'mini',
  'test',
  'example',
  'studio',
  'imac',
  'macbook-pro',
]);

export type PersonalFinding = { path: string; count: number };

/** Mask exact public strings first; report only counts from the case-insensitive private scan. */
export function scanPersonal(
  path: string,
  text: string,
  terms: string[],
  publicStrings: readonly string[] = [],
): PersonalFinding | null {
  // Keep a separator so masking cannot join private fragments on either side into a new match.
  // Callers supply complete public refs/addresses, never their owner names or individual words.
  let masked = text;
  for (const value of publicStrings) {
    if (value) masked = masked.replaceAll(value, '\0');
  }
  const lower = masked.toLowerCase();
  let count = 0;
  for (const t of terms) {
    let at = lower.indexOf(t);
    while (at !== -1) {
      count++;
      at = lower.indexOf(t, at + t.length);
    }
  }
  return count ? { path, count } : null;
}

// ---------- P8: design-doc references ----------

const CODE_FILE = /\.(ts|tsx|js|mjs|cjs|css)$/;
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*|\{\/\*)/;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** One reference: an optional path, a doc name, then any § numbers ("", ", "). */
function refPattern(docNames: string[]): RegExp {
  const names = docNames.map(escape).join('|');
  const section = String.raw`§\s?[0-9][0-9.]*[a-z]?(?:\s?(?:–|-|to)\s?§?[0-9][0-9.]*)?`;
  const sections = String.raw`(?:\s*${section}(?:\s*(?:,|and)\s*${section})*(?:\s*point\s[0-9]+)?)?`;
  const doc = String.raw`\x60?(?:\.\.\/)*(?:docs\/)?(?:adr\/)?(?:${names})\x60?(?:'s|’s)?`;
  return new RegExp(
    String.raw`${doc}(?:\x60)?${sections}|ADR\s[0-9]{4}|\bmock-?ups?\/[\w/.-]+|mock-up\s\S+\.html|${section}(?:'s|’s)?`,
    'g',
  );
}

/** Tidies what removing a reference leaves behind: empty brackets, stray separators, double spaces. */
function tidy(line: string): string {
  const indent = /^\s*/.exec(line)?.[0] ?? '';
  let body = line.slice(indent.length);
  for (let i = 0; i < 3; i++) {
    body = body
      .replace(/\(\s*(?:[;,:]\s*)*\)/g, '')
      .replace(/\(\s*[;,:]\s*/g, '(')
      .replace(/\s*[;,]\s*\)/g, ')')
      .replace(/\(\s*(?:results\s+)?(?:see|from|in|per|and|also)\s*\)/gi, '')
      .replace(/ {2,}/g, ' ')
      .replace(/\s+([,.;:)])/g, '$1')
      .replace(/([(])\s+/g, '$1')
      .replace(/\s+$/, '')
      // A reference that opened the comment leaves "//: text" or "*. Text".
      .replace(/^(\/\/|\/\*\*?|\*|\{\/\*)\s*[:;,.]+\s*/, '$1 ');
  }
  return indent + body;
}

export type DocRefResult = { text: string; changedLines: number; leftLines: number };

/** Removes doc references from comment lines of code files; counts the ones left elsewhere. */
export function stripDocRefs(path: string, text: string, docNames: string[]): DocRefResult {
  if (!docNames.length) return { text, changedLines: 0, leftLines: 0 };
  const re = refPattern(docNames);
  const code = CODE_FILE.test(path);
  let changedLines = 0;
  let leftLines = 0;
  const lines = text.split('\n').map((line) => {
    re.lastIndex = 0;
    if (!re.test(line)) return line;
    re.lastIndex = 0;
    if (!code) {
      leftLines++;
      return line;
    }
    if (!COMMENT_LINE.test(line)) {
      // A comment at the end of a line of code, if it's plainly outside any string.
      const at = line.indexOf(' // ');
      const before = at >= 0 ? line.slice(0, at) : '';
      const quotes = (before.match(/['"\x60]/g) ?? []).length;
      if (at < 0 || quotes % 2 !== 0 || !re.test(line.slice(at))) {
        leftLines++;
        return line;
      }
      re.lastIndex = 0;
      const comment = tidy(`// ${line.slice(at + 4).replace(re, '')}`).trim();
      changedLines++;
      return comment === '//' ? before : `${before} ${comment}`;
    }
    const out = tidy(line.replace(re, ''));
    if (out !== line) changedLines++;
    return out;
  });
  return { text: lines.join('\n'), changedLines, leftLines };
}

// ---------- P9: commit messages in the shared history ----------

/** Lines that stay private: co-author and sign-off trailers, and tool footers (owner, 2026-11-29). */
const DROPPED_MESSAGE_LINE = /^\s*(?:co-authored-by|signed-off-by)\s*:|generated with \[?claude/i;

/** "Merge branch 'x': summary", "Merge x: summary", "Merge x + y: summary": keep the summary. */
const MERGE_SUMMARY =
  /^Merge (?:branch )?(?:'[^']*'|[^\s:'+]+(?:\s*\+\s*[^\s:'+]+)*)(?: into \S+)?:\s+(\S.*)$/;
/** "Merge branch 'x'" with no summary: "Merge x". */
const MERGE_BARE = /^Merge (?:branch )?'([^']+)'(?: into \S+)?$/;

/** Removes design-doc references from ordinary text, such as a commit message line. */
export function stripDocRefsFromText(text: string, docNames: string[]): string {
  if (!docNames.length) return text;
  const re = refPattern(docNames);
  return text
    .split('\n')
    .map((line) => {
      re.lastIndex = 0;
      if (!re.test(line)) return line;
      re.lastIndex = 0;
      return tidy(line.replace(re, '')).trim();
    })
    .join('\n');
}

/**
 * The message a commit gets in the shared history: merge summaries without the branch name, no
 * trailers or tool footers, no design-doc references, and tidy blank lines.
 */
export function publicMessage(raw: string, docNames: string[]): string {
  const lines = raw
    .replace(/\r/g, '')
    .split('\n')
    .filter((l) => !DROPPED_MESSAGE_LINE.test(l));
  let subject = (lines.shift() ?? '').trim();
  const summary = MERGE_SUMMARY.exec(subject);
  const bare = MERGE_BARE.exec(subject);
  if (summary?.[1]) subject = summary[1].charAt(0).toUpperCase() + summary[1].slice(1);
  else if (bare?.[1]) subject = `Merge ${bare[1]}`;
  subject = stripDocRefsFromText(subject, docNames).trim();
  const body = stripDocRefsFromText(lines.join('\n'), docNames)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return body ? `${subject || 'Update'}\n\n${body}` : subject || 'Update';
}

/**
 * Optional rewordings, one per line: `<mvp commit id, 7+ characters> <new message>`. Lines starting
 * with # are notes. Kept outside the repository's files (`<git folder>/info/release-messages`).
 */
export function parseMessageOverrides(text: string): { prefix: string; message: string }[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const m = /^([0-9a-f]{7,40})\s+(\S.*)$/i.exec(l);
      if (!m?.[1] || !m[2]) throw new Error(`release-messages: can't read the line "${l}"`);
      return { prefix: m[1].toLowerCase(), message: m[2] };
    });
}
