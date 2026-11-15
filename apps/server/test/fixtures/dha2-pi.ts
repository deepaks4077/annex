/**
 * Shared set-up for the D-HA2 test (D-HA2): a Pi Durable conversation with one tool, `probe`,
 * whose permission hook (`beforeTool`) is supplied by the caller. The model is pi-ai's fake provider:
 * it calls `probe` once, then answers "done" after the tool result (D20: no live model calls).
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
} from '@earendil-works/pi-ai/providers/faux';
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  hook,
  ToolTask,
  type Conversation,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

export const ctx = BACKGROUND_CONTEXT;

export type BeforeTool = (call: {
  id: string;
  name: string;
}) => Promise<{ block?: string } | undefined>;

export async function openProbe(opts: {
  storagePath: string;
  beforeTool: BeforeTool;
  onExecute: (callId: string) => void;
}): Promise<{ harness: Harness; root: Conversation }> {
  const probe = defineTool({
    name: 'probe',
    description: 'A test tool that records when it runs',
    parameters: { type: 'object', properties: {} },
    execute: (_args, api) => {
      opts.onExecute(api.callId);
      return Promise.resolve({ output: [{ type: 'text', text: 'probe ran' }] });
    },
  });
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: 'dha2',
      tools: [probe],
      hooks: [hook(ToolTask, { beforeTool: (call) => opts.beforeTool(call) })],
    }),
  );
  const step: FauxResponseFactory = (context) => {
    const last = context.messages.at(-1);
    return last?.role === 'toolResult'
      ? fauxAssistantMessage('done')
      : fauxAssistantMessage(fauxToolCall('probe', {}, { id: 'call-1' }), {
          stopReason: 'toolUse',
        });
  };
  const faux = fauxProvider({ provider: 'dha2', models: [{ id: 'dha2-1', name: 'dha2' }] });
  faux.setResponses(Array<FauxResponseFactory>(20).fill(step));
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = await openNodeSqliteStorage(opts.storagePath);
  const harness = await Harness.open(
    storage,
    { models, registry, identity: { attribution: null } },
    ctx,
  );
  const root = await harness.root(ctx, {
    agent: { model: { provider: 'dha2', modelId: 'dha2-1' } },
  });
  return { harness, root };
}
