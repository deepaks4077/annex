import { posix } from 'node:path';
import { isShellConsumer, parseShell } from './shell-parse.ts';

/** Read shell words without running a shell, expanding variables, or touching the filesystem. */
export function shellWords(text: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (!quote && ch === '$' && text[i + 1] === "'") {
      quote = 'ansi';
      i++;
    } else if (quote === 'ansi' && ch === '\\') {
      const escape = /^(?:x([0-9a-f]{1,2})|u([0-9a-f]{1,4})|([0-7]{1,3})|(.))/i.exec(
        text.slice(i + 1),
      );
      if (escape) {
        word += escape[1]
          ? String.fromCodePoint(parseInt(escape[1], 16))
          : escape[2]
            ? String.fromCodePoint(parseInt(escape[2], 16))
            : escape[3]
              ? String.fromCodePoint(parseInt(escape[3], 8))
              : ({ n: '\n', r: '\r', t: '\t' }[escape[4] ?? ''] ?? escape[4] ?? '');
        i += escape[0].length;
      }
    } else if (ch === '\\' && quote !== "'") {
      const next = text[i + 1];
      if (next === '\n') i++;
      else if (next !== undefined && (quote !== '"' || /[\\$`"]/.test(next))) {
        word += next;
        i++;
      } else word += ch;
    } else if (quote) {
      if (ch === quote || (quote === 'ansi' && ch === "'")) quote = '';
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/[\s;|&()<>]/.test(ch)) {
      if (word) words.push(word);
      word = '';
    } else word += ch;
  }
  if (word) words.push(word);
  return words;
}

// Representative components of the existing Locked paths, used only for lexical glob matching.
// This does not expand globs against the person's disk or add a new forbidden location.
const components = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.config',
  'gcloud',
  '.netrc',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'keychain',
  'keychains',
  'library',
  'application support',
  'alexagent',
  'caches',
  'aart',
];

export function normalizedTargets(text: string, shell: boolean): string[] {
  // Parse before lexical glob matching: interpreter input is data, not shell words.
  // Keep the conservative old treatment when the small parser cannot read the command.
  const parsed = shell ? parseShell(text) : undefined;
  const words = shell
    ? parsed
      ? parsed.commands.flatMap((cmd) => [
          ...cmd.words,
          ...(cmd.redirects ?? []),
          ...(isShellConsumer(cmd.words) ? (cmd.inputs ?? []).flatMap(shellWords) : []),
        ])
      : shellWords(text)
    : [text];
  // Inspect nested command strings too (e.g. bash -c 'ls ...\ Support/...').
  if (shell) {
    let nested = words;
    for (let depth = 0; depth < 3; depth++) {
      nested = nested.flatMap(shellWords);
      words.push(...nested);
    }
  }
  const normalized = words.map((word) =>
    posix.normalize(
      word
        .toLowerCase()
        .replace(/\$\{home\}|\$home\b|^~[^/]*/g, '/users/user')
        .replace(/^\/users\/[^/]+/, '/users/user'),
    ),
  );
  const targets = [normalized.join(' ')];
  for (const word of normalized) {
    let variants = [''];
    for (const component of word.split('/')) {
      const globbed = /[*?[{]/.test(component);
      const specific = /[^*?]/.test(component);
      const next: string[] = [];
      for (const prefix of variants) {
        const sensitiveParent =
          /(?:^\/users\/user|\/library|\/application support|\/caches|\/\.config)$/.test(prefix);
        const matches =
          globbed && (specific || sensitiveParent)
            ? components.filter((name) => new Bun.Glob(component).match(name))
            : [];
        for (const part of [component, ...matches]) next.push(prefix ? `${prefix}/${part}` : part);
      }
      // Absolute paths retain their leading separator for the home-parent check.
      variants = next.slice(0, 256);
      if (component === '' && variants.length === 1) variants = ['/'];
      variants = variants.map((path) => path.replace(/\/{2,}/g, '/'));
    }
    targets.push(...variants);
  }
  return targets;
}
