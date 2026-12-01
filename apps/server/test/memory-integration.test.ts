import { afterEach, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { ConversationSummary } from '@alexagent/protocol';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai/utils/transcript';
import { wipeFolders } from '../src/setup/remove-all.ts';
import { expectNoMemoryBlock } from './memory-block-assertions.ts';
import {
  closeMemoryApps,
  memoryRun,
  piBytes,
  piEntries,
  say,
  startMemoryApp,
} from './memory-test-app.ts';
import {
  expectSeparateUserParts,
  modelReply,
  modelWire,
  REAL_MODEL,
  wireParts,
  wireSystems,
  wireUsers,
} from './memory-wire-fixture.ts';

afterEach(closeMemoryApps);

const ORIGINAL = 'Keeps receipts in the Juniper folder.';
const EDITED = 'Keeps receipts in the Hemlock folder.';
const FORGOTTEN = 'Keeps paper maps in the Osprey drawer.';
const ABOUT = 'I make imaginary train schedules.';
const WORK = 'Use short sentences.\n- web_search: custom text';
const SNAPSHOT = '<annex-memory>';
const NOTE = '<annex-memory-changes>';

function expectSnapshot(part: string | undefined, id: string, text: string) {
  expect(part).toStartWith(SNAPSHOT);
  expect(part).toContain('- [' + id + '] ' + text);
  expect(part).toEndWith('</annex-memory>');
}

// “Another conversation” (the MEM-2 page-created variant) and “New conversations”.
memoryRun(
  'a page add reaches an open conversation as a note and a new one as a snapshot',
  async () => {
    const wire = modelWire();
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const openId = await app.create(REAL_MODEL);
    const events = await app.connect(openId);
    await say(app, openId, events, 'My first question.');
    expect(wireUsers(wire.calls[0])).toEqual([['My first question.']]);

    const memory = await app.add(ORIGINAL, ['home']);
    await say(app, openId, events, 'My second question.');
    const [first, latest] = wireUsers(wire.calls[1]);
    expectSnapshot(first?.[0], memory.id, ORIGINAL);
    expect(first?.slice(1)).toEqual(['My first question.']);
    expect(latest).toEqual([expect.stringContaining(NOTE), 'My second question.']);
    expect(latest?.[0]).toContain('New: [' + memory.id + '] ' + ORIGINAL);

    const untouchedId = await app.create(REAL_MODEL);
    await say(app, untouchedId, await app.connect(untouchedId), 'My first question over here.');
    const [initial] = wireUsers(wire.calls[2]);
    expectSnapshot(initial?.[0], memory.id, ORIGINAL);
    expect(initial?.slice(1)).toEqual(['My first question over here.']);
    expectNoMemoryBlock(JSON.stringify(wire.calls[2]), 'annex-memory-changes');
    expectNoMemoryBlock(wireSystems(wire.calls[2]).join('\n'), 'annex-memory');
    expect(wire.calls).toHaveLength(3);
  },
);

// “Both model modes”, “Change notes reach open conversations only when they become active”,
// “New conversations get the current list” and “Nothing stored” in (MEM-0 wire checks 1).
for (const midConversation of [false, true]) {
  const mode = midConversation ? 'mid-conversation system messages' : 'collapsed system messages';
  memoryRun('page edits and forgets reach only active conversations with ' + mode, async () => {
    const wire = modelWire();
    const app = await startMemoryApp({
      useOpenRouter: true,
      midConversation,
      overrides: { fetch: wire.fetch },
    });
    const old = await app.add(ORIGINAL, ['home']);
    const gone = await app.add(FORGOTTEN, ['home']);
    const a = await app.create(REAL_MODEL);
    const b = await app.create(REAL_MODEL);
    const eventsA = await app.connect(a);
    const eventsB = await app.connect(b);
    await say(app, a, eventsA, 'First message in A.');
    await say(app, b, eventsB, 'First message in B.');

    await app.settings({ aboutYou: ABOUT });
    const { assistant: secondAnswer } = await say(app, a, eventsA, 'Second message in A.');
    const updatedInstructions = wire.calls[2];
    const messages = updatedInstructions?.messages ?? [];
    const updateAt = messages.findIndex(
      (message) => message.role === 'system' && wireParts(message).join('').includes(ABOUT),
    );
    const firstUser = messages.findIndex((message) => message.role === 'user');
    const lastUser = messages.findLastIndex((message) => message.role === 'user');
    expect(wireSystems(updatedInstructions).join('').split(ABOUT)).toHaveLength(2);
    if (midConversation) expect(updateAt).toBeGreaterThan(lastUser);
    else expect(updateAt).toBeLessThan(firstUser);

    const instructions = wireSystems(updatedInstructions);
    const thirdText = 'Third message in A.';
    await say(app, a, eventsA, thirdText);
    const thirdRequest = wire.calls[3];
    expect(thirdRequest?.messages.slice(0, messages.length)).toEqual(messages);
    expect(wireUsers(thirdRequest).slice(0, -1)).toEqual(wireUsers(updatedInstructions));
    const tail = thirdRequest?.messages.slice(messages.length) ?? [];
    expect(tail.map((message) => ({ role: message.role, parts: wireParts(message) }))).toEqual([
      { role: 'assistant', parts: [secondAnswer.text] },
      { role: 'user', parts: [thirdText] },
    ]);

    const beforeA = piEntries(app.piPath(a));
    const beforeB = piEntries(app.piPath(b));
    const spent = async (id: string) =>
      ConversationSummary.parse(await (await app.request('GET', '/api/conversations/' + id)).json())
        .spentUsd;
    // The fake provider bills a fixed cost. Read the settled counters before measuring idle work.
    for (const [stream, expected] of [
      [eventsA, 0.0003],
      [eventsB, 0.0001],
    ] as const) {
      await stream.until(
        (e) => e.type === 'conversation' && (e.conversation.spentUsd ?? 0) >= expected,
        2_000,
      );
    }
    const beforeSpend = await Promise.all([spent(a), spent(b)]);
    const callsBefore = wire.calls.length;
    const bEventsBefore = eventsB.events.length;
    await app.edit(old, EDITED);
    await app.forget(gone);
    expect(piEntries(app.piPath(a))).toEqual(beforeA);
    expect(piEntries(app.piPath(b))).toEqual(beforeB);
    expect(wire.calls).toHaveLength(callsBefore);
    expect(await Promise.all([spent(a), spent(b)])).toEqual(beforeSpend);

    await say(app, a, eventsA, 'Fourth message in A.');
    expect(wire.calls).toHaveLength(callsBefore + 1);
    const request = wire.calls.at(-1);
    expectSeparateUserParts(request);
    expect(wireSystems(request)).toEqual(instructions);
    const people = wireUsers(request);
    expectSnapshot(people[0]?.[0], old.id, EDITED);
    expect(people[0]?.slice(1)).toEqual(['First message in A.']);
    expect(people.at(-1)).toEqual([expect.stringContaining(NOTE), 'Fourth message in A.']);
    expect(people.at(-1)?.[0]).toContain('Changed: [' + old.id + '] now says: ' + EDITED);
    expect(people.at(-1)?.[0]).toContain('Forgotten: [' + gone.id + ']');
    for (const previousText of [ORIGINAL, FORGOTTEN])
      expect(JSON.stringify(request)).not.toContain(previousText);
    const disk = piBytes(app.piPath(a));
    expect(disk.includes('Fourth message in A.')).toBe(true);
    for (const marker of [ORIGINAL, EDITED, FORGOTTEN]) expect(disk.includes(marker)).toBe(false);
    expectNoMemoryBlock(disk.toString(), 'annex-memory');
    expectNoMemoryBlock(disk.toString(), 'annex-memory-changes');
    expect(piEntries(app.piPath(b))).toEqual(beforeB);
    expect(eventsB.events.slice(bEventsBefore).filter((e) => e.type !== 'conversation')).toEqual(
      [],
    );
    expect(await spent(b)).toBe(beforeSpend[1]);

    eventsB.close();
    const reopenedB = await app.connect(b);
    expect(reopenedB.snapshot.memoryLines).toEqual([]);
    expect(piEntries(app.piPath(b))).toEqual(beforeB);
    expect(wire.calls).toHaveLength(callsBefore + 1);

    const c = await app.create(REAL_MODEL);
    await say(app, c, await app.connect(c), 'First message in C.');
    const current = wire.calls.at(-1);
    const [initial] = wireUsers(current);
    expectSnapshot(initial?.[0], old.id, EDITED);
    expect(initial?.slice(1)).toEqual(['First message in C.']);
    expectNoMemoryBlock(JSON.stringify(current), 'annex-memory-changes');
    expectNoMemoryBlock(wireSystems(current).join('\n'), 'annex-memory');
    for (const absent of [ORIGINAL, gone.id, FORGOTTEN])
      expect(JSON.stringify(current)).not.toContain(absent);
    expect(piEntries(app.piPath(b))).toEqual(beforeB);
  });
}

// “The page lines”; “reconnecting” and “placement” at the server boundary.
memoryRun(
  'a counts-only change line anchors to the active message and survives SSE reconnect',
  async () => {
    const wire = modelWire();
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const edited = await app.add(ORIGINAL);
    const gone = await app.add(FORGOTTEN);
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    await say(app, id, events, 'Establish the baseline.');
    await app.edit(edited, EDITED);
    await app.forget(gone);
    const added = await app.add('Prefers enamel cups on camping trips.');
    const { requestId } = await say(app, id, events, 'Send the next message.');
    const event = await events.until((e) => e.type === 'memory.line', 2_000);
    if (event.type !== 'memory.line' || event.line.kind !== 'changed')
      throw new Error('Missing changed memory line');
    const { id: lineId, ...details } = event.line;
    expect(lineId).toBeTruthy();
    expect(details).toEqual({
      kind: 'changed',
      requestId,
      added: 1,
      changed: 1,
      forgotten: 1,
    });
    events.close();

    const reopened = await app.connect(id);
    expect(reopened.snapshot.memoryLines).toEqual([event.line]);
    expect(reopened.snapshot.items.find((item) => item.requestId === requestId)).toMatchObject({
      role: 'user',
      text: 'Send the next message.',
    });
    for (const text of [ORIGINAL, EDITED, FORGOTTEN, added.text])
      expect(JSON.stringify(reopened.snapshot)).not.toContain(text);

    await say(app, id, reopened, 'A message with no intervening change.');
    expect(reopened.events.filter((e) => e.type === 'memory.line')).toEqual([]);
  },
);

// “Instructions text” and
memoryRun('custom instructions follow fixed rules and contain no saved memory text', async () => {
  const wire = modelWire();
  const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
  const memory = await app.add(ORIGINAL);
  const id = await app.create(REAL_MODEL);
  const events = await app.connect(id);
  await say(app, id, events, 'Use the fixed rules.');
  await app.settings({ aboutYou: ABOUT, howToWork: WORK });
  await say(app, id, events, 'Use the updated instructions.');
  const heading = '## From the person: their own instructions';
  const oldRules = wireSystems(wire.calls[0]).join('\n');
  const newRules = wireSystems(wire.calls[1]).join('\n');
  const memoryHeading = '## Memory';
  expect(newRules.split(heading)[0]?.trimEnd()).toBe(oldRules.split(memoryHeading)[0]?.trimEnd());
  expect(newRules.indexOf(memoryHeading)).toBeGreaterThan(newRules.indexOf(heading));
  expect(newRules).toContain('About them:\n  ' + ABOUT);
  expect(newRules).toContain(
    "How they'd like you to work:\n  Use short sentences.\n  - web_search: custom text",
  );
  expect(newRules).not.toContain(ORIGINAL);
  expect(newRules).toContain('an <annex-memory> block');
  expect(newRules).toContain('an <annex-memory-changes>');
  expectNoMemoryBlock(newRules, 'annex-memory');
  expectNoMemoryBlock(newRules, 'annex-memory-changes');
  expectSnapshot(wireUsers(wire.calls[1])[0]?.[0], memory.id, ORIGINAL);
});

// ME-40 and ME-14: the conversation stays open while memory is turned back on.
const recordNote = 'Instructions updated: memory settings changed';
const offRules = '## Memory\nMemory is turned off.';
const onRules = '## Memory\nYou can remember things about the person';
const offNote = [
  NOTE,
  "Memory is turned off. Don't use memories from earlier in this conversation.",
  '</annex-memory-changes>',
].join('\n');
const backOnNote = [
  NOTE,
  'Memory is turned back on. The list at the start of this conversation is current: use it again, even where earlier replies here said memory was off.',
  '</annex-memory-changes>',
].join('\n');

for (const midConversation of [false, true]) {
  const mode = midConversation ? 'mid-conversation system messages' : 'collapsed system messages';
  for (const { name, startsOff } of [
    { name: 'ME-40 restores memory after turning it off', startsOff: false },
    { name: 'ME-14 restores memory in a conversation that started off', startsOff: true },
  ]) {
    memoryRun(name + ' with ' + mode, async () => {
      const offAt = startsOff ? 0 : 1;
      const restoredAt = offAt + 1;
      const offAnswer = 'Memory is off, so I have nothing recorded about you.';
      const wire = modelWire((_body, count) => {
        if (count === restoredAt + 1)
          return new Response('Too Many Requests: rate limit', { status: 429 });
        return modelReply(count === offAt + 1 ? offAnswer : 'Finished the turn.');
      });
      const app = await startMemoryApp({
        useOpenRouter: true,
        midConversation,
        overrides: { fetch: wire.fetch },
      });
      const memory = await app.add(ORIGINAL);
      if (startsOff) await app.settings({ memory: { enabled: false } });
      const id = await app.create(REAL_MODEL);
      const events = await app.connect(id);
      const firstText = 'Start with memory enabled.';
      const question = 'What do you remember about me?';
      const pageNotes = () =>
        events.events.flatMap((event) =>
          event.type === 'item' && event.item.role === 'note' ? [event.item.text] : [],
        );
      if (!startsOff) {
        await say(app, id, events, firstText);
        expectSnapshot(wireUsers(wire.calls[0])[0]?.[0], memory.id, ORIGINAL);
        expect(wireSystems(wire.calls[0]).at(-1)).toContain(onRules);
        await app.settings({ memory: { enabled: false } });
      }
      expect(await app.view()).toMatchObject({ enabled: false, items: [memory] });
      await say(app, id, events, question);
      const off = wire.calls[offAt];
      expect(wireSystems(off).at(-1)).toContain(offRules);
      expect(wireUsers(off)).toEqual(startsOff ? [[question]] : [[firstText], [offNote, question]]);
      expect(JSON.stringify(off)).not.toContain(ORIGINAL);
      expectNoMemoryBlock(JSON.stringify(off), 'annex-memory');
      const notesWhileOff = startsOff ? [] : [recordNote];
      expect(pageNotes()).toEqual(notesWhileOff);

      await app.settings({ memory: { enabled: true } });
      expect(await app.view()).toMatchObject({ enabled: true, items: [memory] });
      await say(app, id, events, question);
      expect(wire.calls).toHaveLength(restoredAt + 2);
      const restored = wire.calls[restoredAt];
      const restoredRules = wireSystems(restored).at(-1);
      const people = wireUsers(restored);
      const snapshot = people[0]?.[0] ?? '';
      expectSnapshot(snapshot, memory.id, ORIGINAL);
      expect(restoredRules).toContain(onRules);
      expect(restoredRules).not.toContain(offRules);
      expect(pageNotes()).toEqual([...notesWhileOff, recordNote]);
      expect(people).toEqual([
        [snapshot, startsOff ? question : firstText],
        ...(startsOff ? [] : [[question]]),
        [backOnNote, question],
      ]);
      expect(
        restored?.messages
          .filter(({ role }) => role === 'assistant')
          .map(wireParts)
          .at(-1),
      ).toEqual([offAnswer]);
      expect(wire.calls[restoredAt + 1]).toEqual(restored);

      await say(app, id, events, 'Ask again with memory on.');
      expectNoMemoryBlock(JSON.stringify(wire.calls[restoredAt + 2]), 'annex-memory-changes');
      expect(pageNotes()).toEqual([...notesWhileOff, recordNote]);
      const reopened = await app.connect(id);
      expect(
        reopened.snapshot.items.filter(({ role }) => role === 'note').map(({ text }) => text),
      ).toEqual([...notesWhileOff, recordNote]);
      expect(reopened.snapshot.memoryLines).toEqual([]);
    });
  }
}

memoryRun(
  'ME-40 skips the back-on note if the open conversation made no request while off',
  async () => {
    const wire = modelWire();
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const memory = await app.add(ORIGINAL);
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    await say(app, id, events, 'Start with memory enabled.');
    await app.settings({ memory: { enabled: false } });
    await app.settings({ memory: { enabled: true } });
    await say(app, id, events, 'Ask again with memory enabled.');
    expect(wire.calls).toHaveLength(2);
    expectSnapshot(wireUsers(wire.calls[1])[0]?.[0], memory.id, ORIGINAL);
    expectNoMemoryBlock(JSON.stringify(wire.calls[1]), 'annex-memory-changes');
  },
);

// “Remove all Annex data” (M7). The HTTP handler runs removeLiveData.
memoryRun(
  'Remove all Annex data erases page-created memories and custom instructions',
  async () => {
    const wire = modelWire();
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    await app.add(ORIGINAL);
    await app.settings({ aboutYou: ABOUT, howToWork: WORK });
    const id = await app.create(REAL_MODEL);
    await say(app, id, await app.connect(id), 'Create conversation data as well.');
    expect(JSON.stringify(wire.calls[0])).toContain(ORIGINAL);
    expect(wireSystems(wire.calls[0]).join('')).toContain(ABOUT);
    expect(readdirSync(app.dir)).toContain('app.sqlite');
    const removed = await app.request('POST', '/api/data/remove-all', { confirm: 'delete' });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ removed: { conversations: 1 }, stopping: true });
    await app.close();
    expect(wipeFolders([app.dir])).toEqual([]);
    expect(readdirSync(app.dir)).toEqual([]);
  },
);

