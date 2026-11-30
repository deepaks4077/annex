/** Display-only provider data. Secrets never belong in this model. */
export type KeyService = 'openrouter' | 'tinyfish';
export type ConnectionStatus = 'connected' | 'not-connected' | 'key-refused' | 'no-credit';
export type KeyCard = {
  status: ConnectionStatus;
  setByEnvironment?: boolean | undefined;
  problem?: string | undefined;
  last4?: string | undefined;
  testedAt?: string | undefined;
  creditUsd?: number | undefined;
};
export type KeyTestResult =
  { ok: true; creditUsd?: number | undefined } | { ok: false; code: string };
export type KeyActions = {
  test: (service: KeyService, key?: string) => Promise<KeyTestResult>;
  save: (service: KeyService, key: string) => Promise<void>;
};
export const serviceName = (service: KeyService) =>
  service === 'openrouter' ? 'OpenRouter' : 'TinyFish';
export const maskedKey = (last4?: string) => (last4 ? `•••• ${last4.slice(-4)}` : '');
export function connectionText(card: KeyCard): string {
  switch (card.status) {
    case 'connected':
      return 'OpenRouter · connected';
    case 'key-refused':
      return 'OpenRouter key refused';
    case 'no-credit':
      return 'OpenRouter · no credit left';
    default:
      return 'AI service not connected';
  }
}
export function keyError(code: string, service: KeyService): string {
  const name = serviceName(service);
  switch (code.toLowerCase()) {
    case 'invalid_key':
    case 'key_refused':
    case 'unauthorized':
    case 'forbidden':
    case '401':
    case '403':
      return "That key wasn't accepted. Check you copied all of it, or create a new one.";
    case 'no_credit':
    case 'insufficient_credit':
    case 'insufficient_quota':
    case '402':
      return `Your account has no credit left. Add credit on ${name}, then press Test again.`;
    case 'rate_limited':
    case '429':
      return `${name} asked us to slow down. Wait a minute and press Test again.`;
    case 'service_error':
    case 'service_unavailable':
    case 'provider_error':
    case 'server_error':
      return `${name} is having problems right now. Try again in a few minutes.`;
    case 'no_private_host':
    case 'no_endpoints':
      return 'No private host offers this model right now. Pick another model, or try later.';
    default:
      return `Couldn't reach ${name}. Check your internet connection and try again.`;
  }
}
export function accountInitials(name: string): string {
  return name
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .map((part) => Array.from(part)[0])
    .slice(0, 2)
    .join('')
    .toLocaleUpperCase();
}
/** Roving focus wraps, including Home and End; Tab keeps its normal dismissal behavior. */
export function menuFocusIndex(key: string, current: number, length: number): number | undefined {
  if (!length) return undefined;
  switch (key) {
    case 'ArrowDown':
      return (current + 1 + length) % length;
    case 'ArrowUp':
      return (current - 1 + length) % length;
    case 'Home':
      return 0;
    case 'End':
      return length - 1;
    default:
      return undefined;
  }
}
export type SettingsSection =
  'ai' | 'web' | 'spending' | 'assistant' | 'memory' | 'computer' | 'appearance' | 'about';
