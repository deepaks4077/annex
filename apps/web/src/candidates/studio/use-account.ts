import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MODELS,
  type AppSettings,
  type ModelInfo,
  type ProvidersResponse,
  type WebSearchStatus,
} from '@alexagent/protocol';
import { accountApi, keyCard } from './account-client.ts';
import { setupGate, useSetupGate } from '../../setup/gate.ts';
import { settingsStore } from '../../state/stores.ts';

/** Read only non-secret account metadata; refresh after actions and completed answers. */
export function useAccount(settings: AppSettings | undefined, refreshKey: string) {
  const [providers, setProviders] = useState<ProvidersResponse>();
  const [webSearch, setWebSearch] = useState<WebSearchStatus>();
  const setup = useSetupGate().status;
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    const results = await Promise.allSettled([
      accountApi.providers(),
      accountApi.webSearch(),
      setupGate.refresh(),
      accountApi.availableModels(),
    ]);
    if (generation.current !== request) return;
    const [providerResult, webResult, , modelResult] = results;
    if (providerResult.status === 'fulfilled') setProviders(providerResult.value);
    if (webResult.status === 'fulfilled') setWebSearch(webResult.value);
    if (modelResult.status === 'fulfilled') setModels(modelResult.value);
    setError(
      results.some((result) => result.status === 'rejected')
        ? 'Couldn’t read all settings. Try again when Annex reconnects.'
        : '',
    );
  }, []);
  useEffect(() => {
    void Promise.resolve().then(refresh);
  }, [refresh, refreshKey]);
  const readModels = useCallback(async () => {
    try {
      const result = await accountApi.models();
      setModels(result.models);
      // Opening the live catalog can add eligible choices to the server's available ids.
      await settingsStore.refresh();
      if (result.error)
        setError('Couldn’t refresh the model list. Showing the available saved models.');
    } catch {
      setError('Couldn’t refresh the model list. Check your internet connection and try again.');
    }
  }, []);
  const knownModels = models.length
    ? models
    : MODELS.filter((model) => settings?.models.includes(model.id));
  return {
    openrouter: keyCard(providers?.providers[0]?.key),
    tinyfish: keyCard(webSearch?.key),
    ready: providers !== undefined && webSearch !== undefined,
    models: knownModels,
    setup,
    error,
    refresh,
    readModels,
  };
}
