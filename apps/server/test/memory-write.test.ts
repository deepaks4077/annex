import { afterEach, expect } from 'bun:test';
import { readdirSync } from 'node:fs';
import { ConversationSummary, DEFAULT_MEMORY_LIMITS } from '@alexagent/protocol';
import { decisionRequestId } from '../src/memory/cards.ts';
import { wipeFolders } from '../src/setup/remove-all.ts';
import { expectNoMemoryBlock } from './memory-block-assertions.ts';
import {
  closeMemoryApps,
  idleAfter,
  memoryCards,
  memoryTool,
  memoryWrite,
  piBytes,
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
  wireSystems,
} from './memory-wire-fixture.ts';
import {
  addMemory,
  appBytes,
  BISCUIT,
  captureConsole,
  clock,
  decide,
  latestWords,
  memoryCall,
  nextAuto,
  nextCard,
  proposeOnce,
  rows,
  TOOL_CALL,
  toolReply,
  TURN_END,
  undoPath,
} from './memory-write-fixture.ts';
import { spiedSandbox } from './tool-helpers.ts';

afterEach(closeMemoryApps);

const FACT = 'Prefers the window seat on trains.';
const OTHER_FACT = 'Likes oat biscuits with afternoon tea.';
const NOTE = '<annex-memory-changes>';
const SNAPSHOT = '<annex-memory>';

// “The whole loop”; point 10 scripted remember and forget; reconnecting.
memoryCards(
  'scripted remember and forget pause, then the scripted model answers their decision messages',
  async () => {
    const app = await startMemoryApp();
    const id = await app.create();
    const events = await app.connect(id);
    const seeded = await app.add(OTHER_FACT);
    await say(app, id, events, 'Start with the current list.');
    const revised = await app.edit(seeded, 'Likes ginger biscuits with afternoon tea.');
    await sendAndIdle(app, id, events, 'remember ' + FACT);
    const card = await nextCard(events);
    expect(card).toMatchObject({
      conversationId: id,
      status: 'open',
      kind: 'single',
      items: [{ kind: 'add', text: FACT }],
    });
    expect(await app.view()).toMatchObject({ items: [revised] });
    const rememberRequest = JSON.stringify(
      app.scriptedRequests.find((messages) =>
        messages.some(
          (message) =>
            message.role === 'user' && JSON.stringify(message.content).includes('remember ' + FACT),
        ),
      ),
    );
    expect(rememberRequest).toContain(SNAPSHOT);
    expect(rememberRequest).toContain(NOTE);

    const accepted = await decide(app, id, card);
    const saved = (await app.view()).items.find((item) => item.text === FACT);
    if (!saved) throw new Error('The accepted memory is missing');
    expect(accepted.status).toBe('accepted');
    expect(JSON.stringify(accepted)).not.toContain(FACT);

    await idleAfter(events, decisionRequestId(card.id));
    await sendAndIdle(app, id, events, 'forget ' + saved.id);
    const forget = await nextCard(events, (current) => current.id !== card.id);
    expect(forget).toMatchObject({
      status: 'open',
      items: [{ kind: 'forget', memoryId: saved.id, oldText: FACT }],
    });
    expect((await app.view()).items).toContainEqual(saved);
    expect(
      events.events.some(
        (event) =>
          event.type === 'item' &&
          event.item.role === 'assistant' &&
          event.item.text === 'Done. I’ll use your updated memory.',
      ),
    ).toBe(true);
    const acceptedRequest = app.scriptedRequests.find((messages) =>
      messages.some(
        ({ role, content }) =>
          role === 'user' &&
          JSON.stringify(content).includes('Memory card ' + card.id + ': accepted.'),
      ),
    );
    expect(JSON.stringify(acceptedRequest?.find(({ role }) => role === 'user'))).toContain(
      '- [' + saved.id + '] ' + FACT,
    );
    expect(JSON.stringify(acceptedRequest)).not.toContain(
      'The person accepted a memory suggestion here.',
    );
    await decide(app, id, forget);
    await idleAfter(events, decisionRequestId(forget.id));
    expect((await app.view()).items).toEqual([revised]);
    const reopened = await app.connect(id);
    expect(reopened.snapshot.memoryCards.map(({ status }) => status)).toEqual([
      'accepted',
      'accepted',
    ]);
    expect(reopened.snapshot.pendingApprovals).toEqual([]);
    const entries = piEntries(app.piPath(id)).map(({ record }) => record);
    expect(entries.some((record) => record.includes('memory_write') && record.includes(FACT))).toBe(
      true,
    );
    expect(entries.filter((record) => record.includes('app.user')).join('\n')).not.toContain(NOTE);

    const fresh = await app.create();
    for (const [conversation, stream] of [
      [id, reopened],
      [fresh, await app.connect(fresh)],
    ] as const) {
      await say(app, conversation, stream, 'What preferences are currently saved?');
      const request = app.scriptedRequests.at(-1);
      const blocks = request
        ?.filter((message) => message.role === 'user')
        .flatMap(({ content }) => (typeof content === 'string' ? [] : content))
        .filter((part) => part.type === 'text')
        .map(({ text }) => text)
        .filter((text) => text.startsWith(SNAPSHOT) || text.startsWith(NOTE));
      expect(blocks?.find((text) => text.startsWith(SNAPSHOT))).toContain(revised.text);
      expect(blocks?.join('\n')).not.toContain(FACT);
      if (conversation === fresh)
        expectNoMemoryBlock(JSON.stringify(request), 'annex-memory-changes');
    }
  },
);

