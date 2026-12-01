import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ConversationSummary, SendMessageRequest } from '@alexagent/protocol';
import { ConversationService } from '../src/conversations/service.ts';
import * as memoryTool from '../src/harness/memory-tool.ts';
import { decisionRequestId } from '../src/memory/cards.ts';
import * as memoryWrite from '../src/memory/write.ts';
import {
  closeMemoryApps,
  idleAfter,
  piEntries,
  say,
  sendAndIdle,
  startMemoryApp,
  waitFor,
} from './memory-test-app.ts';
import {
  modelReply,
  modelWire,
  pauseOtherCall,
  pauseOtherTool,
  REAL_MODEL,
  wireParts,
} from './memory-wire-fixture.ts';
import {
  addMemory,
  BISCUIT,
  cardPath,
  clock,
  decide,
  latestWords,
  memoryCall,
  nextCard,
  proposeOnce,
  rows,
  toolReply,
  TURN_END,
} from './memory-write-fixture.ts';

afterEach(closeMemoryApps);

const openCardText = (id: string) =>
  'Shown to the person as a card (' +
  id +
  "). It is NOT saved yet: don't say it's saved. Your reply ends here; their decision will be sent to you as a message.";
const waiting = 'Your reply has ended; the card is waiting for the person.';

test('ME-42 and ME-21: Alex answers before the card, then hears Save without claiming an early save', async () => {
  const question = "I'm allergic to penicillin. What can I take for a headache?";
  const prelude = 'A pharmacist can help choose an option for your headache.';
  const resumed = 'I received your decision and can carry on.';
  const fact = 'The person is allergic to penicillin.';
  const wire = modelWire((_body, count) =>
    count === 1
      ? modelReply(prelude, { tool: memoryCall(addMemory(fact, ['health'])) })
      : modelReply(resumed),
  );
  const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
  const id = await app.create(REAL_MODEL);
  const events = await app.connect(id);
  await sendAndIdle(app, id, events, question);
  const card = await nextCard(events);
  const before = (await app.connect(id)).snapshot;
  expect(before.items.filter(({ role }) => role === 'assistant')).toMatchObject([
    { text: prelude, status: 'done' },
  ]);
  const answerAt = before.items.findIndex(({ text }) => text === prelude);
  const cardAt = before.items.findIndex(({ step }) => step?.toolCallId === card.toolCallId);
  expect(answerAt).toBeGreaterThanOrEqual(0);
  expect(cardAt).toBeGreaterThan(answerAt);
  expect(before.live).toMatchObject({ running: false, failure: null });
  expect(wire.calls).toHaveLength(1);
  expect((await app.view()).items).toEqual([]);

  expect((await decide(app, id, card)).status).toBe('accepted');
  await idleAfter(events, decisionRequestId(card.id));
  expect(wire.calls).toHaveLength(2);
  expect(toolReply(wire.calls[1])).toBe(openCardText(card.id));
  expect(wireParts(wire.calls[1]?.messages.at(-1))).toEqual([
    'Memory card ' + card.id + ': accepted.',
  ]);
  expect(wireParts(wire.calls[1]?.messages.find(({ role }) => role === 'user'))[0]).toContain(fact);
  expect((await app.view()).items).toMatchObject([{ text: fact }]);
  expect((await app.connect(id)).snapshot.items.at(-1)).toMatchObject({
    text: resumed,
    status: 'done',
  });
});

test('ME-8: typing beside a waiting card leaves it open and a later Save resumes Alex', async () => {
  const time = clock();
  const { app, id, events, run, wire } = await proposeOnce(addMemory(BISCUIT), {
    overrides: { now: time.now },
  });
  const list = await app.connectList();
  await run();
  const card = await nextCard(events);
  await list.until(
    (e) =>
      e.type === 'upsert' &&
      e.conversation.id === id &&
      e.conversation.status === 'idle' &&
      e.conversation.needsMemoryDecision === true,
  );
  expect(wire.calls).toHaveLength(1);

  await say(app, id, events, 'A new question while the card is open.');
  expect(wire.calls).toHaveLength(2);
  expect((await app.connect(id)).snapshot.memoryCards).toEqual([card]);

  time.advance(1_000);
  const other = await app.create(REAL_MODEL);
  const first = (await app.connectList()).snapshot.conversations;
  const title = first.find((c) => c.id === id)?.title;
  expect(first[0]?.id).toBe(other);
  expect(title).toBe('Please consider a memory.');

  time.advance(1_000);
  await decide(app, id, card);
  await idleAfter(events, decisionRequestId(card.id));
  const after = (await app.connectList()).snapshot.conversations[0];
  expect(after).toMatchObject({
    id,
    title,
    lastActiveAt: time.now().toISOString(),
    status: 'idle',
  });
  expect(after?.needsMemoryDecision).not.toBe(true);
  expect(wire.calls).toHaveLength(3);
  expect(wireParts(wire.calls[2]?.messages.at(-1))).toEqual([
    'Memory card ' + card.id + ': accepted.',
  ]);
});

