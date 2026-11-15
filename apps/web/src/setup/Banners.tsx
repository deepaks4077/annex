/**
 * What an unfinished setup leaves in the app: a banner for a missing AI
 * service (FS-Q5) and for a missing Alex's computer (FS-Q4).
 */
import type { KeyCard } from '../candidates/studio/account-types.ts';
import type { SetupState } from './contract.ts';
import { setupGate } from './gate.ts';
import './setup.css';

export const NO_PROVIDER_TEXT = 'Connect an AI service to start chatting';

export function needsProvider(status: SetupState | undefined): boolean {
  return status?.needs.includes('provider') ?? false;
}

export function SetupBanners({
  status,
  agentName,
  provider,
  onKey,
}: {
  status: SetupState | undefined;
  agentName: string;
  provider?: KeyCard | undefined;
  onKey?: (() => void) | undefined;
}) {
  if (!status) return null;
  return (
    <>
      {status.needs.includes('provider') && (
        <div className="st-setup-banner" role="status">
          <span>
            {provider?.status === 'key-refused'
              ? 'OpenRouter key refused.'
              : provider?.status === 'no-credit'
                ? 'Your OpenRouter account has no credit left.'
                : `${NO_PROVIDER_TEXT}.`}
          </span>
          <button
            type="button"
            onClick={() => (onKey ? onKey() : setupGate.openSettings('ai-service'))}
            disabled={provider?.setByEnvironment}
          >
            {provider?.last4 ? 'Change OpenRouter key…' : 'Connect OpenRouter'}
          </button>
          {provider?.setByEnvironment && <span>Set when Annex was started · read-only</span>}
        </div>
      )}
      {status.needs.includes('sandbox') && (
        <div className="st-setup-banner" role="status">
          <span>
            {agentName}'s computer isn't ready, so {agentName} can only chat and search the web.
          </span>
          <button type="button" onClick={() => setupGate.openSettings('computer')}>
            Prepare it
          </button>
        </div>
      )}
    </>
  );
}
