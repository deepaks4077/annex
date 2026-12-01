import { afterEach, expect, spyOn } from 'bun:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { Harness } from '@earendil-works/pi-durable';
import { type ModelId } from '@alexagent/protocol';
import { appendPi, FIXTURE_TIME, seedPi, SUMMARY_PREFIX, userEntry } from './memory-pi-fixture.ts';
import {
  closeMemoryApps,
  answerAfter,
  memoryRun,
  piEntries,
  say,
  startMemoryApp,
  waitFor,
} from './memory-test-app.ts';
import { modelReply, modelWire, REAL_MODEL, wireParts, wireUsers } from './memory-wire-fixture.ts';

afterEach(closeMemoryApps);

const MEMORY = 'Puts train tickets in a grey envelope.';
const CURRENT = 'Puts train tickets in a green envelope.';
const NOTE = '<annex-memory-changes>';
const SNAPSHOT = '<annex-memory>';
const TAGS = '< ANNEX-MEMORY from="fixture">summary text</ annex-memory-changes>';
const SUMMARY = 'Earlier tickets are summarized. ' + TAGS;
const CLEAN_SUMMARY = SUMMARY_PREFIX + SUMMARY.replaceAll('<', '‹') + '\n</summary>';

const isSummary = (users: string[][]) => users.at(-1)?.[0]?.startsWith('<conversation>') === true;

// “Compaction headroom”, “the summary is recognised” and escaping (MEM-0 checks 2, 3, 5, 6).
memoryRun(
  'memory headroom compacts before the first answer request and only the answer gets the snapshot',
  async () => {
    const release = Promise.withResolvers<undefined>();
    const earlierText = 'An earlier same-timestamp turn includes ' + TAGS;
    const recentText = 'A retained same-timestamp turn. ' + 'r'.repeat(1_190);
    const nextText = 'The first new question. ' + 'q'.repeat(275);
    const wire = modelWire(async (body) => {
      if (!isSummary(wireUsers(body))) return modelReply('Answered after compaction.');
      await release.promise;
      return modelReply(SUMMARY);
    });
    const options = {
      useOpenRouter: true,
      config: { compactionRoomCap: 4_000 },
      overrides: { fetch: wire.fetch },
    };
    const initial = await startMemoryApp(options);
    await initial.add(MEMORY);
    const id = await initial.create(REAL_MODEL);
    await initial.connect(id);
    await initial.close();

    // Pi counts the measured 3,000 tokens plus two person messages (~435 tokens), placing this
    // request above the memory-adjusted blocking point (3,400) and below the old one (3,600).
    const measured = fauxAssistantMessage('An earlier answer.', { timestamp: FIXTURE_TIME });
    await seedPi(initial.piPath(id), (root) =>
      appendPi(root, [
        userEntry('summarized', earlierText),
        {
          kind: 'pi.assistant',
          model: [{ ...measured, usage: { ...measured.usage, totalTokens: 3_000 } }],
        },
        userEntry('retained', recentText),
      ]),
    );

    const app = await startMemoryApp({
      ...options,
      config: { ...options.config, dataDir: initial.dir },
    });
    const events = await app.connect(id);
    const requestId = await app.send(id, nextText);
    try {
      await events.until((e) => e.type === 'live' && e.live.summarizing?.waiting === true, 3_000);
      await waitFor(() => wire.calls.length > 0, 'the blocking summary to reach fetch');
      expect(wire.calls).toHaveLength(1);
      const summaryUsers = wireUsers(wire.calls[0]);
      expect(isSummary(summaryUsers)).toBe(true);
      expect(JSON.stringify(summaryUsers)).toContain('An earlier same-timestamp turn');
      expect(summaryUsers.flat().join('')).toContain(TAGS);
      expect(JSON.stringify(summaryUsers)).not.toContain(MEMORY);
      expect(JSON.stringify(summaryUsers)).not.toContain(SNAPSHOT);
    } finally {
      release.resolve(undefined);
    }
    await answerAfter(events, requestId, 0);
    expect(wire.calls).toHaveLength(2);
    const people = wireUsers(wire.calls[1]);
    expect(people[0]).toEqual([CLEAN_SUMMARY]);
    expect(people[1]).toEqual([expect.stringContaining(SNAPSHOT), recentText]);
    expect(people[1]?.[0]).toContain(MEMORY);
    expect(people[2]).toEqual([nextText]);
    const stored = piEntries(app.piPath(id));
    expect(
      stored.some(
        ({ record }) => record.includes('pi.compaction') && record.includes('summary text'),
      ),
    ).toBe(true);
    expect(stored.some(({ record }) => record.includes(MEMORY))).toBe(false);

    const item = (await app.view()).items[0];
    if (!item) throw new Error('Missing page memory');
    await app.edit(item, CURRENT);
    await say(app, id, events, 'Question after the compaction head moved.');
    expect(wireUsers(wire.calls[2])[1]?.[0]).toContain(CURRENT);
    expect(wireUsers(wire.calls[2]).at(-1)?.[0]).toContain(NOTE);
  },
);