// “The whole loop”, “Another conversation” and “Both model modes” on the real provider wire.
for (const midConversation of [false, true]) {
  memoryCards(
    'an accepted card reaches its own and other conversations with system mode ' +
      String(midConversation),
    async () => {
      const wire = modelWire((body) =>
        latestWords(body) === 'Propose a preference.' && body.messages.at(-1)?.role === 'user'
          ? modelReply('', { tool: memoryCall(addMemory(FACT)) })
          : modelReply(TURN_END),
      );
      const app = await startMemoryApp({
        useOpenRouter: true,
        midConversation,
        overrides: { fetch: wire.fetch },
      });
      const a = await app.create(REAL_MODEL);
      const b = await app.create(REAL_MODEL);
      const eventsA = await app.connect(a);
      const eventsB = await app.connect(b);
      await say(app, b, eventsB, 'First words in B.');
      await sendAndIdle(app, a, eventsA, 'Propose a preference.');
      const card = await nextCard(eventsA);
      expect(card.toolCallId).toBe(TOOL_CALL);
      expect(wire.calls).toHaveLength(2);
      expect((await app.view()).items).toEqual([]);
      const beforeB = piEntries(app.piPath(b));
      await decide(app, a, card);
      await idleAfter(eventsA, decisionRequestId(card.id));
      expect(wire.calls).toHaveLength(3);
      expect(piEntries(app.piPath(b))).toEqual(beforeB);
      const [saved] = (await app.view()).items;
      if (!saved) throw new Error('Missing accepted memory');

      const note = 'New: [' + saved.id + '] ' + FACT;
      const resumed = wire.calls[2];
      expect(toolReply(resumed)).toBe(
        'Shown to the person as a card (' +
          card.id +
          "). It is NOT saved yet: don't say it's saved. Your reply ends here; their decision will be sent to you as a message.",
      );
      const [resumedSnapshot, ...resumedWords] = wireParts(
        resumed?.messages.find(({ role }) => role === 'user'),
      );
      expect(resumedSnapshot).toContain('- [' + saved.id + '] ' + FACT);
      expect(resumedWords).toEqual(['Propose a preference.']);
      expect(wireParts(resumed?.messages.at(-1))).toEqual([
        'Memory card ' + card.id + ': accepted.',
      ]);
      expect(wireSystems(resumed)).toEqual(wireSystems(wire.calls[1]));
      expect(wireSystems(resumed).join('\n')).not.toContain(FACT);

      await say(app, b, eventsB, 'Next words in B.');
      const other = wire.calls.at(-1);
      const [otherSnapshot, ...otherWords] = wireParts(
        other?.messages.find(({ role }) => role === 'user'),
      );
      expect(otherSnapshot).toContain('- [' + saved.id + '] ' + FACT);
      expect(otherWords).toEqual(['First words in B.']);
      const [change, ...nextWords] = wireParts(other?.messages.at(-1));
      expect(change).toContain(note);
      expect(nextWords).toEqual(['Next words in B.']);
      for (const id of [a, b]) {
        const disk = piBytes(app.piPath(id));
        expect(disk.includes(note)).toBe(false);
        expect(disk.includes('- [' + saved.id + '] ' + FACT)).toBe(false);
      }
      const c = await app.create(REAL_MODEL);
      await say(app, c, await app.connect(c), 'First words in C.');
      const current = wire.calls.at(-1);
      const [firstSnapshot, ...firstWords] = wireParts(
        current?.messages.find(({ role }) => role === 'user'),
      );
      expect(firstSnapshot).toContain('- [' + saved.id + '] ' + FACT);
      expect(firstWords).toEqual(['First words in C.']);
      expectNoMemoryBlock(JSON.stringify(current), 'annex-memory-changes');
      expect(piBytes(app.piPath(c)).includes(FACT)).toBe(false);
      expect(wire.calls).toHaveLength(5);
    },
  );
}