test('a queued decision keeps its own outcome, while its note retains other eligible changes', async () => {
  const typedEntered = Promise.withResolvers<undefined>();
  const releaseTyped = Promise.withResolvers<Response>();
  const wire = modelWire((body) => {
    const words = latestWords(body);
    if (words === 'Propose an older card.')
      return modelReply('', {
        tool: memoryCall(addMemory('Keeps spare pencils by the door.'), 'call_older'),
      });
    if (words === 'Propose another card.')
      return modelReply('', { tool: memoryCall(addMemory(BISCUIT), 'call_newer') });
    if (words === 'Keep working.') {
      typedEntered.resolve(undefined);
      return releaseTyped.promise;
    }
    return modelReply(TURN_END);
  });
  const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
  const id = await app.create(REAL_MODEL);
  const events = await app.connect(id);
  await sendAndIdle(app, id, events, 'Propose an older card.');
  const older = await nextCard(events);
  await sendAndIdle(app, id, events, 'Propose another card.');
  const card = await nextCard(events, ({ id: cardId }) => cardId !== older.id);
  const requestId = decisionRequestId(card.id);
  await app.send(id, 'Keep working.');
  try {
    await typedEntered.promise;
    // A pre-MEM-4 outcome remains eligible for the next message's change note.
    using db = new Database(app.dir + '/app.sqlite');
    db.query(
      "UPDATE memory_cards SET status = 'declined', outcome_noted_request = NULL, followup_sent_at = ? WHERE id = ?",
    ).run(new Date().toISOString(), older.id);
    await app.add('Keeps an empty notebook on the hall shelf.');
    await decide(app, id, card);
    await events.until(
      (event) =>
        event.type === 'live' && event.queued.some((message) => message.requestId === requestId),
    );
    expect(wire.calls).toHaveLength(3);
    expect(rows(app, 'SELECT id, outcome_noted_request FROM memory_cards')).toContainEqual({
      id: card.id,
      outcome_noted_request: requestId,
    });
    releaseTyped.resolve(modelReply('Finished the typed request.'));
    await idleAfter(events, requestId);

    const resumed = wireParts(wire.calls[3]?.messages.at(-1));
    expect(resumed).toHaveLength(2);
    expect(resumed[0]).toContain('The person declined a memory you suggested here.');
    expect(resumed[1]).toBe('Memory card ' + card.id + ': accepted.');
    expect(resumed[0]).toContain('Keeps an empty notebook');
    expect(resumed[0]).not.toContain('The person accepted a memory suggestion here.');
    expect(resumed[0]).not.toContain(BISCUIT);
    expect(
      (await app.connect(id)).snapshot.memoryLines.find(
        (line) => line.kind === 'changed' && line.requestId === requestId,
      ),
    ).toMatchObject({ added: 1 });
  } finally {
    releaseTyped.resolve(modelReply(TURN_END));
  }
});

