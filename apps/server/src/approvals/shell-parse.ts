/**
 * A small shell parser for the Locked list: it finds the commands a `bash`
 * step would run, without running a shell, expanding anything or touching the filesystem.
 *
 * - Each command in a sequence (`;`, `&&`, `||`, `&`, line breaks), pipeline, subshell, `{ … }`
 *   group, `$(…)`, backticks and `<(…)` is found, and so is each command inside a literal
 *   `bash -c` / `sh -c` string or an `eval`.
 * - Quoted text is data, not a command (`echo "rm -rf /"`). So are non-shell input bodies and comments.
 * - Scripts (`python -c`, script files) aren't looked into: layer 1, the ordinary user, stops those.
 * - Anything it can't read (an unclosed quote or bracket) returns `undefined`, and the caller lets
 *   the command through: this list gives clear messages; it isn't the protection.
 */

export interface ShellCommand {
  /** The words, quotes removed, variables left as written (`$HOME`). */
  words: string[];
  /** Files written by `>`, `>>`, `&>`, `>|` and the like. */
  writes: string[];
  /** Set when the command ends with `&` (runs in the background). */
  background: boolean;
  /** Redirection paths, including reads, for lexical Locked path matching. */
  redirects?: string[];
  /** Literal here-document and here-string input, separate from shell words. */
  inputs?: string[];
}

export interface FunctionDef {
  name: string;
  body: ParsedShell;
  /** The body has a `|` or a `&` that isn't `&&`. */
  forks: boolean;
}

export interface ParsedShell {
  commands: ShellCommand[];
  functions: FunctionDef[];
}

type Token =
  | { t: 'word'; v: string; quoted: boolean; subs: string[] }
  | { t: 'input'; v: string }
  | { t: 'op'; v: string }
  | { t: 'redir'; v: string };

class ParseError extends Error {}

const SHELLS = new Set(['bash', 'sh', 'dash', 'zsh', 'ksh', 'ash', 'busybox']);
const MAX_DEPTH = 4;

/** Programs that interpret literal input as shell source. */
export function isShellConsumer(words: string[]): boolean {
  const prog = programName(unwrap(words)[0] ?? '');
  return SHELLS.has(prog) || prog === 'eval' || prog === 'source' || prog === '.';
}

/** Every command `text` would run, or `undefined` if it can't be read. */
export function parseShell(text: string): ParsedShell | undefined {
  try {
    return parseList(text, 0);
  } catch (error) {
    if (error instanceof ParseError) return undefined;
    throw error;
  }
}

function parseList(text: string, depth: number): ParsedShell {
  const out: ParsedShell = { commands: [], functions: [] };
  if (depth > MAX_DEPTH) return out;
  const tokens = tokenize(text, depth, out);
  splitCommands(tokens, depth, out);
  return out;
}

/** Splits tokens into simple commands; finds function definitions and nested shells. */
function splitCommands(tokens: Token[], depth: number, out: ParsedShell): void {
  let cur: ShellCommand = { words: [], writes: [], background: false };
  const flush = (background = false) => {
    if (cur.words.length || cur.redirects?.length) {
      cur.background = background;
      out.commands.push(cur);
      nested(cur, depth, out);
    }
    cur = { words: [], writes: [], background: false };
  };
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.t === 'op') {
      flush(tok.v === '&');
      continue;
    }
    if (tok.t === 'input') {
      (cur.inputs ??= []).push(tok.v);
      continue;
    }
    if (tok.t === 'redir') {
      const target = tokens[i + 1];
      if (target?.t === 'word') {
        if (tok.v.endsWith('<<<')) {
          (cur.inputs ??= []).push(target.v);
          i++;
          continue;
        }
        (cur.redirects ??= []).push(target.v);
        if (/>/.test(tok.v) && !/^\d*>&\d*-?$/.test(`${tok.v}${target.v}`))
          cur.writes.push(target.v);
        i++;
      }
      continue;
    }
    // A function definition: `name() { body }` or `function name { body }`.
    const def = functionAt(tokens, i, cur.words.length === 0);
    if (def) {
      out.functions.push({
        name: def.name,
        body: def.body,
        forks: def.forks,
      });
      out.commands.push(...def.body.commands);
      out.functions.push(...def.body.functions);
      i = def.end;
      continue;
    }
    // `{` and `}` are grouping words at a command's start; `(`/`)` are ops already.
    if (!tok.quoted && cur.words.length === 0 && (tok.v === '{' || tok.v === '}')) continue;
    if (!tok.quoted && tok.v === '}' && cur.words.length > 0) {
      flush();
      continue;
    }
    cur.words.push(tok.v);
  }
  flush();
}