// “Memory off mid-conversation”; keeps the tool registered and refuses it.
memoryTool(
  'the next instructions say memory is off and memory_write still registers but refuses',
  async () => {
    const wire = modelWire((_body, count) =>
      count === 2 ? modelReply('', { tool: memoryCall(addMemory(FACT)) }) : modelReply(TURN_END),
    );
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const saved = await app.add(OTHER_FACT);
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    await say(app, id, events, 'Start with memory on.');
    expect(wireSystems(wire.calls[0]).join('\n')).toContain('## Memory');
    expect(JSON.stringify(wire.calls[0])).toContain(OTHER_FACT);
    await app.settings({ memory: { enabled: false } });
    await say(app, id, events, 'Try the memory tool while off.');
    expect(wire.calls).toHaveLength(3);
    expect(wireSystems(wire.calls[1]).join('\n')).toContain('## Memory\nMemory is turned off.');
    expect(wire.calls[1]?.tools?.map(({ function: tool }) => tool.name)).toContain('memory_write');
    expect(toolReply(wire.calls[2])).toContain('Memory is off');
    expect(JSON.stringify(wire.calls[1]?.messages)).not.toContain(OTHER_FACT);
    expect((await app.view()).items).toEqual([saved]);
    expect(rows(app, 'SELECT id FROM memory_cards')).toEqual([]);
  },
);

