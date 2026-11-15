/**
 * One conversation for the PDF tests: the scripted model asks for one `read`, then stops. The tool
 * bridge runs it through a real ToolRunner on the given SandboxManager (the fake in
 * test/pdf-read.test.ts, the real one in test/sandbox/real-pdf-read.test.ts). D20: no live model.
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
import type { ImageProcessor } from '@earendil-works/pi-durable/tools';
import { allowEverything } from '../src/approvals/gate.ts';
import type { PdfDetails, PdfReadOptions } from '../src/harness/pdf-read.ts';
import { toolExtension, type StepDetails } from '../src/harness/tool-bridge.ts';
import { openDatabase } from '../src/runtime/sqlite.ts';
import { migrateToolProcesses, ToolRunner } from '../src/tools/runner.ts';
import type { AgentId, SandboxManager, SandboxNeeds } from '../src/tools/sandbox/contract.ts';
import { DEFAULT_NEEDS } from '../src/tools/types.ts';

const ctx = BACKGROUND_CONTEXT;

export type ReadArgs = Parameters<typeof fauxToolCall>[1];
export type ReadRun = {
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError: boolean;
  details: StepDetails & { pi?: PdfDetails };
  reports: unknown[];
  /** `tool_processes` rows left once the step ended. */
  processes: number;
  callId: string;
};

export async function readOnce(o: {
  sandboxes: SandboxManager;
  agentId: AgentId;
  needs?: SandboxNeeds;
  /** Where the conversation's SQLite files go. */
  dir: string;
  /** Unique per call: names the conversation, its files and the tool call id. */
  id: string;
  args: ReadArgs;
  /** Whether the scripted model takes pictures. Default true. */
  vision?: boolean;
  /** Default: the app's (Pi's Photon). */
  images?: () => Promise<ImageProcessor>;
  pdf?: Partial<PdfReadOptions>;
  whileRunning?: (runner: ToolRunner, conversationId: string) => Promise<void>;
}): Promise<ReadRun> {
  const conversationId = `c-${o.id}`;
  const callId = `call-${o.id}`;
  const db = openDatabase(join(o.dir, `${o.id}.db`));
  migrateToolProcesses(db);
  const runner = new ToolRunner({
    db,
    sandboxes: o.sandboxes,
    agentOf: () => o.agentId,
    needsOf: () => o.needs ?? DEFAULT_NEEDS,
    tools: [],
  });
  const registry = createRegistry();
  registry.install(
    toolExtension(conversationId, {
      gate: allowEverything,
      runner,
      agentOf: () => o.agentId,
      ...(o.images ? { images: o.images } : {}),
      ...(o.pdf ? { pdf: o.pdf } : {}),
    }),
  );

  let content: ReadRun['content'] = [];
  let isError = false;
  const step: FauxResponseFactory = (context) => {
    const last = context.messages.at(-1);
    if (last?.role === 'toolResult') {
      content = last.content;
      isError = last.isError;
      return fauxAssistantMessage('done');
    }
    if (o.whileRunning) void o.whileRunning(runner, conversationId);
    return fauxAssistantMessage(fauxToolCall('read', o.args, { id: callId }), {
      stopReason: 'toolUse',
    });
  };
  const faux = fauxProvider({
    provider: 'pdftest',
    models: [
      {
        id: 'm',
        name: 'm',
        input: o.vision === false ? ['text'] : ['text', 'image'],
        inputLimits: { images: { resize: { maxWidth: 1500, maxHeight: 1600, maxBytes: 999_999 } } },
      },
    ],
  });
  faux.setResponses(Array<FauxResponseFactory>(4).fill(step));
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = await openNodeSqliteStorage(join(o.dir, `${o.id}.sqlite`));
  const reports: unknown[] = [];
  const harness = await Harness.open(
    storage,
    { models, registry, identity: { attribution: null }, onReport: (r) => reports.push(r) },
    ctx,
  );
  try {
    const root = await harness.root(ctx, {
      agent: { model: { provider: 'pdftest', modelId: 'm' } },
    });
    harness.resume();
    await root.submit({ type: 'input', content: 'read it', requestId: 'r1' }, ctx);
    await root.waitForIdle(ctx);
    const watch = await root.watch(ctx, { min: 50, max: 100 });
    const entry = watch.value.entries.find((e) => e.kind === 'pi.tool-result');
    const details = ((entry?.model?.[0] as { details?: unknown } | undefined)?.details ??
      {}) as ReadRun['details'];
    await watch.stop();
    const processes = (db.query('SELECT COUNT(*) AS n FROM tool_processes').get() as { n: number })
      .n;
    return { content, isError, details, reports, processes, callId };
  } finally {
    await harness.close(ctx);
    db.close();
  }
}

export const textOf = (r: ReadRun) => r.content.find((c) => c.type === 'text')?.text ?? '';
export const kinds = (r: ReadRun) => r.content.map((c) => c.type);