test('an invalid and a valid step refused by the card guard never reach the memory failure cap', async () => {
  const guard = memoryTool.createMemoryWriteGuard();
  const factory = spyOn(memoryTool, 'createMemoryWriteGuard').mockReturnValue(guard);
  const fail = spyOn(guard, 'afterFailure');
  const marked = spyOn(guard, 'cardShown');
  const valid = memoryCall(addMemory('Keeps unused stationery in a drawer.'), 'call_guard_valid');
  const invalid = { name: 'memory_write', id: 'call_guard_invalid', args: { changes: 'invalid' } };
  const wire = modelWire((_body, count) => {
    if (count === 1) return modelReply('', { tool: { ...invalid, id: 'call_earlier_invalid' } });
    if (count === 2)
      return modelReply('', { tools: [memoryCall(addMemory(BISCUIT)), pauseOtherCall] });
    if (count === 3) return modelReply('', { tools: [valid, invalid] });
    return modelReply('Unexpected continuation.');
  });
  try {
    const app = await startMemoryApp({
      useOpenRouter: true,
      allowFixtureTools: [pauseOtherCall.name],
      overrides: { fetch: wire.fetch, hostTools: [pauseOtherTool] },
    });
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    await sendAndIdle(app, id, events, 'Suggest a memory with a second step.');
    expect(wire.calls).toHaveLength(3);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(marked).toHaveBeenCalledTimes(1);
    const [first, turn] = marked.mock.calls[0] ?? [];
    expect(first).toBeDefined();
    expect(guard.afterCard(first, (turn ?? 0) + 1)).toBe(false);
    const records = piEntries(app.piPath(id)).map(({ record }) => record);
    for (const call of [valid, invalid]) {
      const results = records.filter(
        (record) => record.includes('pi.tool-result') && record.includes(call.id),
      );
      expect(results).toHaveLength(1);
      expect(results[0]).toContain(waiting);
    }
    expect(rows(app, 'SELECT id FROM memory_cards')).toHaveLength(1);
  } finally {
    factory.mockRestore();
  }
});

for (const kind of ['automatic save', 'refusal', 'already saved'] as const) {
  test(kind + ' continues the same reply after memory_write', async () => {
    const input = kind === 'refusal' ? addMemory('short') : addMemory(BISCUIT);
    const { app, id, events, run, wire } = await proposeOnce(input);
    await app.settings({ memory: { askFirst: false } });
    if (kind === 'already saved') await app.add(BISCUIT);
    await run();
    expect(wire.calls).toHaveLength(2);
    const prefix = {
      'automatic save': 'Saved as ',
      refusal: 'Too short',
      'already saved': 'Already saved as ',
    }[kind];
    expect(toolReply(wire.calls[1])).toStartWith(prefix);
    expect((await app.connect(id)).snapshot.items.at(-1)).toMatchObject({
      text: TURN_END,
      status: 'done',
    });
    expect(events.events.some((e) => e.type === 'memory.card')).toBe(false);
  });
}

for (const resolution of ['memory off', 'Forget everything', 'deleted memory'] as const) {
  test(resolution + ' sends no decision message', async () => {
    const wire = modelWire(() =>
      modelReply('', {
        tool: memoryCall(
          resolution === 'Forget everything'
            ? addMemory('Keeps pencils beside the door.')
            : {
                changes: [{ kind: 'forget', memoryId }],
              },
        ),
      }),
    );
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const memory = await app.add(BISCUIT);
    const memoryId = memory.id;
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    await sendAndIdle(app, id, events, 'Suggest forgetting the stored detail.');
    const card = await nextCard(events);
    if (resolution === 'memory off') {
      await app.settings({ memory: { enabled: false } });
      const refused = await app.request('POST', cardPath(id, card.id), {
        accept: true,
        revision: card.revision,
      });
      expect(refused.status).toBe(422);
      expect(await refused.json()).toEqual({ refused: 'memory_off' });
    } else if (resolution === 'Forget everything') {
      expect((await app.request('POST', '/api/memory/forget-all', { confirm: 'forget' })).ok).toBe(
        true,
      );
    } else await app.forget(memory);
    const current = (await app.connect(id)).snapshot.memoryCards[0];
    expect(current?.status).toBe(
      ({ 'memory off': 'open', 'Forget everything': 'closed', 'deleted memory': 'gone' } as const)[
        resolution
      ],
    );
    expect(rows(app, 'SELECT followup_sent_at, outcome_noted_request FROM memory_cards')).toEqual([
      { followup_sent_at: null, outcome_noted_request: null },
    ]);
    expect(wire.calls).toHaveLength(1);
    expect(
      piEntries(app.piPath(id)).some(({ record }) => record.includes('Memory card ' + card.id)),
    ).toBe(false);
  });
}