// “The tool’s own path” (MEM-Q15); “Logs” and no Needs you or sandbox activity.
for (const policy of ['balanced', 'sandbox-free'] as const) {
  memoryWrite(
    'memory hand-off saves without step approval or sandbox activity in ' + policy,
    async () => {
      const consoleCapture = captureConsole();
      try {
        const sandbox = spiedSandbox();
        const { app, id, events, wire, run } = await proposeOnce(addMemory(BISCUIT, ['family']), {
          config: { policy },
          overrides: sandbox.parts,
        });
        const list = await app.connectList();
        await app.settings({ memory: { askFirst: false } });
        await run();
        const line = await nextAuto(events);
        const view = await app.view();
        expect(view.items).toMatchObject([{ id: line.memoryId, text: BISCUIT }]);
        expect(view.items[0]?.source).toContain('saved by Alex');
        expect(toolReply(wire.calls[1])).toBe(
          'Saved as ' + line.memoryId + '. The person sees a note and can undo it.',
        );
        expect(JSON.stringify(wire.calls[1])).toContain(BISCUIT);
        expect(
          events.events.filter(
            (e) => e.type === 'approval' || e.type === 'memory.card' || e.type === 'sandbox',
          ),
        ).toEqual([]);
        const reopened = await app.connect(id);
        expect(reopened.snapshot.pendingApprovals).toEqual([]);
        expect(reopened.snapshot.sandbox).toEqual(events.snapshot.sandbox);
        const seen = list.events.flatMap((e) =>
          e.type === 'snapshot' ? e.conversations : e.type === 'upsert' ? [e.conversation] : [],
        );
        expect(seen.filter(({ id: seenId }) => seenId === id).length).toBeGreaterThan(0);
        expect(seen.every(({ needsApproval }) => !needsApproval)).toBe(true);
        const conversation = ConversationSummary.parse(
          await (await app.request('GET', '/api/conversations/' + id)).json(),
        );
        expect(conversation.needsApproval).not.toBe(true);
        // A plain answer sends conversation activity signals even with the sandbox asleep.
        const memoryActivity = sandbox.activity.map(({ activity }) => activity);
        const control = await app.create(REAL_MODEL);
        await say(app, control, await app.connect(control), 'Answer without using any tools.');
        const controlActivity = sandbox.activity
          .slice(memoryActivity.length)
          .map(({ activity }) => activity);
        expect(controlActivity).toContain('active');
        expect(memoryActivity).toEqual(controlActivity);
        expect(sandbox.ensureCalls).toEqual([]);
        expect(sandbox.execs).toEqual([]);
        expect(rows(app, 'SELECT * FROM approvals')).toEqual([]);
        expect(piBytes(app.piPath(id)).includes(BISCUIT)).toBe(true);
        expect(
          app.logs.some((log) =>
            [id, TOOL_CALL, 'memory_write'].every((fragment) => log.includes(fragment)),
          ),
        ).toBe(true);
        await app.close();
        expect(app.logs.join('\n')).not.toContain('Biscuit');
        expect(consoleCapture.lines.join('\n')).not.toContain('Biscuit');
        expect(
          reopened.snapshot.items
            .filter(({ role }) => role === 'note')
            .map(({ text }) => text)
            .join('\n'),
        ).not.toContain('Biscuit');
      } finally {
        consoleCapture.restore();
      }
    },
  );

  // “The tool's own path” and “Needs you”: an open memory card never needs a step decision.
  memoryWrite(
    'an open memory card never adds Needs you or wakes the sandbox in ' + policy,
    async () => {
      const sandbox = spiedSandbox();
      const { app, id, events, run } = await proposeOnce(addMemory(FACT), {
        config: { policy },
        overrides: sandbox.parts,
      });
      await run();
      const card = await nextCard(events);
      expect(card.status).toBe('open');
      expect((await app.view()).items).toEqual([]);
      const conversation = ConversationSummary.parse(
        await (await app.request('GET', '/api/conversations/' + id)).json(),
      );
      expect(conversation.needsApproval).not.toBe(true);
      const list = await app.connectList();
      const summary = list.snapshot.conversations.find((current) => current.id === id);
      expect(summary?.id).toBe(id);
      expect(summary?.needsApproval).not.toBe(true);
      expect(summary?.needsMemoryDecision).toBe(true);
      expect(sandbox.activity.map(({ activity }) => activity)).not.toContain('awaiting-user');
      const reopened = await app.connect(id);
      expect(reopened.snapshot.memoryCards).toEqual([card]);
      expect(reopened.snapshot.pendingApprovals).toEqual([]);
      expect(reopened.snapshot.sandbox).toEqual(events.snapshot.sandbox);
      expect(events.events.filter((e) => e.type === 'approval' || e.type === 'sandbox')).toEqual(
        [],
      );
      expect(rows(app, 'SELECT * FROM approvals')).toEqual([]);
      expect(sandbox.ensureCalls).toEqual([]);
    },
  );
}

