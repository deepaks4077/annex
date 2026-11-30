/**
 * One conversation for the full-output tests (items 15–19): the scripted model asks
 * for one `bash` call, then stops. Pi's real `bash` runs through the tool bridge, SandboxExecutionEnv
 * and a real ToolRunner on the given SandboxManager. D20: no live model.
 */
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
} from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { allowEverything } from '../src/approvals/gate.ts';
import { toolExtension, type StepDetails } from '../src/harness/tool-bridge.ts';
import { openDatabase } from '../src/runtime/sqlite.ts';
import { migrateToolProcesses, ToolRunner } from '../src/tools/runner.ts';
import type { AgentId, SandboxManager } from '../src/tools/sandbox/contract.ts';
import { DEFAULT_NEEDS } from '../src/tools/types.ts';

const ctx = BACKGROUND_CONTEXT;

export type BashRun = {
  /** The tool result's text, as the model sees it. */
  text: string;
  isError: boolean;
  /** What the bash wrapper stored for the step card (tool-bridge.ts StepDetails). */
  details: StepDetails;
  /** The diagnostics Pi recorded for the step (its "Full output" line among them). */
  diagnostics: { code?: string; message?: string }[];
  /** Server log lines from the bridge. */
  logs: { msg: string; extra?: Record<string, unknown> }[];
};

export async function bashOnce(o: {
  sandboxes: SandboxManager;
  agentId: AgentId;
  /** Where the conversation's SQLite files go. */
  dir: string;
  /** Unique per call: names the conversation and its files. */
  id: string;
  command: string;
  /** The ToolRunner's time limit for a command. */
  defaultTimeoutMs?: number;
}): Promise<BashRun> {
  const conversationId = `c-${o.id}`;
  const db = openDatabase(join(o.dir, `${o.id}.db`));
  migrateToolProcesses(db);
  const runner = new ToolRunner({
    db,
    sandboxes: o.sandboxes,
    agentOf: () => o.agentId,
    needsOf: () => DEFAULT_NEEDS,
    tools: [],
    ...(o.defaultTimeoutMs ? { defaultTimeoutMs: o.defaultTimeoutMs } : {}),
  });
  const logs: BashRun['logs'] = [];
  const registry = createRegistry();
  registry.install(
    toolExtension(conversationId, {
      gate: allowEverything,
      runner,
      agentOf: () => o.agentId,
      log: (msg, extra) => logs.push({ msg, ...(extra ? { extra } : {}) }),
    }),
  );

  let text = '';
  let isError = false;
  const step: FauxResponseFactory = (context) => {
    const last = context.messages.at(-1);
    if (last?.role === 'toolResult') {
      text = last.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
      isError = last.isError;
      return fauxAssistantMessage('done');
    }
    return fauxAssistantMessage(
      fauxToolCall('bash', { command: o.command }, { id: `call-${o.id}` }),
      {
        stopReason: 'toolUse',
      },
    );
  };
  const faux = fauxProvider({ provider: 'bashtest', models: [{ id: 'm', name: 'm' }] });
  faux.setResponses(Array<FauxResponseFactory>(4).fill(step));
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = await openNodeSqliteStorage(join(o.dir, `${o.id}.sqlite`));
  const harness = await Harness.open(
    storage,
    { models, registry, identity: { attribution: null } },
    ctx,
  );
  try {
    const root = await harness.root(ctx, {
      agent: { model: { provider: 'bashtest', modelId: 'm' } },
    });
    harness.resume();
    await root.submit({ type: 'input', content: 'run it', requestId: 'r1' }, ctx);
    await root.waitForIdle(ctx);
    const watch = await root.watch(ctx, { min: 50, max: 100 });
    const entry = watch.value.entries.find((e) => e.kind === 'pi.tool-result');
    const message = (entry?.model?.[0] ?? {}) as { details?: unknown };
    const data = (entry?.data ?? {}) as { diagnostics?: BashRun['diagnostics'] };
    await watch.stop();
    return {
      text,
      isError,
      details: (message.details ?? {}) as StepDetails,
      diagnostics: data.diagnostics ?? [],
      logs,
    };
  } finally {
    await harness.close(ctx);
    db.close();
  }
}
