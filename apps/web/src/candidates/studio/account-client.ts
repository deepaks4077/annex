import type {
  AppSettings,
  KeyStatus,
  KeyTestResult,
  ModelListResponse,
  ModelInfo,
  RemoveAllDataRequest,
  RemoveAllDataResponse,
  ProvidersResponse,
  SaveKeyResponse,
  SetupState,
  UpdateSettingsRequest,
  WebSearchStatus,
} from '@alexagent/protocol';
import { call } from '../../api.ts';
import { settingsStore } from '../../state/stores.ts';
import type { KeyActions, KeyCard, KeyService } from './account-types.ts';

const pathFor = (service: KeyService) =>
  service === 'openrouter' ? '/api/providers/openrouter' : '/api/web-search';
let settingsWrites: Promise<void> = Promise.resolve();

/** All secrets travel only in a same-origin JSON request body, never a URL or browser store. */
export const accountApi = {
  providers: () => call<ProvidersResponse>('GET', '/api/providers'),
  webSearch: () => call<WebSearchStatus>('GET', '/api/web-search'),
  models: () => call<ModelListResponse>('GET', '/api/providers/openrouter/models'),
  availableModels: () => call<ModelInfo[]>('GET', '/api/models'),
  setup: () => call<SetupState>('GET', '/api/setup'),
  removeAll: () =>
    call<RemoveAllDataResponse>('POST', '/api/data/remove-all', {
      confirm: 'delete',
    } satisfies RemoveAllDataRequest),
  test: (service: KeyService, key?: string) =>
    call<KeyTestResult>('POST', `${pathFor(service)}/test`, key === undefined ? {} : { key }),
  save: async (service: KeyService, key: string) => {
    await call<SaveKeyResponse>('PUT', `${pathFor(service)}/key`, { key });
  },
  remove: async (service: KeyService) => {
    await call<undefined>('DELETE', `${pathFor(service)}/key`);
  },
  update: async (change: UpdateSettingsRequest) => {
    const finish = settingsStore.beginWrite();
    const write = settingsWrites.then(async () => {
      let saved: AppSettings | undefined;
      try {
        saved = await call<AppSettings>('PUT', '/api/settings', change);
      } finally {
        finish(saved);
      }
    });
    // Only PUTs wait for one another. A failed save releases the next one.
    settingsWrites = write.catch(() => undefined);
    await write;
    await settingsStore.refresh();
  },
};
export const keyActions: KeyActions = {
  test: async (service, key) => {
    const result = await accountApi.test(service, key);
    return result.ok
      ? { ok: true, creditUsd: result.credit?.remainingUsd ?? undefined }
      : { ok: false, code: result.code };
  },
  save: accountApi.save,
};
/** Deliberately discard provider error text; the UI uses a fixed, key-free vocabulary. */
export function keyCard(key: KeyStatus | undefined): KeyCard {
  return {
    status: !key?.set
      ? 'not-connected'
      : key.problem?.code === 'key_refused'
        ? 'key-refused'
        : key.problem?.code === 'no_credit'
          ? 'no-credit'
          : key.problem
            ? 'not-connected'
            : 'connected',
    last4: key?.last4 ?? undefined,
    testedAt: key?.testedAt ?? undefined,
    creditUsd: key?.credit?.remainingUsd ?? undefined,
    setByEnvironment: key?.setByEnvironment ?? false,
    problem: key?.problem?.code,
  };
}