// “The tool’s own path” and MEM-Q16: Locked treats memory input as content.
memoryWrite(
  'Locked permits benign keychain and home network wording through memory_write',
  async () => {
    const text = 'Keeps router setup notes in the keychain for 192.168.1.1.';
    const { app, wire, run } = await proposeOnce(addMemory(text), {
      config: { policy: 'balanced' },
    });
    await app.settings({ memory: { askFirst: false } });
    await run();
    const [saved] = (await app.view()).items;
    expect(saved?.text).toBe(text);
    expect(toolReply(wire.calls[1])).toBe(
      'Saved as ' + (saved?.id ?? '') + '. The person sees a note and can undo it.',
    );
    expect(rows(app, 'SELECT * FROM approvals')).toEqual([]);
  },
);

// “The tool’s own path”; checks every proposed text, including Alex’s reason.
for (const secretLocation of ['text', 'reason'] as const) {
  memoryWrite(
    'memory_write refuses a secret-looking ' + secretLocation + ' before making a copy',
    async () => {
      const key = 'sk-or-v1-FAKE0123456789abcdef0123456789abcdef';
      const input =
        secretLocation === 'text'
          ? addMemory('The example is ' + key)
          : { ...addMemory(FACT), askFirst: true, reason: 'The example is ' + key };
      const consoleCapture = captureConsole();
      try {
        const { app, id, events, wire, run } = await proposeOnce(input);
        await app.settings({ memory: { askFirst: false } });
        await run();
        expect(toolReply(wire.calls[1])).toBe('Looks like a secret');
        const original = wire.calls[1]?.messages
          .flatMap((message) => (message.role === 'assistant' ? (message.tool_calls ?? []) : []))
          .find((call) => call.id === TOOL_CALL);
        if (!original) throw new Error('Expected the original assistant tool call in history');
        expect(original.function.name).toBe('memory_write');
        expect(JSON.parse(original.function.arguments)).toEqual(input);
        await say(app, id, events, 'Continue with a different topic.');
        expect(wire.calls).toHaveLength(3);
        for (const request of wire.calls.slice(1)) {
          // Only the arguments of the original assistant call may repeat in its transcript.
          const historicalCalls: (typeof original)[] = [];
          const messages = request.messages.map((message) => {
            if (message.role !== 'assistant' || !message.tool_calls) return message;
            const calls = message.tool_calls.map((call) => {
              if (call.id !== TOOL_CALL) return call;
              historicalCalls.push(call);
              return { ...call, function: { ...call.function, arguments: '' } };
            });
            return { ...message, tool_calls: calls };
          });
          expect(historicalCalls).toEqual([original]);
          expect(JSON.stringify({ ...request, messages })).not.toContain(key);
        }
        const fresh = await app.create(REAL_MODEL);
        await say(app, fresh, await app.connect(fresh), 'Start a fresh conversation.');
        expect(wire.calls).toHaveLength(4);
        expect(JSON.stringify(wire.calls[3])).not.toContain(key);
        expect((await app.view()).items).toEqual([]);
        expect(
          rows(app, 'SELECT id FROM memory_cards UNION ALL SELECT id FROM memory_undo'),
        ).toEqual([]);
        expect(appBytes(app).includes(key)).toBe(false);
        const entries = piEntries(app.piPath(id)).map(({ record }) => record);
        expect(
          entries.some((record) => record.includes('pi.assistant') && record.includes(key)),
        ).toBe(true);
        const results = entries.filter((record) => record.includes('pi.tool-result'));
        expect(results).toHaveLength(1);
        expect(results[0]).not.toContain(key);
        await app.close();
        expect(app.logs.join('\n')).not.toContain(key);
        expect(consoleCapture.lines.join('\n')).not.toContain(key);
      } finally {
        consoleCapture.restore();
      }
    },
  );
}