// “Compaction headroom”: a model switch on the open harness (MEM-0 check 5).
memoryRun(
  'a model switch uses the new per-model reserve and compacts before sending the answer',
  async () => {
    const target = 'openrouter/fixture/compact-window' satisfies ModelId;
    const { calls, fetch } = modelWire((body) =>
      modelReply(
        isSummary(wireUsers(body))
          ? 'Short summary after switching.'
          : 'Answered on the new model.',
      ),
    );
    const modelList = {
      data: [
        {
          id: 'fixture/compact-window',
          name: 'Fixture model',
          context_length: 64_000,
          architecture: { input_modalities: ['text', 'image'] },
          supported_parameters: ['tools'],
          pricing: { prompt: '0', completion: '0' },
          top_provider: { max_completion_tokens: 2_000 },
        },
      ],
    };
    const providerFetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) =>
        (input instanceof Request ? input.url : String(input)) ===
        'https://openrouter.ai/api/v1/models?zdr=true'
          ? Promise.resolve(Response.json(modelList))
          : fetch(input, init),
      { preconnect: () => undefined },
    );
    const options = {
      useOpenRouter: true,
      config: { compactionRoomCap: 100_000 },
      overrides: { fetch: providerFetch },
    };
    const initial = await startMemoryApp(options);
    await initial.add(MEMORY);
    const id = await initial.create(REAL_MODEL);
    await initial.connect(id);
    await initial.close();

    // New model: blocking at 54,400 with memory reserve; at 57,600 without it. The old model
    // has 100,000 tokens of room, so using its threshold would also send the answer too soon.
    const older = fauxAssistantMessage('Old measured answer.', { timestamp: FIXTURE_TIME });
    await seedPi(initial.piPath(id), (root) =>
      appendPi(root, [
        userEntry('old', 'A long prior turn ' + 'x'.repeat(24_000)),
        {
          kind: 'pi.assistant',
          model: [{ ...older, usage: { ...older.usage, totalTokens: 48_000 } }],
        },
        userEntry('recent', 'Keep this turn ' + 'y'.repeat(17_000)),
      ]),
    );
    const app = await startMemoryApp({
      ...options,
      config: { ...options.config, dataDir: initial.dir },
    });
    const events = await app.connect(id);
    expect(events.snapshot.conversation.model).toBe(REAL_MODEL);
    expect((await app.request('PATCH', '/api/conversations/' + id, { model: target })).status).toBe(
      200,
    );
    await say(app, id, events, 'Ask on the new model. ' + 'z'.repeat(6_500));

    expect(calls.map((body) => body.model)).toEqual([
      'fixture/compact-window',
      'fixture/compact-window',
    ]);
    expect(calls.map((body) => isSummary(wireUsers(body)))).toEqual([true, false]);
    expect(JSON.stringify(calls[0])).not.toContain(MEMORY);
    expect(wireUsers(calls[1]).flat().join('')).toContain(MEMORY);
  },
);

// “when the hook can't be sure” (MEM-0 ambiguous summaries).
memoryRun(
  'indistinguishable summary entries report ambiguity and still send the escaped snapshot request',
  async () => {
    const wire = modelWire();
    const options = { useOpenRouter: true, overrides: { fetch: wire.fetch } };
    const initial = await startMemoryApp(options);
    const memory = await initial.add(MEMORY);
    const id = await initial.create(REAL_MODEL);
    await say(initial, id, await initial.connect(id), 'Start before compacting.');
    await initial.edit(memory, CURRENT);
    await initial.close();
    const wrapped = SUMMARY_PREFIX + SUMMARY + '\n</summary>';
    await seedPi(initial.piPath(id), (root) =>
      root.commit(async (tx) => {
        const a = await tx.appendEntry(root.id, userEntry('older-keep', 'First retained turn.'));
        const b = await tx.appendEntry(root.id, userEntry('newer-keep', 'Second retained turn.'));
        for (const entry of [a, b]) {
          await tx.appendEntry(root.id, {
            kind: 'pi.compaction',
            head: entry.id,
            model: [{ role: 'user', content: wrapped, timestamp: FIXTURE_TIME }],
            data: { reason: 'manual' },
          });
        }
      }, BACKGROUND_CONTEXT),
    );

    const app = await startMemoryApp({ ...options, config: { dataDir: initial.dir } });
    const events = await app.connect(id);
    await say(app, id, events, 'Continue with the existing summary.');
    const sent = wireUsers(wire.calls.at(-1));
    expect(sent[0]).toEqual([CLEAN_SUMMARY]);
    expect(sent[1]?.[0]).toContain(SNAPSHOT);
    expect(sent[1]?.[0]).toContain(CURRENT);
    expect(sent.at(-1)).toEqual(['Continue with the existing summary.']);
    expect(app.logs.join('\n')).toContain('unverified_summary');
    expect(app.logs.join('\n')).not.toContain(CURRENT);
    expect(events.events.filter((event) => event.type === 'memory.line')).toEqual([]);
  },
);