test('a double click and a resend of a committed decision post one text-free message', async () => {
  const { app, id, events, run } = await proposeOnce(addMemory(BISCUIT));
  await run();
  const card = await nextCard(events);
  const requestId = decisionRequestId(card.id);
  const text = 'Memory card ' + card.id + ': accepted.';
  expect(SendMessageRequest.safeParse({ requestId, content: text }).success).toBe(true);
  const post = () =>
    app.request('POST', cardPath(id, card.id), { accept: true, revision: card.revision });
  const responses = await Promise.all([post(), post()]);
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect((await post()).status).toBe(409);
  await idleAfter(events, requestId);
  const decided = () => rows<{ followup_sent_at: string }>(app, 'SELECT * FROM memory_cards')[0];
  await waitFor(() => !!decided()?.followup_sent_at, 'the follow-up receipt');
  expect(decided()).toMatchObject({ outcome_noted_request: requestId });
  expect(JSON.stringify(decided())).not.toContain('Biscuit');
  expect(JSON.stringify(rows(app, 'SELECT * FROM memory_card_items'))).not.toContain('Biscuit');
  expect(app.logs.join('\n')).not.toContain('Biscuit');
  await app.close();
  // The process stopped after Pi accepted the message but before Memory recorded that receipt.
  {
    using db = new Database(app.dir + '/app.sqlite');
    db.run('UPDATE memory_cards SET followup_sent_at = NULL');
  }
  const wire = modelWire();
  const reopened = await startMemoryApp({
    config: { dataDir: app.dir },
    useOpenRouter: true,
    overrides: { fetch: wire.fetch },
  });
  const after = await reopened.connect(id);
  expect(wire.calls).toHaveLength(0);
  expect(after.snapshot.items.filter((item) => item.requestId === requestId)).toMatchObject([
    { role: 'user', text },
  ]);
  const messages = piEntries(app.piPath(id)).filter(
    ({ record }) => record.includes('app.user') && record.includes(requestId),
  );
  expect(messages).toHaveLength(1);
  expect(messages[0]?.record).toContain(text);
  expect(JSON.stringify(rows(reopened, 'SELECT * FROM memory_cards'))).not.toContain('Biscuit');
  expect(
    rows<{ followup_sent_at: string }>(reopened, 'SELECT followup_sent_at FROM memory_cards')[0]
      ?.followup_sent_at,
  ).toBeTruthy();
});

test('a follow-up send failure is text-free and startup recovers the committed decision once', async () => {
  const { app, id, events, run } = await proposeOnce(addMemory(BISCUIT));
  await run();
  const card = await nextCard(events);
  const failure = spyOn(ConversationService.prototype, 'send').mockRejectedValueOnce(
    new Error(BISCUIT),
  );
  try {
    expect((await decide(app, id, card, { accept: false })).status).toBe('declined');
    await waitFor(
      () => app.logs.some((line) => line.includes('memory_followup_not_sent')),
      'the fixed send failure log',
    );
  } finally {
    failure.mockRestore();
  }
  expect(app.logs.join('\n')).not.toContain('Biscuit');
  expect(rows(app, 'SELECT followup_sent_at FROM memory_cards')).toEqual([
    { followup_sent_at: null },
  ]);
  await app.close();
  const wire = modelWire();
  const reopened = await startMemoryApp({
    config: { dataDir: app.dir },
    useOpenRouter: true,
    overrides: { fetch: wire.fetch },
    deferBoot: true,
  });
  const after = await reopened.connect(id);
  await reopened.boot();
  await idleAfter(after, decisionRequestId(card.id));
  expect(wire.calls).toHaveLength(1);
  expect(wireParts(wire.calls[0]?.messages.at(-1))).toEqual([
    'Memory card ' + card.id + ': declined.',
  ]);
  await reopened.boot();
  expect(wire.calls).toHaveLength(1);
});

test('upgrading leaves already decided cards asleep and preserves their pending legacy note', async () => {
  const { app, id, events, run } = await proposeOnce(addMemory(BISCUIT));
  await run();
  const card = await nextCard(events);
  await app.close();
  {
    using db = new Database(app.dir + '/app.sqlite');
    db.run('ALTER TABLE memory_cards DROP COLUMN followup_sent_at');
    db.query(
      "UPDATE memory_cards SET status = 'declined', decided_at = '2026-11-30T00:00:00.000Z' WHERE id = ?",
    ).run(card.id);
    db.query('UPDATE memory_card_items SET text = NULL WHERE card_id = ?').run(card.id);
  }
  const wire = modelWire();
  const upgraded = await startMemoryApp({
    config: { dataDir: app.dir },
    useOpenRouter: true,
    overrides: { fetch: wire.fetch },
  });
  const after = await upgraded.connect(id);
  expect(wire.calls).toHaveLength(0);
  expect(
    rows(upgraded, 'SELECT followup_sent_at, outcome_noted_request FROM memory_cards'),
  ).toEqual([{ followup_sent_at: '2026-11-30T00:00:00.000Z', outcome_noted_request: null }]);
  await say(upgraded, id, after, 'A typed message after upgrading.');
  const [note, ...words] = wireParts(wire.calls[0]?.messages.at(-1));
  expect(note).toContain('The person declined a memory you suggested here.');
  expect(words).toEqual(['A typed message after upgrading.']);
});

