import {
  CardDecisionRequest,
  CardItemEdit,
  MAX_CARD_ITEMS,
  instructionsCharCount,
  type PersonChange,
  type RefusalCode,
} from '@alexagent/protocol';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { HttpDeps } from './app.ts';

const Add = z.strictObject({ text: z.string(), topics: z.array(z.string()) });
const Version = z.number().int().positive();
const Edit = Add.partial().extend({ expectedVersion: Version });
const ForgetAll = z.strictObject({ confirm: z.literal('forget') });
const Revision = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative());
const Decide = CardDecisionRequest.strict().extend({
  items: z.array(CardItemEdit.strict()).max(MAX_CARD_ITEMS).optional(),
});

const badInput = (c: Context) => c.json({ refused: 'bad_input' }, 400);

export function addMemoryRoutes(
  app: Hono,
  { service, memory, settings, log }: Pick<HttpDeps, 'service' | 'memory' | 'settings' | 'log'>,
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

  function validateEdit({
    text,
    topics,
  }: {
    text?: string | undefined;
    topics?: string[] | undefined;
  }): RefusalCode | undefined {
    if (text === undefined && topics === undefined) return undefined;
    const { itemMinChars, itemMaxChars, maxTopics } = settings().memoryLimits;
    if (text !== undefined) {
      const length = instructionsCharCount(text.trim());
      if (length < itemMinChars) return 'too_short';
      if (length > itemMaxChars) return 'too_long';
    }
    if (topics !== undefined) {
      if (topics.length < 1 || topics.length > maxTopics || new Set(topics).size !== topics.length)
        return 'bad_input';
      const known = new Set(memory.topics().map(({ id }) => id));
      if (topics.some((topic) => !known.has(topic))) return 'unknown_topic';
    }
    return undefined;
  }

  function apply(c: Context, change: PersonChange, successStatus: 200 | 201 = 200): Response {
    return respond(c, () => {
      if (change.kind !== 'forget') {
        const refused = validateEdit(change);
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

  const cardsPath = '/api/conversations/:id/memory-cards';
  app.get(cardsPath, (c) => {
    const id = c.req.param('id');
    service.get(id);
    return respond(c, () => {
      const state = memory.conversationState(id);
      const cards = state.cards.filter((card) => card.conversationId === id);
      return c.json(c.req.query('includeLines') === '1' ? { cards, lines: state.lines } : cards);
    });
  });

  app.post(`${cardsPath}/:cardId/decide`, async (c) => {
    const { id, cardId } = c.req.param();
    const parsed = Decide.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return badInput(c);
    service.get(id);
    return respond(c, () => {
      const card = memory
        .conversationState(id)
        .cards.find((card) => card.conversationId === id && card.id === cardId);
      if (!card) return c.json({ refused: 'no_longer_exists' }, 404);
      const decision = parsed.data;
      if (decision.revision === card.revision && decision.items) {
        const seen = new Set<string>();
        for (const edit of decision.items) {
          const item = card.items.find((item) => item.itemId === edit.itemId);
          if (!item || seen.has(edit.itemId)) return badInput(c);
          seen.add(edit.itemId);
          const changesText = edit.text !== undefined || edit.topics !== undefined;
          if (changesText && (!edit.include || item.kind === 'forget')) return badInput(c);
          const refused = validateEdit(edit);
          if (refused) return c.json({ refused }, 422);
        }
      }
      const result = memory.decide(id, cardId, decision);
      return c.json(result, 'conflict' in result ? 409 : 'refused' in result ? 422 : 200);
    });
  });

  app.post('/api/memory/undo/:undoId', (c) =>
    respond(c, () => {
      const result = memory.undo(c.req.param('undoId'));
      return c.json(result, 'refused' in result ? 422 : 200);
    }),
  );
}