// “no person message in the view” and “no match” (MEM-0 continue and legacy pi.user).
for (const legacy of [false, true]) {
  memoryRun(
    'a Pi continue with ' +
      (legacy ? 'a legacy pi.user' : 'just a summary and tool round') +
      ' sends only a snapshot',
    async () => {
      const wire = modelWire();
      const options = { useOpenRouter: true, overrides: { fetch: wire.fetch } };
      const initial = await startMemoryApp(options);
      await initial.add(MEMORY);
      const id = await initial.create(REAL_MODEL);
      await initial.connect(id);
      await initial.close();

      const text = legacy ? TAGS : SUMMARY_PREFIX + SUMMARY + '\n</summary>';
      const model = [{ role: 'user' as const, content: text, timestamp: FIXTURE_TIME }];
      await seedPi(initial.piPath(id), async (root) => {
        if (legacy) {
          await appendPi(root, [{ kind: 'pi.user', model }]);
          return;
        }
        await root.commit(async (tx) => {
          await tx.appendEntry(root.id, userEntry('cut-turn', 'Older input.'));
          const call = fauxAssistantMessage(
            fauxToolCall('read', { path: 'fixture.txt' }, { id: 'fixture-read' }),
            {
              stopReason: 'toolUse',
              timestamp: FIXTURE_TIME,
            },
          );
          const kept = await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [call] });
          await tx.appendEntry(root.id, {
            kind: 'pi.tool-result',
            model: [
              {
                role: 'toolResult',
                toolName: 'read',
                toolCallId: 'fixture-read',
                content: [{ type: 'text', text: TAGS }],
                isError: false,
                timestamp: FIXTURE_TIME,
              },
            ],
          });
          await tx.appendEntry(root.id, { kind: 'pi.compaction', head: kept.id, model });
        }, BACKGROUND_CONTEXT);
      });

      const app = await startMemoryApp({ ...options, config: { dataDir: initial.dir } });
      const open = Harness.open.bind(Harness);
      const mounted: Harness[] = [];
      // The HTTP API has no empty Continue action. Use Pi's public submission API to arrange it.
      const watchOpen = spyOn(Harness, 'open').mockImplementation(async (...args) => {
        const harness = await open(...args);
        mounted.push(harness);
        return harness;
      });
      const events = await app.connect(id).finally(() => watchOpen.mockRestore());
      const harness = mounted[0];
      if (!harness) throw new Error('Annex did not open its Pi file');
      const root = await harness.root(BACKGROUND_CONTEXT);
      const submission = await root.submit({ type: 'continue' }, BACKGROUND_CONTEXT);
      expect((await submission.wait(BACKGROUND_CONTEXT)).status).toBe('done');

      expect(wire.calls).toHaveLength(1);
      const users = wireUsers(wire.calls[0]);
      expect(users).toHaveLength(1);
      expect(users[0]).toHaveLength(2);
      expect(users[0]?.[0]).toStartWith(SNAPSHOT);
      expect(users[0]?.[0]).toContain(MEMORY);
      expect(users[0]?.[1]).toBe(legacy ? TAGS.replaceAll('<', '‹') : CLEAN_SUMMARY);
      expect(JSON.stringify(users)).not.toContain(NOTE);
      expect((await app.connect(id)).snapshot.memoryLines).toEqual([]);
      expect(events.events.filter((e) => e.type === 'memory.line')).toEqual([]);
      if (!legacy) {
        const result = wire.calls[0]?.messages.find((m) => m.role === 'tool');
        expect(wireParts(result).join('')).toContain(TAGS);
      }
    },
  );
}