// “The page lines”; Undo, placement anchors, and list/conversation reconnect.
memoryWrite(
  'an automatic line resolves current words, loses forgotten words and catches up after reconnect',
  async () => {
    const time = clock();
    const { app, id, events, run } = await proposeOnce(addMemory(FACT), {
      overrides: { now: time.now },
    });
    await app.settings({ memory: { askFirst: false } });
    const list = await app.connectList();
    expect(list.snapshot.memory.count).toBe(0);
    await run();
    const line = await nextAuto(events);
    expect(line).toMatchObject({ toolCallId: TOOL_CALL, text: FACT, state: 'saved' });
    expect(line.undoUntil).toBe(new Date(time.now().getTime() + 30_000).toISOString());
    expect(undoPath(line)).toBeTruthy();
    expect(await list.until((e) => e.type === 'memory')).toMatchObject({ count: 1 });
    const [saved] = (await app.view()).items;
    if (!saved) throw new Error('Missing automatically saved memory');
    const stored = rows(app, "SELECT * FROM memory_lines WHERE kind = 'auto'");
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(FACT);
    events.close();
    const edited = await app.edit(saved, OTHER_FACT);
    const editedSnapshot = await app.connect(id);
    expect(
      editedSnapshot.snapshot.memoryLines.find((current) => current.id === line.id),
    ).toMatchObject({ text: OTHER_FACT });
    editedSnapshot.close();
    await app.forget(edited);
    const forgotten = await app.connect(id);
    expect(forgotten.snapshot.memoryCards).toEqual([]);
    const forgottenLine = forgotten.snapshot.memoryLines.find((current) => current.id === line.id);
    expect(forgottenLine).toMatchObject({ toolCallId: TOOL_CALL });
    expect(forgottenLine).not.toHaveProperty('text');
    const { revision } = await app.view();
    expect((await app.connectList()).snapshot.memory).toEqual({ revision, count: 0 });
    const afterward = rows(app, "SELECT * FROM memory_lines WHERE kind = 'auto'");
    expect(afterward).toHaveLength(1);
    expect(afterward[0]).toMatchObject({
      id: line.id,
      tool_call_id: TOOL_CALL,
      memory_id: line.memoryId,
    });
    for (const text of [FACT, OTHER_FACT]) expect(JSON.stringify(afterward)).not.toContain(text);
  },
);

// “The whole loop” and learning the outcome; two tabs and SSE reconnect.
memoryCards(
  'accepting an edited card and declining another refresh both tabs and erase draft text',
  async () => {
    const rejectedText = 'Works on the imaginary Kestrel station.';
    const draft = 'Works in the imaginary Redwing office.';
    const wire = modelWire((body) => {
      const words = latestWords(body);
      if (body.messages.at(-1)?.role !== 'user') return modelReply(TURN_END);
      if (words === 'First draft.')
        return modelReply('', { tool: memoryCall(addMemory(draft), 'call_mem_edit') });
      if (words === 'Second draft.')
        return modelReply('', { tool: memoryCall(addMemory(rejectedText), 'call_mem_decline') });
      return modelReply(TURN_END);
    });
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const id = await app.create(REAL_MODEL);
    const a = await app.connect(id);
    await sendAndIdle(app, id, a, 'First draft.');
    const open = await nextCard(a);
    const b = await app.connect(id);
    expect(b.snapshot.memoryCards).toEqual([open]);
    expect(appBytes(app).includes(draft)).toBe(true);
    const [item] = open.items;
    if (!item) throw new Error('Missing editable card item');
    const accepted = await decide(app, id, open, {
      items: [
        {
          itemId: item.itemId,
          include: true,
          text: FACT,
          topics: ['work', 'health'],
        },
      ],
    });
    expect(await nextCard(b, (card) => card.status === 'accepted')).toEqual(accepted);
    const [saved] = (await app.view()).items;
    expect(saved).toMatchObject({ text: FACT, topics: ['work', 'health'] });
    expect(saved?.source).toContain('edited by you');
    expect(appBytes(app).includes(draft)).toBe(false);

    await idleAfter(a, decisionRequestId(open.id));
    expect(wireParts(wire.calls.at(-1)?.messages.at(-1))).toEqual([
      'Memory card ' + open.id + ": accepted with the person's edits.",
    ]);
    await sendAndIdle(app, id, a, 'Second draft.');
    const second = await nextCard(a, (card) => card.toolCallId === 'call_mem_decline');
    expect(appBytes(app).includes(rejectedText)).toBe(true);
    const declined = await decide(app, id, second, { accept: false });
    expect(await nextCard(b, (card) => card.status === 'declined')).toEqual(declined);
    expect(appBytes(app).includes(rejectedText)).toBe(false);
    expect((await app.view()).items.map(({ text }) => text)).toEqual([FACT]);
    await idleAfter(a, decisionRequestId(second.id));
    expect(wireParts(wire.calls.at(-1)?.messages.at(-1))).toEqual([
      'Memory card ' + second.id + ': declined.',
    ]);
    expect(piBytes(app.piPath(id)).includes(rejectedText)).toBe(true);
  },
);