function functionAt(
  tokens: Token[],
  i: number,
  atStart: boolean,
): { name: string; body: ParsedShell; forks: boolean; end: number } | undefined {
  if (!atStart) return undefined;
  const tok = tokens[i];
  if (tok?.t !== 'word' || tok.quoted) return undefined;
  let name: string | undefined;
  let j: number;
  if (tok.v === 'function' && tokens[i + 1]?.t === 'word') {
    name = (tokens[i + 1] as { v: string }).v.replace(/\(\)$/, '');
    j = i + 2;
    if (tokens[j]?.t === 'op' && (tokens[j] as { v: string }).v === '(') j += 2;
  } else if (tok.v.endsWith('()') && tok.v.length > 2) {
    name = tok.v.slice(0, -2);
    j = i + 1;
  } else if (
    tokens[i + 1]?.t === 'op' &&
    (tokens[i + 1] as { v: string }).v === '(' &&
    tokens[i + 2]?.t === 'op' &&
    (tokens[i + 2] as { v: string }).v === ')'
  ) {
    name = tok.v;
    j = i + 3;
  } else return undefined;
  while (tokens[j]?.t === 'op' && (tokens[j] as { v: string }).v === '\n') j++;
  const open = tokens[j];
  if (open?.t !== 'word' || open.quoted || open.v !== '{') return undefined;
  // The body runs to the matching `}`.
  let level = 1;
  let k = j + 1;
  for (; k < tokens.length; k++) {
    const t = tokens[k];
    if (t?.t !== 'word' || t.quoted) continue;
    if (t.v === '{') level++;
    if (t.v === '}' && --level === 0) break;
  }
  const bodyTokens = tokens.slice(j + 1, k);
  const body: ParsedShell = { commands: [], functions: [] };
  splitCommands(bodyTokens, 0, body);
  const forks = bodyTokens.some(
    (t) => t.t === 'op' && (t.v === '|' || t.v === '&' || t.v === '|&'),
  );
  return { name, body, forks, end: k };
}

/** `bash -c '…'`, `sh -lc '…'`, `eval …`: the string is parsed as commands too. */
function nested(cmd: ShellCommand, depth: number, out: ParsedShell): void {
  if (isShellConsumer(cmd.words)) {
    for (const input of cmd.inputs ?? []) {
      const sub = parseList(input, depth + 1);
      out.commands.push(...sub.commands);
      out.functions.push(...sub.functions);
    }
  }
  const words = unwrap(cmd.words);
  const prog = programName(words[0] ?? '');
  let inner: string | undefined;
  if (prog === 'eval') inner = words.slice(1).join(' ');
  else if (SHELLS.has(prog)) {
    for (let i = 1; i < words.length; i++) {
      const w = words[i] ?? '';
      if (w === '--') break;
      if (/^-[a-z]*c[a-z]*$/i.test(w)) {
        inner = words[i + 1];
        break;
      }
      if (!w.startsWith('-') && !w.startsWith('+')) break; // a script file: not scanned
      if (w === '-o' || w === '+o') i++;
    }
  }
  if (inner === undefined) return;
  const sub = parseList(inner, depth + 1);
  out.commands.push(...sub.commands);
  out.functions.push(...sub.functions);
}

