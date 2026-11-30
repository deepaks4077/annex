import { redactSecrets } from './secret-patterns.ts';

/** Redaction for the JSON logger (no request logger or pino is installed in this MVP). */
export function redactedJson(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) => {
    // `key`: the body of PUT …/key and POST …/test.
    if (
      /token|launch|cookie|authorization|api[-_]?key|secret|^(key|aboutYou|howToWork)$/i.test(key)
    )
      return '[redacted]';
    return typeof item === 'string' ? redactSecrets(item) : item;
  });
}