// “Remove all Annex data” (wave 2 adds real card and Undo rows).
memoryWrite('Remove all Annex data erases open card text, Undo text and settings', async () => {
  const wire = modelWire((body) => {
    if (body.messages.at(-1)?.role !== 'user') return modelReply(TURN_END);
    if (latestWords(body) === 'Forget a saved item.')
      return modelReply('', {
        tool: memoryCall(
          { changes: [{ kind: 'forget', memoryId: rememberedId }] },
          'call_remove_forget',
        ),
      });
    if (latestWords(body) === 'Open a card.')
      return modelReply('', {
        tool: memoryCall(addMemory(FACT), 'call_remove_card'),
      });
    return modelReply(TURN_END);
  });
  let rememberedId = '';
  const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
  const remembered = await app.add(OTHER_FACT);
  rememberedId = remembered.id;
  const about = 'Invents timetables for a miniature railway.';
  await app.settings({ aboutYou: about, memory: { askFirst: false } });
  const id = await app.create(REAL_MODEL);
  const events = await app.connect(id);
  await say(app, id, events, 'Forget a saved item.');
  await nextAuto(events);
  await app.settings({ memory: { askFirst: true } });
  await sendAndIdle(app, id, events, 'Open a card.');
  await nextCard(events);
  const undos = rows<{ before: string }>(app, 'SELECT before FROM memory_undo');
  expect(undos).toHaveLength(1);
  expect(undos[0]?.before).toContain(OTHER_FACT);
  for (const marker of [about, OTHER_FACT, FACT]) expect(appBytes(app).includes(marker)).toBe(true);
  expect((await app.request('POST', '/api/data/remove-all', { confirm: 'delete' })).status).toBe(
    200,
  );
  await app.close();
  expect(wipeFolders([app.dir])).toEqual([]);
  expect(readdirSync(app.dir)).toEqual([]);
});

// “The page lines” and Undo timer: line remains after the timer sweeps.
memoryWrite('Undo expires on its timer and the automatic line stays', async () => {
  let now = Date.UTC(2026, 10, 30);
  const { app, id, events, run } = await proposeOnce(addMemory(FACT), {
    config: { memoryLimits: { ...DEFAULT_MEMORY_LIMITS, undoSeconds: 1 } },
    overrides: { now: () => new Date(now) },
  });
  await app.settings({ memory: { askFirst: false } });
  await run();
  const line = await nextAuto(events);
  expect(rows(app, 'SELECT id FROM memory_undo')).toEqual([{ id: line.undoId }]);
  now += 1_001;
  const expired = await nextAuto(events, (current) => current.state === 'expired');
  expect(expired).toMatchObject({ id: line.id, memoryId: line.memoryId, text: FACT });
  expect(expired.undoId).toBeUndefined();
  await waitFor(() => rows(app, 'SELECT id FROM memory_undo').length === 0, 'Undo row removal');
  expect((await app.connect(id)).snapshot.memoryLines).toContainEqual(expired);
});

