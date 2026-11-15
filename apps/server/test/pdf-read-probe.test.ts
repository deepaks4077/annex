/**
 * can Pi 1.5.2's `wrapTool` extend the built-in
 * `read`'s parameters, and can one tool result carry text plus several images to the model?
 * The model is pi-ai's fake provider (D20: no live model calls). No sandbox: the wrapper here answers
 * the "PDF" call itself, with made-up text and three tiny PNGs, the way the planned PDF branch would.
 */
import { afterAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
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
  Harness,
  wrapTool,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createReadTool } from '@earendil-works/pi-durable/tools';
import { tempDir } from './helpers.ts';

const ctx = BACKGROUND_CONTEXT;
const dir = tempDir();
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// A 1x1 white PNG.
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAG7buVgAAAABJRU5ErkJggg==';

type Seen = {
  readParams?: unknown;
  args?: unknown;
  toolResult?: readonly { type: string }[];
};

async function run(withStructuredSchema: boolean) {
  const seen: Seen = {};
  const read = createReadTool() as unknown as ToolRegistration;
  const params = read.parameters as { properties: Record<string, unknown> };
  const extended = {
    ...params,
    properties: {
      ...params.properties,
      pages: { type: 'string', description: 'PDF pages, e.g. "3", "1-5", "10-12,40"' },
    },
  };
  const wrapped = wrapTool(read, (pi) => ({
    ...pi,
    description: `${pi.description} Also reads PDFs.`,
    parameters: extended,
    ...(withStructuredSchema ? { structuredOutputSchema: {} } : {}),
    execute: (args, api, context) => {
      seen.args = args;
      const a = args as { path: string; pages?: string };
      if (!a.path.endsWith('.pdf')) return pi.execute(args, api, context);
      return Promise.resolve({
        output: [
          {
            type: 'text',
            text: '--- Page 1 of 3 ---\nmade-up text\n--- Page 2 of 3 (scanned) ---',
          },
          { type: 'image', data: PNG, mimeType: 'image/png' },
          { type: 'image', data: PNG, mimeType: 'image/png' },
          { type: 'image', data: PNG, mimeType: 'image/png' },
        ],
        ...(withStructuredSchema ? { structuredOutput: { pages: 3 } } : {}),
      });
    },
  }));
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'pi-read', tools: [read] }));
  registry.install(defineExtension({ name: 'pdf', wraps: [wrapped] }));

  const step: FauxResponseFactory = (context) => {
    const last = context.messages.at(-1);
    if (last?.role === 'toolResult') {
      seen.toolResult = last.content;
      return fauxAssistantMessage('done');
    }
    // Pi sends the offered tools as a system message's `toolsAdded`.
    const offered = context.messages.flatMap(
      (m) => (m as { toolsAdded?: { name: string; parameters: unknown }[] }).toolsAdded ?? [],
    );
    seen.readParams = offered.find((t) => t.name === 'read')?.parameters;
    return fauxAssistantMessage(
      fauxToolCall('read', { path: '/work/a.pdf', pages: '1-3' }, { id: 'call-1' }),
      { stopReason: 'toolUse' },
    );
  };
  const faux = fauxProvider({
    provider: 'pdfprobe',
    models: [{ id: 'm', name: 'm', input: ['text', 'image'] }],
  });
  faux.setResponses(Array<FauxResponseFactory>(10).fill(step));
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = await openNodeSqliteStorage(
    join(dir, `p-${String(withStructuredSchema)}.sqlite`),
  );
  const reports: unknown[] = [];
  const harness = await Harness.open(
    storage,
    { models, registry, identity: { attribution: null }, onReport: (r) => reports.push(r) },
    ctx,
  );
  const root = await harness.root(ctx, {
    agent: { model: { provider: 'pdfprobe', modelId: 'm' } },
  });
  harness.resume();
  await root.submit({ type: 'input', content: 'read the pdf', requestId: 'r1' }, ctx);
  await root.waitForIdle(ctx);
  await harness.close(ctx);
  return { seen, reports };
}

test('wrapTool extends read with `pages`, and one result carries text + 3 images', async () => {
  const { seen, reports } = await run(false);
  const props = (seen.readParams as { properties: Record<string, unknown> }).properties;
  expect(Object.keys(props)).toEqual(['path', 'offset', 'limit', 'pages']);
  expect(seen.args).toEqual({ path: '/work/a.pdf', pages: '1-3' });
  expect(seen.toolResult?.map((c) => c.type)).toEqual(['text', 'image', 'image', 'image']);
  // Pi's read declares a structuredOutputSchema (text or one image). A result without a matching
  // structuredOutput still reaches the model, but Pi reports an extension error for the wrapper.
  expect(reports).toMatchObject([{ kind: 'extension_error', extension: 'pdf' }]);
});

test('replacing structuredOutputSchema keeps the program-facing value valid', async () => {
  const { seen, reports } = await run(true);
  expect(seen.toolResult?.map((c) => c.type)).toEqual(['text', 'image', 'image', 'image']);
  expect(reports).toEqual([]);
});
