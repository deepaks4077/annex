import { instructionsCharCount, type PersonChange, type RefusalCode } from '@alexagent/protocol';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { HttpDeps } from './app.ts';

const Add = z.strictObject({ text: z.string(), topics: z.array(z.string()) });
const Version = z.number().int().positive();
const Edit = Add.partial().extend({ expectedVersion: Version });
const ForgetAll = z.strictObject({ confirm: z.literal('forget') });
const Revision = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative());

const badInput = (c: Context) => c.json({ refused: 'bad_input' }, 400);

export function addMemoryRoutes(
  app: Hono,
  { memory, settings, log }: Pick<HttpDeps, 'memory' | 'settings' | 'log'>,
): void {
  // Service errors may contain the person's words. Use a fixed message and log code.
  function respond(c: Context, action: () => Response): Response {
    try {
      return action();
    } catch {
      log?.('memory_unavailable');
      return c.json({ error: { code: 'internal', message: 'Couldn’t access memory.' } }, 500);
    }
  }

  function apply(c: Context, change: PersonChange, successStatus: 200 | 201 = 200): Response {
    return respond(c, () => {
      if (change.kind !== 'forget') {
        const { itemMinChars, itemMaxChars, maxTopics } = settings().memoryLimits;
        const { text, topics } = change;
        let refused: RefusalCode | undefined;
        if (text !== undefined) {
          const length = instructionsCharCount(text.trim());
          if (length < itemMinChars) refused = 'too_short';
          else if (length > itemMaxChars) refused = 'too_long';
        }
        if (!refused && topics !== undefined) {
          const known = new Set(memory.topics().map(({ id }) => id));
          if (
            topics.length < 1 ||
            topics.length > maxTopics ||
            new Set(topics).size !== topics.length
          )
            refused = 'bad_input';
          else if (topics.some((topic) => !known.has(topic))) refused = 'unknown_topic';
        }
        if (refused) return c.json({ refused }, 422);
      }
      const result = memory.apply(change);
      return c.json(result, 'conflict' in result ? 409 : 'refused' in result ? 422 : successStatus);
    });
  }

  app.get('/api/memory', (c) =>
    respond(c, () => {
      const { memory: switches, memoryLimits: limits } = settings();
      return c.json({
        ...switches,
        ...memory.view(),
        topics: memory.topics(),
        used: memory.usage(),
        limits,
      });
    }),
  );

  app.post('/api/memory', async (c) => {
    const parsed = Add.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return badInput(c);
    return apply(c, { kind: 'add', ...parsed.data }, 201);
  });

  app.patch('/api/memory/:id', async (c) => {
    const parsed = Edit.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return badInput(c);
    const { text, topics, expectedVersion } = parsed.data;
    return apply(c, {
      kind: 'change',
      memoryId: c.req.param('id'),
      expectedVersion,
      ...(text === undefined ? {} : { text }),
      ...(topics === undefined ? {} : { topics }),
    });
  });

  app.delete('/api/memory/:id', (c) => {
    const values = c.req.queries('expectedVersion');
    const value = values?.[0];
    if (values?.length !== 1 || !value || !/^\d+$/.test(value)) return badInput(c);
    const version = Version.safeParse(Number(value));
    if (!version.success) return badInput(c);
    return apply(c, { kind: 'forget', memoryId: c.req.param('id'), expectedVersion: version.data });
  });

  app.post('/api/memory/forget-all', async (c) => {
    const parsed = ForgetAll.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return badInput(c);
    const revision = Revision.optional().safeParse(c.req.header('X-Memory-Revision'));
    if (!revision.success) return badInput(c);
    return respond(c, () => {
      if (revision.data !== undefined) {
        const current = memory.view();
        if (current.revision !== revision.data)
          return c.json({ conflict: true, count: current.items.length }, 409);
      }
      memory.forgetAll(parsed.data.confirm);
      return c.body(null, 204);
    });
  });
}
