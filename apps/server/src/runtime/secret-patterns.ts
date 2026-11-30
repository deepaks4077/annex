/**
 * Key shapes for text Annex stores or logs. Sample keys match too.
 * Keep the release-check.ts patterns, also used by commit-guard.ts, covered here.
 */
type Span = { start: number; end: number };

const SECRET_PATTERNS = [
  // The first capture, when present, is the label to keep.
  { re: /([?&]launch=)[^\s&#"']+/gi },
  { re: /(alexagent_session(?:_\d+)?=)[^\s;"']+/gi },
  { re: /\bsk-(?:or-v1-|ant-[a-z0-9]*-?|proj-|svcacct-)?[A-Za-z0-9_-]{16,}/g },
  { re: /sk-or-v1-[A-Za-z0-9-]{20,}/g },
  { re: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { re: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/g },
  { re: /\btf[-_][A-Za-z0-9_-]{16,}/g },
  { re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { re: /-----BEGIN PGP PRIVATE KEY BLOCK-----/g },
  {
    re: /\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*['"][A-Za-z0-9_+/=-]{32,}['"]/gi,
  },
  // Random 256-bit tokens and SHA-256 hashes.
  { re: /\b[a-f0-9]{64}\b/gi },
  { re: /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g },
];

const NAMED_HEADER =
  /(?<![\p{L}\p{N}])(?<name>Authorization|X-API-Key)(?:[\s*_]|\\*["'\x60‘’“”])*[:=]/giu;
const NAMED_HEADER_AT_START = new RegExp(NAMED_HEADER.source, 'iyu');
const LABEL_DRESSING = /(?:[\s*_]|\\*["'\x60‘’“”])+/y;
const BARE_BEARER = /\bBearer[ \t]+/gi;
const BEARER_LINE = /^[ \t]*Bearer(?=[ \t]|$)[ \t]*/i;
const AUTH_SCHEME = /^(?:Basic|Bearer|Digest|Token|ApiKey)$/i;
const OTHER_AUTHORIZATION_SCHEME =
  /^(?:Negotiate|NTLM|OAuth|HOBA|Mutual|SCRAM-SHA-1|SCRAM-SHA-256|vapid|AWS4-HMAC-SHA256)$/i;
const SCHEME_WORD = /^[A-Za-z0-9-]+$/;
const BASIC_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const HEADER_LABEL =
  /^(?:((?:\\*["'\x60])?)(?!["'\x60‘’“”])[!#$%&'*+.^_\x60|~\dA-Za-z-]+\1[ \t]*:|(?:‘[\w-]+’|“[\w-]+”)[ \t]*[:=])/i;
const PARAMETER_NAME = /[A-Za-z_][\w.*-]*/y;
const TOKEN = /(?:\[redacted\]|[^\s"'\x60‘’“”,;)\]}]+)/y;
const PARAMETER_TOKEN = /(?:[A-Za-z0-9-]+'[A-Za-z0-9-]*')?[^\s"'\x60‘’“”,;)\]}]+/y;
const VALUE_DRESSING = /(?:[\s*_(–—-]|\[(?!redacted\]))+/y;
const WRAPPED_PLACEHOLDER =
  /(?:<[^<>]*>|\{\{[^{}]*\}\}|\{[^{}]*\})(?=$|[\s,;)\]}]|\\*["'\x60‘’“”])/y;
const SPACES = /[ \t]+/y;

type Line = { start: number; text: string; fold?: Value; quotedFold?: Value; foldedEnd: number };
type Value = { line: Line; offset: number };
type HeaderToken = { start: Value; end: Value; text: string; quote: Value | undefined };

function headerLines(text: string): Line[] {
  const lines: Line[] = [];
  const add = (start: number, end: number) => {
    // Inspect and trim each physical line only once, even when it contains many headers.
    const value = text.slice(start, end).trimEnd();
    lines.push({ start, text: value, foldedEnd: start + value.length });
  };
  let start = 0;
  for (const lineBreak of text.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) {
    add(start, lineBreak.index);
    start = lineBreak.index + lineBreak[0].length;
  }
  add(start, text.length);

  // Record continuation boundaries once. Only an open quote can continue
  // through an indented line that looks like a new header.
  let next: Line | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    if (next && /[ \t]/.test(text[next.start] ?? '')) {
      const indent = /^[ \t]*/.exec(next.text)?.[0].length ?? 0;
      const indented = indent < next.text.length ? { line: next, offset: indent } : undefined;
      const quotedFold = indented ?? next.quotedFold;
      if (quotedFold) line.quotedFold = quotedFold;
      if (!startsWithHeader(next.text.slice(indent))) {
        const fold = indented ?? next.fold;
        if (fold) {
          line.fold = fold;
          line.foldedEnd = next.foldedEnd;
        }
      }
    }
    next = line;
  }
  return lines;
}

function endOfMatch(pattern: RegExp, text: string, start: number): number {
  pattern.lastIndex = start;
  return pattern.test(text) ? pattern.lastIndex : start;
}

function startsWithHeader(text: string): boolean {
  const offset = endOfMatch(LABEL_DRESSING, text, 0);
  return endOfMatch(NAMED_HEADER_AT_START, text, offset) > offset || HEADER_LABEL.test(text);
}

function skipSpaces(text: string, start: number): number {
  return endOfMatch(SPACES, text, start);
}

function keyLike(token: string): boolean {
  return /^[A-Za-z0-9._~+/=|-]{16,}$/.test(token) && /\d/.test(token);
}

function tokenEnd(text: string, start: number, parameter = false): number {
  // A pipe inside a word is part of the token. A standalone pipe separates log fields.
  if (text[start] === '|' && (!text[start + 1] || /[ \t]/.test(text[start + 1] ?? '')))
    return start;
  return beforeQuoteEscape(
    text,
    start,
    endOfMatch(parameter ? PARAMETER_TOKEN : TOKEN, text, start),
  );
}

function beforeQuoteEscape(text: string, start: number, end: number): number {
  if (closingQuote(text[end])) {
    while (end > start && text[end - 1] === '\\') end--;
  }
  return end;
}

function closingQuote(opening: string | undefined): string | undefined {
  switch (opening) {
    case '‘':
      return '’';
    case '“':
      return '”';
    case "'":
    case '"':
    case '\x60':
    case '’':
    case '”':
      return opening;
  }
}

function quoteWidth(text: string, start: number): number {
  let quote = start;
  while (text[quote] === '\\') quote++;
  return closingQuote(text[quote]) ? quote + 1 - start : 0;
}

function quotedValue(value: Value) {
  const width = quoteWidth(value.line.text, value.offset);
  if (!width) return;
  const quote = closingQuote(value.line.text[value.offset + width - 1]);
  const contentStart = { line: value.line, offset: value.offset + width };
  let cursor = contentStart;

  // Each level of JSON encoding doubles the backslash run and adds one.
  // A closing delimiter at this level has width - 1 slashes, plus any
  // encoded pairs of literal backslashes within the value.
  for (;;) {
    const { line, offset } = cursor;
    let slashes = 0;
    for (let i = offset; i < line.text.length; i++) {
      if (line.text[i] === '\\') slashes++;
      else {
        if (line.text[i] === quote && slashes % (2 * width) === width - 1)
          return {
            start: value,
            contentStart,
            contentEnd: { line, offset: i + 1 - width },
            end: { line, offset: i + 1 },
          };
        slashes = 0;
      }
    }
    if (!line.quotedFold) return;
    cursor = line.quotedFold;
  }
}

function quotedHeaderValue(value: HeaderToken) {
  if (!value.quote) return;
  const quoted = quotedValue(value.quote);
  if (!quoted) return;
  const { line, offset } = value.quote;
  const afterQuote = offset + quoteWidth(line.text, offset);
  // In `X-API-Key:` TESTKEY_FAKE and `example`, both backticks face away
  // from the credential. Only use a quoted span when they can enclose it.
  if (
    /\S/u.test(line.text[offset - 1] ?? '') &&
    /\s/u.test(line.text[afterQuote] ?? '') &&
    /[\p{L}\p{N}]/u.test(quoted.end.line.text[quoted.end.offset] ?? '')
  )
    return;
  return quoted;
}

function parameterEnd(start: Value): Value | undefined {
  const nameEnd = endOfMatch(PARAMETER_NAME, start.line.text, start.offset);
  if (nameEnd === start.offset) return;
  const equals = skipHeaderWhitespace({ line: start.line, offset: nameEnd });
  if (equals?.line.text[equals.offset] !== '=') return;
  const value = skipHeaderWhitespace({ line: equals.line, offset: equals.offset + 1 });
  if (!value) return;
  const quoted = quotedValue(value);
  if (quoted) return quoted.end;
  const plain = afterOpeningQuote(value);
  if (!plain) return;
  const end = tokenEnd(plain.line.text, plain.offset, true);
  if (end > plain.offset) return { line: plain.line, offset: end };
}

function parameterListEnd(value: Value): Value | undefined {
  let parameter = parameterEnd(value);
  if (!parameter) return;
  for (;;) {
    const separator = skipHeaderWhitespace(parameter);
    const delimiter = separator?.line.text[separator.offset];
    if (!separator || (delimiter !== ',' && delimiter !== ';')) return parameter;
    const next = skipHeaderWhitespace({ line: separator.line, offset: separator.offset + 1 });
    const end = next && parameterEnd(next);
    if (!end) return parameter;
    parameter = end;
  }
}

function firstHeaderToken(value: Value | undefined): HeaderToken | undefined {
  let quote: Value | undefined;
  while (value) {
    const { line, offset } = value;
    const dressing = endOfMatch(VALUE_DRESSING, line.text, offset);
    if (dressing > offset) {
      value = valueAt(line, dressing);
      continue;
    }
    const width = quoteWidth(line.text, offset);
    if (width) {
      quote = value;
      value = valueAt(line, offset + width);
      continue;
    }
    // An adjacent named header starts a separate value, even on the same line.
    if (endOfMatch(NAMED_HEADER_AT_START, line.text, offset) > offset) return;
    const end = tokenEnd(line.text, offset);
    const token = line.text.slice(offset, end);
    if (
      token === '[redacted]' ||
      endOfMatch(WRAPPED_PLACEHOLDER, line.text, offset) > offset ||
      /^(?:\$|(?:x+|…|\.\.\.)$)/i.test(token)
    )
      return;
    if (/[\p{L}\p{N}]/u.test(token))
      return { start: value, end: { line, offset: end }, text: token, quote };
    if (line.text[offset] === '|') return;
    quote = undefined;
    value = valueAt(line, Math.max(end, offset + 1));
  }
}

function credentialShaped(token: string): boolean {
  return (
    /\p{N}/u.test(token) ||
    /[._~+/=|:]/.test(token.slice(1, -1)) ||
    /[^\p{L}]-.|.-[^\p{L}]/u.test(token) ||
    /\p{Lu}/u.test(token.slice(1))
  );
}

function isBasicCredential(token: string): boolean {
  if (!/^(?:[A-Za-z0-9+/]+|[A-Za-z0-9_-]+)={0,2}$/.test(token)) return false;
  const bytes = Buffer.from(token, 'base64');
  if (!bytes.includes(0x3a)) return false; // The colon separates the user and password.

  // Buffer accepts malformed padding and trailing bits. Require a round trip.
  const standard = token.replaceAll('-', '+').replaceAll('_', '/');
  const canonical = bytes.toString('base64');
  if (standard !== (standard.endsWith('=') ? canonical : canonical.replace(/=+$/, '')))
    return false;

  let decoded: string;
  try {
    decoded = BASIC_UTF8.decode(bytes);
  } catch {
    decoded = bytes.toString('latin1');
  }
  return !/[\p{C}\p{Zl}\p{Zp}]/u.test(decoded);
}

function schemeCredentialShaped(scheme: string, token: string): boolean {
  return (
    /^[A-Za-z0-9._~+/=|:-]{20,}$/.test(token) ||
    (/^Basic$/i.test(scheme) && isBasicCredential(token))
  );
}

function isNumericField(text: string, start: Value, end: Value): boolean {
  const field = text.slice(start.line.start + start.offset, end.line.start + end.offset);
  return /^[A-Za-z_][\w.*-]*\s*=\s*[0-9]+$/.test(field);
}

function valueAt(line: Line, offset: number): Value | undefined {
  return offset < line.text.length ? { line, offset } : line.fold;
}

function skipHeaderWhitespace({ line, offset }: Value): Value | undefined {
  return valueAt(line, skipSpaces(line.text, offset));
}

function afterOpeningQuote(value: Value, allowFold = true): Value | undefined {
  const { line, offset } = value;
  const width = quoteWidth(line.text, offset);
  if (!width) return value;
  const start = skipSpaces(line.text, offset + width);
  if (start < line.text.length) return { line, offset: start };
  if (allowFold) return line.fold;
}

function addHeaderSpan(spans: Span[], start: Value, end: Value, extendFold = true) {
  const first = start.line.start + start.offset;
  const { line, offset } = end;
  const last = line.start + offset;
  if (last <= first) return;
  const tail = skipSpaces(line.text, offset);
  // A comma can separate a Digest parameter on the following line.
  const reachesFold =
    tail === line.text.length ||
    (line.text[tail] === ',' && skipSpaces(line.text, tail + 1) === line.text.length);
  spans.push({
    start: first,
    end: extendFold && reachesFold && line.fold ? line.foldedEnd : last,
  });
}

function headerSpans(text: string, spans: Span[]): void {
  for (const line of headerLines(text)) {
    for (const header of line.text.matchAll(NAMED_HEADER)) {
      const part = firstHeaderToken(valueAt(line, header.index + header[0].length));
      if (!part) continue;
      const authorization = header.groups?.name?.toLowerCase() === 'authorization';
      const knownScheme =
        AUTH_SCHEME.test(part.text) ||
        (authorization && OTHER_AUTHORIZATION_SCHEME.test(part.text));
      const raw = !knownScheme && credentialShaped(part.text);
      const rawQuote = raw ? quotedHeaderValue(part) : undefined;
      const inspectNext = knownScheme || (authorization && (raw || SCHEME_WORD.test(part.text)));
      const after = rawQuote?.end ?? part.end;
      const next = inspectNext ? firstHeaderToken(valueAt(after.line, after.offset)) : undefined;
      const parameters = next && parameterListEnd(next.start);
      // Logs can append an ordinary diagnostic field after the raw credential.
      const diagnostic =
        raw && next && !next.quote && parameters && isNumericField(text, next.start, parameters);
      if (raw)
        addHeaderSpan(
          spans,
          rawQuote?.contentStart ?? part.start,
          rawQuote?.contentEnd ?? part.end,
          !diagnostic,
        );

      if (!next || diagnostic) continue;
      if (
        !parameters &&
        !credentialShaped(next.text) &&
        !schemeCredentialShaped(part.text, next.text)
      )
        continue;
      const quoted = quotedHeaderValue(next);
      addHeaderSpan(spans, quoted?.start ?? next.start, quoted?.end ?? parameters ?? next.end);
    }

    const bearerStart = BEARER_LINE.exec(line.text);
    for (const bearer of line.text.matchAll(BARE_BEARER)) {
      const offset = bearer.index + bearer[0].length;
      addBareBearerSpan(spans, { line, offset }, offset === bearerStart?.[0].length);
    }

    // A bare Bearer can continue on its own indented line. Mid-line prose cannot.
    if (bearerStart?.[0].length === line.text.length && line.fold) {
      const continuation = line.fold;
      if (quoteWidth(continuation.line.text, continuation.offset))
        addBareBearerSpan(spans, continuation, true);
      else if (firstHeaderToken(continuation))
        addHeaderSpan(spans, continuation, {
          line: continuation.line,
          offset: continuation.line.text.length,
        });
    }
  }
}

function addBareBearerSpan(spans: Span[], value: Value, allowFold: boolean): void {
  const start = afterOpeningQuote(value, allowFold);
  if (!start) return;
  const end = tokenEnd(start.line.text, start.offset);
  if (keyLike(start.line.text.slice(start.offset, end)))
    addHeaderSpan(spans, start, { line: start.line, offset: end });
}

function secretSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (const { re } of SECRET_PATTERNS) {
    for (const match of text.matchAll(re)) {
      spans.push({
        start: match.index + (match[1]?.length ?? 0),
        end: match.index + match[0].length,
      });
    }
  }
  headerSpans(text, spans);
  return spans;
}

export function looksLikeSecret(text: string): boolean {
  return secretSpans(text).length > 0;
}

export function redactSecrets(text: string): string {
  const merged: Span[] = [];
  for (const span of secretSpans(text).sort((a, b) => a.start - b.start)) {
    const previous = merged.at(-1);
    if (previous && span.start <= previous.end) previous.end = Math.max(previous.end, span.end);
    else merged.push(span);
  }

  const output: string[] = [];
  let cursor = 0;
  for (const { start, end } of merged) {
    output.push(text.slice(cursor, start), '[redacted]');
    cursor = end;
  }
  output.push(text.slice(cursor));
  return output.join('');
}
