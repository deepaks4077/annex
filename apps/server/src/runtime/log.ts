/** Redaction for the JSON logger (no request logger or pino is installed in this MVP). */
export function redactedJson(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) => {
    // `key`: the body of PUT …/key and POST …/test.
    if (/token|launch|cookie|authorization|api[-_]?key|secret|^key$/i.test(key))
      return '[redacted]';
    if (typeof item !== 'string') return item;
    return (
      item
        .replace(/([?&]launch=)[^\s&#"']*/gi, '$1[redacted]')
        .replace(/(alexagent_session(?:_\d+)?=)[^\s;"']*/gi, '$1[redacted]')
        // AI service keys: OpenRouter `sk-or-v1-…`, Anthropic `sk-ant-…`,
        // OpenAI `sk-proj-…` / `sk-…`, and a bearer value in a copied header.
        .replace(/\bsk-(?:or-v1-|ant-[a-z0-9]*-?|proj-|svcacct-)?[A-Za-z0-9_-]{16,}/g, '[redacted]')
        .replace(/(Bearer\s+)[^\s"',;]+/gi, '$1[redacted]')
        .replace(/(X-API-Key["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1[redacted]')
        // Random 256-bit tokens and SHA-256 hashes, including values embedded in error messages.
        .replace(/\b[a-f0-9]{64}\b/gi, '[redacted]')
        .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, '[redacted]')
    );
  });
}
