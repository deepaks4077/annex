/**
 * The release routes. Mounted inside createHttpApp, so they
 * get the same Host/Origin checks, sign-in and error mapping as every other /api route. None returns
 * a key: key routes reply with at most the last 4 characters.
 */
import {
  CompleteStepRequest,
  INSTRUCTIONS_SECRET_MESSAGE,
  instructionsCharCount,
  instructionsTooLongMessage,
  ProviderId,
  RemoveAllDataRequest,
  SaveKeyRequest,
  SetupStep,
  TestKeyRequest,
  UpdateSettingsRequest,
  type ApiError,
  type AppSettings,
  type ProvidersResponse,
  type RemoveAllDataResponse,
  type SandboxPrepareEvent,
} from '@alexagent/protocol';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { NotFound, Refused } from '../conversations/errors.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import { looksLikeSecret } from '../runtime/secret-patterns.ts';
import type { KeyStore } from '../runtime/secrets.ts';
import type { SetupService } from '../setup/service.ts';

export type ReleaseDeps = {
  settings: () => AppSettings;
  updateSettings: (change: UpdateSettingsRequest) => Promise<AppSettings>;
  registry: ProviderRegistry;
  keys: KeyStore;
  setup: SetupService;
  /** Remove all data: the live half; then `afterRemoveAll` stops the app and wipes the folders. */
  removeAll: () => Promise<RemoveAllDataResponse['removed']>;
  afterRemoveAll: () => void;
};

/** An optional JSON body: none (or an empty one) counts as `{}`. */
async function optionalJson(req: Request): Promise<unknown> {
  const text = await req.text();
  return text.trim() ? (JSON.parse(text) as unknown) : {};
}

function providerOf(raw: string) {
  const id = ProviderId.safeParse(raw);
  if (!id.success) throw new NotFound(`No AI service "${raw}"`);
  return id.data;
}

export function addReleaseRoutes(app: Hono, deps: ReleaseDeps): void {
  const { registry, keys, setup } = deps;

  // ----- settings -----

  app.put('/api/settings', async (c) => {
    const parsed = UpdateSettingsRequest.safeParse(await c.req.json());
    if (!parsed.success)
      return c.json(
        { error: { code: 'bad_request', message: 'Invalid settings update.' } } satisfies ApiError,
        400,
      );
    const body = parsed.data;
    if (body.aboutYou || body.howToWork) {
      const { instructionsMaxChars } = deps.settings().memoryLimits;
      for (const text of [body.aboutYou, body.howToWork]) {
        if (!text) continue;
        if (instructionsCharCount(text) > instructionsMaxChars)
          throw new Refused(instructionsTooLongMessage(instructionsMaxChars));
        if (looksLikeSecret(text)) throw new Refused(INSTRUCTIONS_SECRET_MESSAGE);
      }
    }
    return c.json(await deps.updateSettings(body));
  });

  // ----- AI services -----

  app.get('/api/providers', (c) =>
    c.json({ providers: registry.cards() } satisfies ProvidersResponse),
  );

  app.put('/api/providers/:id/key', async (c) => {
    providerOf(c.req.param('id'));
    const { key } = SaveKeyRequest.parse(await c.req.json());
    return c.json(await keys.save('openrouter', key));
  });

  app.delete('/api/providers/:id/key', async (c) => {
    providerOf(c.req.param('id'));
    await keys.remove('openrouter');
    return c.body(null, 204);
  });

  app.post('/api/providers/:id/test', async (c) => {
    providerOf(c.req.param('id'));
    const { key } = TestKeyRequest.parse(await optionalJson(c.req.raw));
    return c.json(await registry.testOpenRouter(key));
  });

  app.get('/api/providers/:id/models', async (c) => {
    providerOf(c.req.param('id'));
    return c.json(await registry.modelList());
  });

  // ----- web search -----

  app.get('/api/web-search', (c) => c.json(registry.webSearch()));

  app.put('/api/web-search/key', async (c) => {
    const { key } = SaveKeyRequest.parse(await c.req.json());
    return c.json(await keys.save('tinyfish', key));
  });

  app.delete('/api/web-search/key', async (c) => {
    await keys.remove('tinyfish');
    return c.body(null, 204);
  });

  app.post('/api/web-search/test', async (c) => {
    const { key } = TestKeyRequest.parse(await optionalJson(c.req.raw));
    return c.json(await registry.testTinyFish(key));
  });

  // ----- remove all data -----

  app.post('/api/data/remove-all', async (c) => {
    RemoveAllDataRequest.parse(await c.req.json());
    const removed = await deps.removeAll();
    // After the reply is on its way: stop, then empty the folders (main.ts).
    setTimeout(deps.afterRemoveAll, 50);
    return c.json({ removed, stopping: true } satisfies RemoveAllDataResponse);
  });

  // ----- setup -----

  app.get('/api/setup', async (c) => c.json(await setup.state()));

  app.post('/api/setup/steps/:step', async (c) => {
    const step = SetupStep.safeParse(c.req.param('step'));
    if (!step.success) throw new NotFound(`No setup step "${c.req.param('step')}"`);
    const body = CompleteStepRequest.parse(await optionalJson(c.req.raw));
    return c.json(await setup.completeStep(step.data, body.skipped ?? false));
  });

  app.post('/api/setup/restart', async (c) => c.json(await setup.restart()));

  // Streams progress (SSE over POST; read it with fetch). A second POST follows the same run.
  app.post('/api/setup/sandbox', (c) =>
    streamSSE(c, async (stream) => {
      await setup.prepare((event: SandboxPrepareEvent) => {
        void stream.writeSSE({ data: JSON.stringify(event) }).catch(() => undefined);
      });
    }),
  );
}