test('a conversation summary without the new memory flag still validates', () => {
  const old = {
    id: 'conversation',
    title: 'Old conversation',
    model: REAL_MODEL,
    status: 'idle' as const,
    createdAt: '2026-11-30T00:00:00Z',
    lastActiveAt: '2026-11-30T00:00:00Z',
    preview: null,
  };
  expect(ConversationSummary.parse(old)).toEqual(old);
});

test('several cards decided during a typed reply queue one message per card in order', async () => {
  const requested = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<Response>();
  const wire = modelWire((_body, count) => {
    if (count === 1) return modelReply('', { tool: memoryCall(addMemory(BISCUIT), 'call_first') });
    if (count === 2)
      return modelReply('', {
        tool: memoryCall(addMemory('Keeps spare books in the hall.'), 'call_second'),
      });
    if (count === 3) {
      requested.resolve(undefined);
      return release.promise;
    }
    return modelReply(TURN_END);
  });
  const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
  const id = await app.create(REAL_MODEL);
  const events = await app.connect(id);
  await sendAndIdle(app, id, events, 'Suggest the first card.');
  const first = await nextCard(events);
  await sendAndIdle(app, id, events, 'Suggest the second card.');
  const second = await nextCard(events, ({ id: cardId }) => cardId !== first.id);
  await app.send(id, 'Keep answering while I decide.');
  try {
    await requested.promise;
    await decide(app, id, second, { accept: false });
    await decide(app, id, first);
    const requestIds = [decisionRequestId(second.id), decisionRequestId(first.id)];
    const queued = await events.until(
      (event) => event.type === 'live' && event.queued.length === 2,
      4_000,
    );
    if (queued.type !== 'live') throw new Error('Missing queued decisions');
    expect(queued.queued.map(({ requestId }) => requestId)).toEqual(requestIds);
    expect(wire.calls).toHaveLength(3);
    release.resolve(modelReply('Finished the typed reply.'));
    await idleAfter(events, decisionRequestId(first.id));
    const transcript = (await app.connect(id)).snapshot.items;
    const decisions = transcript.filter(
      ({ requestId }) => requestId && requestIds.includes(requestId),
    );
    expect(decisions.map(({ text }) => text)).toEqual([
      'Memory card ' + second.id + ': declined.',
      'Memory card ' + first.id + ': accepted.',
    ]);
    expect((await app.view()).items.map(({ text }) => text)).toEqual([BISCUIT]);
  } finally {
    release.resolve(modelReply(TURN_END));
  }
});

test('a memory decision preserves the default-looking title and uses the pinned request UUID', async () => {
  const expected = '8b88b9f0-f7e2-835e-b8e9-4646006bc014';
  const newId = memoryWrite.newId;
  const pin = spyOn(memoryWrite, 'newId').mockImplementation((prefix) =>
    prefix === 'c' ? 'c_mem4_pin' : newId(prefix),
  );
  const wire = modelWire((_body, count) =>
    count === 1 ? modelReply('', { tool: memoryCall(addMemory(BISCUIT)) }) : modelReply(TURN_END),
  );
  try {
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    await sendAndIdle(app, id, events, 'New conversation');
    const card = await nextCard(events);
    expect(card.id).toBe('c_mem4_pin');
    expect((await app.connect(id)).snapshot.conversation.title).toBe('New conversation');
    await decide(app, id, card, { accept: false });
    const decision = await events.until(
      (event) => event.type === 'item' && event.item.text === 'Memory card c_mem4_pin: declined.',
    );
    if (decision.type !== 'item') throw new Error('Missing decision transcript entry');
    // SHA-256 of the UTF-8 namespaced key, truncated and stamped with UUIDv8 version and variant.
    expect(decision.item.requestId).toBe(expected);
    await idleAfter(events, expected);
    using db = new Database(app.piPath(id), { readonly: true });
    expect(
      db
        .query("SELECT status FROM submissions WHERE json_extract(record, '$.requestId') = ?")
        .get(expected),
    ).toEqual({ status: 'done' });
    expect((await app.connect(id)).snapshot.conversation.title).toBe('New conversation');
  } finally {
    pin.mockRestore();
  }
});