/** The program's own name: `/bin/rm` → `rm`, lower-cased. */
export function programName(word: string): string {
  return (word.split('/').pop() ?? word).toLowerCase();
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/**
 * Drops what runs before the real program: variable assignments and wrappers like `env -i`,
 * `nohup`, `nice -n 5`, `timeout 10`, `command`, `exec`, `time`, `setsid`, `xargs`.
 */
export function unwrap(words: string[]): string[] {
  let w = words;
  for (let guard = 0; guard < 16 && w.length; guard++) {
    const first = w[0] ?? '';
    if (ASSIGNMENT.test(first)) {
      w = w.slice(1);
      continue;
    }
    const prog = programName(first);
    let i = 1;
    switch (prog) {
      // Reserved words that start a command list: `if rm …`, `then rm …`, `! rm …`.
      case 'if':
      case 'then':
      case 'elif':
      case 'else':
      case 'do':
      case 'while':
      case 'until':
      case '!':
        break;
      case 'command':
      case 'builtin':
      case 'exec':
      case 'nohup':
      case 'time':
      case 'setsid':
      case 'stdbuf':
      case 'ionice':
        while (w[i]?.startsWith('-')) i++;
        break;
      case 'nice':
        while (w[i]?.startsWith('-')) i += w[i] === '-n' ? 2 : 1;
        break;
      case 'env':
        while (i < w.length && (w[i]?.startsWith('-') || ASSIGNMENT.test(w[i] ?? '')))
          i += w[i] === '-u' || w[i] === '-C' || w[i] === '-S' ? 2 : 1;
        break;
      case 'timeout':
        while (w[i]?.startsWith('-')) i += w[i] === '-s' || w[i] === '-k' ? 2 : 1;
        i++; // the duration
        break;
      case 'xargs':
        while (w[i]?.startsWith('-')) i += /^-[aEdeIiLlnPs]$/.test(w[i] ?? '') ? 2 : 1;
        break;
      default:
        return w;
    }
    w = w.slice(i);
  }
  return w;
}

/**
 * Words and operators. `$(…)`, backticks and `<(…)` inside a word are parsed at once (their
 * commands go to `out`); the word keeps the text. Here-documents and comments are skipped.
 */
function tokenize(text: string, depth: number, out: ParsedShell): Token[] {
  const tokens: Token[] = [];
  const heredocs: {
    delim: string;
    strip: boolean;
    expand: boolean;
    token: { t: 'input'; v: string };
  }[] = [];
  let word = '';
  let inWord = false;
  let quoted = false;
  let subs: string[] = [];
  const push = () => {
    if (inWord) tokens.push({ t: 'word', v: word, quoted, subs });
    word = '';
    inWord = false;
    quoted = false;
    subs = [];
  };
  const op = (v: string) => {
    push();
    tokens.push({ t: 'op', v });
  };
  const runSub = (inner: string) => {
    const sub = parseList(inner, depth + 1);
    out.commands.push(...sub.commands);
    out.functions.push(...sub.functions);
  };
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i] ?? '';
    // Here-documents start after the line that announced them.
    if (ch === '\n') {
      op('\n');
      i++;
      for (const h of heredocs.splice(0)) {
        for (;;) {
          if (i >= n) break;
          const end = text.indexOf('\n', i);
          const line = text.slice(i, end === -1 ? n : end);
          i = end === -1 ? n : end + 1;
          const content = h.strip ? line.replace(/^\t+/, '') : line;
          if (content === h.delim) break;
          h.token.v += `${content}\n`;
        }
        // An unquoted delimiter permits shell substitutions even for non-shell consumers.
        // Quotes in the body are literal data and do not suppress these substitutions.
        if (h.expand) {
          const body = h.token.v;
          for (let j = 0; j < body.length; j++) {
            if (body[j] === '\\') {
              j++;
            } else if (body[j] === '$' && body[j + 1] === '(' && body[j + 2] !== '(') {
              const end = closing(body, j + 2);
              runSub(body.slice(j + 2, end));
              j = end;
            } else if (body[j] === '`') {
              const end = body.indexOf('`', j + 1);
              if (end === -1) throw new ParseError('unclosed backtick');
              runSub(body.slice(j + 1, end));
              j = end;
            }
          }
        }
      }
      continue;
    }
    if (ch === '\\') {
      if (text[i + 1] === '\n') {
        i += 2;
        continue;
      }
      word += text[i + 1] ?? '';
      inWord = true;
      i += 2;
      continue;
    }
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) throw new ParseError('unclosed quote');
      word += text.slice(i + 1, end);
      inWord = true;
      quoted = true;
      i = end + 1;
      continue;
    }
    if (ch === '$' && text[i + 1] === "'") {
      const { value, end } = ansiQuoted(text, i + 2);
      word += value;
      inWord = true;
      quoted = true;
      i = end;
      continue;
    }
    if (ch === '"') {
      i++;
      for (;;) {
        if (i >= n) throw new ParseError('unclosed quote');
        const c = text[i] ?? '';
        if (c === '"') {
          i++;
          break;
        }
        if (c === '\\' && i + 1 < n) {
          const next = text[i + 1] ?? '';
          word += /[\\$`"\n]/.test(next) ? (next === '\n' ? '' : next) : `\\${next}`;
          i += 2;
          continue;
        }
        if (c === '$' && text[i + 1] === '(' && text[i + 2] !== '(') {
          const end = closing(text, i + 2);
          runSub(text.slice(i + 2, end));
          subs.push(text.slice(i + 2, end));
          word += text.slice(i, end + 1);
          i = end + 1;
          continue;
        }
        if (c === '`') {
          const end = text.indexOf('`', i + 1);
          if (end === -1) throw new ParseError('unclosed backtick');
          runSub(text.slice(i + 1, end));
          word += text.slice(i, end + 1);
          i = end + 1;
          continue;
        }
        word += c;
        i++;
      }
      inWord = true;
      quoted = true;
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') {
      if (text[i + 2] === '(') {
        // $(( arithmetic )): data
        const end = closing(text, i + 2);
        word += text.slice(i, end + 2);
        inWord = true;
        i = end + 2;
        continue;
      }
      const end = closing(text, i + 2);
      runSub(text.slice(i + 2, end));
      subs.push(text.slice(i + 2, end));
      word += text.slice(i, end + 1);
      inWord = true;
      i = end + 1;
      continue;
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end === -1) throw new ParseError('unclosed backtick');
      runSub(text.slice(i + 1, end));
      word += text.slice(i, end + 1);
      inWord = true;
      i = end + 1;
      continue;
    }
    if ((ch === '<' || ch === '>') && text[i + 1] === '(') {
      const end = closing(text, i + 2);
      runSub(text.slice(i + 2, end));
      word += text.slice(i, end + 1);
      inWord = true;
      i = end + 1;
      continue;
    }
    if (ch === '#' && !inWord) {
      const end = text.indexOf('\n', i);
      i = end === -1 ? n : end;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      push();
      i++;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      const two = text.slice(i, i + 2);
      if (two === '&&' || two === '||' || two === ';;' || two === '|&') {
        op(two);
        i += 2;
      } else if (two === '&>') {
        push();
        const three = text.slice(i, i + 3);
        tokens.push({ t: 'redir', v: three === '&>>' ? '&>>' : '&>' });
        i += three === '&>>' ? 3 : 2;
      } else {
        op(ch);
        i++;
      }
      continue;
    }
    if (ch === '<' || ch === '>') {
      // A redirection; a leading fd number (`2>`) belongs to it.
      const fd = /^\d+$/.test(word) && inWord && !quoted ? word : '';
      if (fd) {
        word = '';
        inWord = false;
      } else push();
      const m = /^(<<<|<<-|<<|<>|<&|>>|>&|>\||<|>)/.exec(text.slice(i));
      const r = m?.[1] ?? ch;
      i += r.length;
      if (r === '<<' || r === '<<-') {
        // Here-document delimiter (its quotes don't matter here).
        while (text[i] === ' ' || text[i] === '\t') i++;
        const dm = /^(?:'[^']*'|"[^"]*"|\\.|[^\s;&|<>()'"])+/.exec(text.slice(i));
        if (!dm) throw new ParseError('bad here-document');
        const token = { t: 'input' as const, v: '' };
        tokens.push(token);
        heredocs.push({
          token,
          expand: !/['"\\]/.test(dm[0]),
          delim: dm[0].replace(
            /'([^']*)'|"([^"]*)"|\\(.)/g,
            (_, single: string | undefined, double: string | undefined, escaped: string) =>
              single ?? double ?? escaped,
          ),
          strip: r === '<<-',
        });
        i += dm[0].length;
        continue;
      }
      tokens.push({ t: 'redir', v: `${fd}${r}` });
      continue;
    }
    word += ch;
    inWord = true;
    i++;
  }
  push();
  return tokens;
}

