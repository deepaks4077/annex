/**
 * What setup asks of the server (packages/protocol/src/release.ts;,
 *). Same-origin and signed in, like every API. No reply ever holds a key; a key
 * goes out only in the body of the call that tests or saves it.
 */
import { SandboxPrepareEvent } from '@alexagent/protocol';
import { ApiFailure, call, noteUnauthorized } from '../api.ts';
import type {
  AppSettings,
  KeyService,
  KeyTestResult,
  ModelListResponse,
  ProviderCard,
  ProvidersResponse,
  SaveKeyResponse,
  SetupState,
  SetupStep,
  UpdateSettingsRequest,
  WebSearchStatus,
} from './contract.ts';

export interface SetupClient {
  state(): Promise<SetupState>;
  /** Run setup again: clears the progress (not the choices, keys or conversations). */
  restart(): Promise<SetupState>;
  settings(): Promise<AppSettings>;
  provider(): Promise<ProviderCard | undefined>;
  models(): Promise<ModelListResponse>;
  webSearch(): Promise<WebSearchStatus>;
  /** Tests `key` without saving it, or the saved key when it's undefined. Calls only that service. */
  testKey(service: KeyService, key?: string): Promise<KeyTestResult>;
  saveKey(service: KeyService, key: string): Promise<SaveKeyResponse>;
  removeKey(service: KeyService): Promise<void>;
  saveSettings(patch: UpdateSettingsRequest): Promise<AppSettings>;
  completeStep(step: SetupStep, skipped?: boolean): Promise<SetupState>;
  /** Runs step 3; resolves once the stream ends. */
  prepareSandbox(
    onEvent: (event: SandboxPrepareEvent) => void,
    signal?: AbortSignal,
  ): Promise<void>;
}

const keyBase = (service: KeyService) =>
  service === 'openrouter' ? '/api/providers/openrouter' : '/api/web-search';

export const httpSetupClient: SetupClient = {
  state: () => call<SetupState>('GET', '/api/setup'),
  restart: () => call<SetupState>('POST', '/api/setup/restart'),
  settings: () => call<AppSettings>('GET', '/api/settings'),
  // OpenRouter is the only AI service at release (AP-Q1).
  provider: async () => (await call<ProvidersResponse>('GET', '/api/providers')).providers.at(0),
  models: () => call<ModelListResponse>('GET', '/api/providers/openrouter/models'),
  webSearch: () => call<WebSearchStatus>('GET', '/api/web-search'),
  testKey: (service, key) =>
    call<KeyTestResult>('POST', `${keyBase(service)}/test`, key === undefined ? {} : { key }),
  saveKey: (service, key) => call<SaveKeyResponse>('PUT', `${keyBase(service)}/key`, { key }),
  removeKey: (service) => call<undefined>('DELETE', `${keyBase(service)}/key`),
  saveSettings: (patch) => call<AppSettings>('PUT', '/api/settings', patch),
  completeStep: (step, skipped) =>
    call<SetupState>('POST', `/api/setup/steps/${step}`, skipped ? { skipped: true } : {}),
  prepareSandbox: async (onEvent, signal) => {
    const res = await fetch('/api/setup/sandbox', {
      method: 'POST',
      headers: { accept: 'text/event-stream' },
      ...(signal ? { signal } : {}),
    });
    if (res.status === 401) noteUnauthorized();
    if (!res.ok || !res.body) throw new ApiFailure(res.status, 'internal', res.statusText);
    await readEventStream(res.body, (data) => {
      const event = parseSandboxEvent(data);
      if (event) onEvent(event);
    });
  },
};

/** Reads a server-sent event stream and hands each event's `data` to `onData`. */
export async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => void,
): Promise<void> {
  const reader = body
    .pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>)
    .getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += value;
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = done ? '' : (blocks.pop() ?? '');
    for (const block of blocks) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) onData(data);
    }
    if (done) return;
  }
}

export function parseSandboxEvent(data: string): SandboxPrepareEvent | undefined {
  try {
    const parsed = SandboxPrepareEvent.safeParse(JSON.parse(data));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined; // not ours: ignore
  }
}