for (const ending of ['Stop', 'Stop before receipt', 'quit while queued'] as const) {
  test(ending + ' preserves the outcome of a decision queued behind a typed reply', async () => {
    const accept = ending !== 'Stop before receipt';
    const typed = Promise.withResolvers<undefined>();
    const wire = modelWire((_body, count, signal) => {
      if (count === 1) return modelReply('', { tool: memoryCall(addMemory(BISCUIT)) });
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Offline fixture stopped')), {
          once: true,
        });
        typed.resolve(undefined);
      });
    });
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    await sendAndIdle(app, id, events, 'Suggest a detail.');
    const card = await nextCard(events);
    const requestId = decisionRequestId(card.id);
    await app.send(id, 'Hold this reply while I click Save.');
    await typed.promise;
    expect((await decide(app, id, card, { accept })).status).toBe(accept ? 'accepted' : 'declined');
    await events.until(
      (event) => event.type === 'live' && event.queued.some((item) => item.requestId === requestId),
    );
    await waitFor(
      () =>
        rows<{ request_id: string }>(app, 'SELECT request_id FROM send_requests').some(
          (row) => row.request_id === requestId,
        ),
      'the queued send receipt',
    );
    const receipts = () =>
      rows(app, 'SELECT followup_sent_at, outcome_noted_request FROM memory_cards');
    expect(receipts()).toEqual([{ followup_sent_at: null, outcome_noted_request: requestId }]);
    if (ending !== 'quit while queued') {
      expect((await app.request('POST', '/api/conversations/' + id + '/abort')).status).toBe(204);
      expect(receipts()).toEqual([{ followup_sent_at: null, outcome_noted_request: null }]);
      const [row] = rows<{ followup_withdrawn_at: string }>(
        app,
        'SELECT followup_withdrawn_at FROM memory_cards',
      );
      expect(row?.followup_withdrawn_at).toBeTruthy();
      expect(
        (await app.connect(id)).snapshot.items.some((item) => item.requestId === requestId),
      ).toBe(false);
    }
    await app.close();
    if (ending === 'Stop before receipt') {
      // Simulate the gap between Pi's durable withdrawal and Annex recording it.
      using db = new Database(app.dir + '/app.sqlite');
      db.query(
        'UPDATE memory_cards SET followup_withdrawn_at = NULL, outcome_noted_request = ?',
      ).run(requestId);
    }
    const resumed = modelWire();
    const reopened = await startMemoryApp({
      config: { dataDir: app.dir },
      useOpenRouter: true,
      deferBoot: true,
      overrides: { fetch: resumed.fetch },
    });
    const after = await reopened.connect(id);
    await reopened.boot();
    if (ending === 'quit while queued') {
      await idleAfter(after, requestId);
      const snapshot = (await reopened.connect(id)).snapshot;
      expect(snapshot.items.filter((item) => item.requestId === requestId)).toHaveLength(1);
      expect(wireParts(resumed.calls.at(-1)?.messages.at(-1)).at(-1)).toBe(
        'Memory card ' + card.id + ': accepted.',
      );
      const [row] = rows<{ followup_sent_at: string }>(
        reopened,
        'SELECT followup_sent_at FROM memory_cards',
      );
      expect(row?.followup_sent_at).toBeTruthy();
    } else {
      expect(resumed.calls).toHaveLength(0);
      const next = await say(reopened, id, after, 'What happened while I was away?');
      const [note, words] = wireParts(resumed.calls[0]?.messages.at(-1));
      expect(note).toContain(
        accept
          ? 'The person accepted a memory suggestion here.'
          : 'The person declined a memory you suggested here.',
      );
      expect(words).toBe('What happened while I was away?');
      expect(resumed.calls).toHaveLength(1);
      expect(
        rows(reopened, 'SELECT followup_sent_at, outcome_noted_request FROM memory_cards'),
      ).toEqual([{ followup_sent_at: null, outcome_noted_request: next.requestId }]);
    }
    expect((await reopened.view()).items.map(({ text }) => text)).toEqual(accept ? [BISCUIT] : []);
  });
}