/** Index of the `)` that closes a `(` opened just before `start`, skipping quotes. */
function closing(text: string, start: number): number {
  let level = 1;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      i++;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) throw new ParseError('unclosed quote');
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) if (text[j] === '\\') j++;
      if (j >= text.length) throw new ParseError('unclosed quote');
      i = j;
    } else if (c === '(') level++;
    else if (c === ')' && --level === 0) return i;
  }
  throw new ParseError('unclosed bracket');
}

function ansiQuoted(text: string, start: number): { value: string; end: number } {
  let value = '';
  for (let i = start; i < text.length; i++) {
    const c = text[i] ?? '';
    if (c === "'") return { value, end: i + 1 };
    if (c !== '\\') {
      value += c;
      continue;
    }
    const m = /^(?:x([0-9a-f]{1,2})|u([0-9a-f]{1,4})|([0-7]{1,3})|(.))/is.exec(text.slice(i + 1));
    if (!m) continue;
    value += m[1]
      ? String.fromCodePoint(parseInt(m[1], 16))
      : m[2]
        ? String.fromCodePoint(parseInt(m[2], 16))
        : m[3]
          ? String.fromCodePoint(parseInt(m[3], 8))
          : ({ n: '\n', r: '\r', t: '\t', e: '\x1b', a: '\x07' }[m[4] ?? ''] ?? m[4] ?? '');
    i += m[0].length;
  }
  throw new ParseError('unclosed quote');
}