// “Instructions text”, baseline control for MEM-1 (live on b4063f9).
test('the scripted request carries both settings boxes after the fixed rules', async () => {
  const app = await startMemoryApp();
  const id = await app.create();
  const events = await app.connect(id);
  await say(app, id, events, 'Good morning.');
  const fixed = getCurrentSystemPrompt(app.scriptedRequests[0] ?? []);
  await app.settings({ aboutYou: ABOUT, howToWork: WORK });
  await say(app, id, events, 'Good evening.');
  const text = getCurrentSystemPrompt(app.scriptedRequests[1] ?? []);
  const heading = '## From the person: their own instructions';
  expect(text.split(heading)[0]?.trimEnd()).toBe(fixed.split('## Memory')[0]?.trimEnd());
  expect(text.indexOf('## Memory')).toBeGreaterThan(text.indexOf(heading));
  expect(text).toContain('  ' + ABOUT);
  expect(text).toContain('\n  - web_search: custom text');
});

// “Nothing stored” qualification in (MEM-0 wire check 1, quoted assistant history).
memoryRun(
  'Pi keeps an ordinary assistant quote while the stored user text stays exact',
  async () => {
    const wire = modelWire((body) => modelReply(wireUsers(body)[0]?.[0] ?? 'No snapshot'));
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const memory = await app.add(ORIGINAL);
    const id = await app.create(REAL_MODEL);
    const { assistant } = await say(app, id, await app.connect(id), 'My own words are here.');
    expectSnapshot(wireUsers(wire.calls[0])[0]?.[0], memory.id, ORIGINAL);
    expect(assistant.text).toContain(ORIGINAL);
    const entries = piEntries(app.piPath(id)).map(({ record }) => record);
    expect(
      entries.some((record) => record.includes('pi.assistant') && record.includes(ORIGINAL)),
    ).toBe(true);
    const person = entries.filter((record) => record.includes('app.user'));
    expect(person).toHaveLength(1);
    expect(person[0]).toContain('My own words are here.');
    expect(person[0]).not.toContain(ORIGINAL);
  },
);

// “Both model modes”, live wire control (before there are any page-created memories).
test('the real provider serializes instructions in both compatibility modes using stubbed fetch', async () => {
  for (const midConversation of [false, true]) {
    const wire = modelWire();
    const app = await startMemoryApp({
      useOpenRouter: true,
      midConversation,
      overrides: { fetch: wire.fetch },
    });
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    await say(app, id, events, 'First request through the wire.');
    await app.settings({ aboutYou: ABOUT });
    await say(app, id, events, 'Second request through the wire.');
    expect(wire.calls).toHaveLength(2);
    const messages = wire.calls[1]?.messages ?? [];
    const updateAt = messages.findIndex(
      (message) => message.role === 'system' && wireParts(message).join('').includes(ABOUT),
    );
    if (midConversation)
      expect(updateAt).toBeGreaterThan(messages.findLastIndex((m) => m.role === 'user'));
    else {
      expect(updateAt).toBeGreaterThanOrEqual(0);
      expect(updateAt).toBeLessThan(messages.findIndex((m) => m.role === 'user'));
    }
    expect(piEntries(app.piPath(id)).length).toBeGreaterThan(0);
    await app.close();
  }
});