// “placement” and “reconnecting”; point 2 (1d31911): the text-free step
// anchors the card or line while the answer is running and after it stops or fails.
for (const outcome of ['stop', 'error'] as const) {
  memoryWrite(
    'a memory anchor arrives while streaming and survives a provider ' + outcome,
    async () => {
      const tail = Promise.withResolvers<Response>();
      let continuationAborted = false;
      const wire = modelWire((_body, n, signal) => {
        if (n === 1)
          return modelReply('', {
            tools: [memoryCall(addMemory(FACT)), ...(outcome === 'stop' ? [pauseOtherCall] : [])],
          });
        if (n === 3 && outcome === 'stop') return modelReply('Resumed after Stop.');
        if (n !== 2) throw new Error('The offline test expected one continuation');
        if (outcome === 'error') return tail.promise;
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              continuationAborted = true;
              reject(new Error('The test stopped the answer'));
            },
            { once: true },
          );
        });
      });
      const app = await startMemoryApp({
        useOpenRouter: true,
        allowFixtureTools: [pauseOtherCall.name],
        overrides: { fetch: wire.fetch, hostTools: [pauseOtherTool] },
      });
      await app.settings({ memory: { askFirst: outcome === 'stop' } });
      const id = await app.create(REAL_MODEL);
      const events = await app.connect(id);
      const requestId = await app.send(id, 'Try preserving a preference while you work.');
      const placeholder = {
        tool: 'memory_write',
        toolCallId: TOOL_CALL,
        command: 'memory',
        output: '',
        exitCode: null,
        truncated: false,
      };
      try {
        const anchor = outcome === 'stop' ? await nextCard(events) : await nextAuto(events);
        expect(anchor.toolCallId).toBe(TOOL_CALL);
        await waitFor(() => wire.calls.length === 2, 'the held continuation request');
        const started = await events.until(
          (e) => e.type === 'live' && e.live.steps.some((step) => step.toolCallId === TOOL_CALL),
          2_000,
        );
        if (started.type !== 'live') throw new Error('Expected a live tool placeholder');
        expect(started.live.steps).toEqual([{ ...placeholder, status: 'running' }]);
        const continuing = await events.until(
          (e) =>
            events.events.indexOf(e) > events.events.indexOf(started) &&
            e.type === 'live' &&
            e.live.running &&
            e.live.steps.length === 0,
          2_000,
        );
        const pending = await app.connect(id);
        expect(pending.snapshot.live.running).toBe(true);
        pending.close();
        if (outcome === 'stop') {
          expect((await app.request('POST', '/api/conversations/' + id + '/abort')).status).toBe(
            204,
          );
          await events.until(
            (e) =>
              events.events.indexOf(e) > events.events.indexOf(continuing) &&
              e.type === 'live' &&
              !e.live.running &&
              e.queued.length === 0,
            2_000,
          );
          expect(continuationAborted).toBe(true);
        } else {
          tail.resolve(
            Response.json(
              { error: { message: 'Offline test rejected the continuation.' } },
              { status: 400 },
            ),
          );
          await events.until(
            (e) => e.type === 'live' && !e.live.running && e.live.failure?.reason === 'model_error',
            2_000,
          );
        }
        const after = await app.connect(id);
        expect(after.snapshot.live.running).toBe(false);
        const anchors =
          outcome === 'stop' ? after.snapshot.memoryCards : after.snapshot.memoryLines;
        expect(anchors.map(({ id: anchorId }) => anchorId)).toContain(anchor.id);
        expect(after.snapshot.items.some((item) => item.requestId === requestId)).toBe(true);
        const stored = after.snapshot.items.filter((item) => item.step?.tool === 'memory_write');
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({ role: 'step', text: '' });
        expect(stored[0]?.step).toEqual({ ...placeholder, status: 'ok' });
        expect(stored[0]).not.toHaveProperty('args');
        expect(JSON.stringify(stored)).not.toContain(FACT);
        if (outcome === 'stop') {
          const card = after.snapshot.memoryCards.find(({ id }) => id === anchor.id);
          expect(card?.status).toBe('open');
          if (!card) throw new Error('Missing the open card after Stop');
          await decide(app, id, card);
          await idleAfter(events, decisionRequestId(card.id));
          expect(wire.calls).toHaveLength(3);
          expect(wireParts(wire.calls[2]?.messages.at(-1))).toEqual([
            'Memory card ' + card.id + ': accepted.',
          ]);
        }
      } finally {
        tail.resolve(modelReply(TURN_END));
      }
    },
  );
}
