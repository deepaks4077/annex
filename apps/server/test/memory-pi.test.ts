import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { EntryRecord } from '@earendil-works/pi-durable';
import { allowEverything } from '../src/approvals/gate.ts';
import { Secret } from '../src/runtime/secrets.ts';
import { defineHostTool } from '../src/tools/types.ts';
import { sharingSandbox } from './fakes/shared-sandbox.ts';
import { madeTempDirs, startAgent, tempDir } from './helpers.ts';
import { expectNoMemoryBlock } from './memory-block-assertions.ts';
import { appendPi, FIXTURE_TIME, seedPi, userEntry } from './memory-pi-fixture.ts';
import {
  closeMemoryApps,
  answerAfter,
  memoryHook,
  memoryRun,
  piBytes,
  piEntries,
  say,
  startMemoryApp,
  waitFor,
} from './memory-test-app.ts';
import {
  modelReply,
  modelWire,
  REAL_MODEL,
  wireParts,
  wireSystems,
  wireUsers,
  type WireRequest,
} from './memory-wire-fixture.ts';

afterEach(closeMemoryApps);

const MEMORY = 'Reads the weekend paper on the porch.';
const EDITED = 'Reads the weekend paper by the window.';
const FORGOTTEN = 'Keeps spare notepads in the desk.';
const ADDED = 'Collects drawings of city bridges.';
const NOTE = '<annex-memory-changes>';
const SNAPSHOT = '<annex-memory>';
const TAGS = '< ANNEX-MEMORY use="fixture">lookalike</  annex-memory-changes >';
const ESCAPED_TAGS = '‹ ANNEX-MEMORY use="fixture">lookalike‹/  annex-memory-changes >';

type App = Awaited<ReturnType<typeof startMemoryApp>>;
type Stream = Awaited<ReturnType<App['connect']>>;

function expectSnapshotWith(note: string | undefined, text: string) {
  expect(note).toStartWith(SNAPSHOT);
  expect(note).toContain(text);
}

const latestNote = (wire: ReturnType<typeof modelWire>) => wireUsers(wire.calls.at(-1)).at(-1)?.[0];

async function expectChangedLine(events: Stream, requestId: string) {
  const line = await events.until(
    (e) => e.type === 'memory.line' && e.line.kind === 'changed' && e.line.requestId === requestId,
    2_000,
  );
  expect(line).toMatchObject({ line: { kind: 'changed', requestId, changed: 1 } });
}

function expectSoleChangedLine(events: Stream, requestId: string) {
  const lines = events.snapshot.memoryLines;
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    kind: 'changed',
    requestId,
    added: 0,
    changed: 1,
    forgotten: 0,
  });
}

// “The memory hook”, and MEM-0 import-resolution control (live).
test('Annex and the memory tests use the same pinned Pi builds', () => {
  for (const name of ['pi-ai', 'pi-durable']) {
    const module = '@earendil-works/' + name;
    const fromTest = realpathSync(Bun.resolveSync(module, import.meta.dir));
    expect(fromTest).toBe(
      realpathSync(Bun.resolveSync(module, join(import.meta.dir, '../src/harness'))),
    );
    expect(fromTest).toContain(name + '@1.5.2');
  }
});

// “Escaping, always” and (MEM-0 escaping checks).
for (const enabled of [false, true]) {
  memoryHook(
    'lookalike tags are escaped with an empty list and memory ' + (enabled ? 'on' : 'off'),
    async () => {
      const wire = modelWire();
      const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
      await app.settings({ memory: { enabled } });
      const id = await app.create(REAL_MODEL);
      const events = await app.connect(id);
      const { requestId } = await say(app, id, events, TAGS);
      const people = wireUsers(wire.calls[0]);
      expect(people).toHaveLength(1);
      expect(people[0]?.at(-1)).toBe(ESCAPED_TAGS);
      expect(JSON.stringify(people)).not.toContain(SNAPSHOT);
      expect(piBytes(app.piPath(id)).includes('< ANNEX-MEMORY')).toBe(true);
      expect(piBytes(app.piPath(id)).includes('‹ ANNEX-MEMORY')).toBe(false);
      const fresh = await app.connect(id);
      expect(fresh.snapshot.items.find((item) => item.requestId === requestId)).toMatchObject({
        role: 'user',
        text: TAGS,
      });
    },
  );
}

/** Holds a local tool between two provider requests in the same person turn. */
function holdToolRound() {
  let entered = false;
  const release = Promise.withResolvers<undefined>();
  const probe = defineHostTool({
    name: 'memory_probe',
    description: 'Returns a literal local fixture.',
    content: 'other',
    runsIn: 'none',
    replaySafe: true,
    parameters: z.object({}),
    summary: () => 'read fixture',
    run: async () => {
      entered = true;
      await release.promise;
      return { ok: true, text: TAGS, details: {} };
    },
  });
  const wire = modelWire((_body, count) =>
    count === 1
      ? modelReply('', { tool: { name: probe.name, args: {} } })
      : modelReply('Tool fixture finished.'),
  );
  return {
    wire,
    overrides: { fetch: wire.fetch, gate: allowEverything, hostTools: [probe] },
    waitForTool: () => waitFor(() => entered, 'the local tool to start'),
    release: () => release.resolve(undefined),
  };
}

// “Inside one run” and “Tool results aren't [escaped]” (MEM-0 retained tool result).
memoryRun(
  'inside a tool round, adds and edits wait while a forget applies immediately',
  async () => {
    const tool = holdToolRound();
    const { wire } = tool;
    const app = await startMemoryApp({ useOpenRouter: true, overrides: tool.overrides });
    const edit = await app.add(MEMORY);
    const forget = await app.add(FORGOTTEN);
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    const requestId = await app.send(id, 'Read the fixture.');
    try {
      await tool.waitForTool();
      expectSnapshotWith(wireUsers(wire.calls[0])[0]?.[0], FORGOTTEN);
      await app.edit(edit, EDITED);
      await app.add(ADDED);
      await app.forget(forget);
    } finally {
      tool.release();
    }
    await answerAfter(events, requestId, 0);
    const sameRun = wireUsers(wire.calls[1])[0]?.[0];
    expectSnapshotWith(sameRun, MEMORY);
    for (const text of [EDITED, ADDED, FORGOTTEN]) expect(sameRun).not.toContain(text);
    const result = wire.calls[1]?.messages.find((message) => message.role === 'tool');
    expect(wireParts(result).join('')).toContain(TAGS);

    await say(app, id, events, 'Now start another turn.');
    const nextRun = wireUsers(wire.calls[2])[0]?.[0];
    expectSnapshotWith(nextRun, EDITED);
    expect(nextRun).toContain(ADDED);
    expect(nextRun).not.toContain(FORGOTTEN);
  },
);

// “Memory off mid-conversation” and “Inside one run”.
memoryRun('Use memory off takes effect on the next request in the same tool round', async () => {
  const tool = holdToolRound();
  const { wire } = tool;
  const app = await startMemoryApp({ useOpenRouter: true, overrides: tool.overrides });
  const memory = await app.add(MEMORY);
  const id = await app.create(REAL_MODEL);
  const events = await app.connect(id);
  const text = 'Read the fixture in this turn.';
  const requestId = await app.send(id, text);
  try {
    await tool.waitForTool();
    expect(wire.calls).toHaveLength(1);
    const [snapshot, typed] = wireUsers(wire.calls[0])[0] ?? [];
    expectSnapshotWith(snapshot, MEMORY);
    expect(typed).toBe(text);
    await app.settings({ memory: { enabled: false } });
    expect(await app.view()).toMatchObject({ enabled: false, items: [memory] });
  } finally {
    tool.release();
  }
  await answerAfter(events, requestId, 0);

  expect(wire.calls).toHaveLength(2);
  const people = wireUsers(wire.calls[1]);
  expect(people).toHaveLength(1);
  expect(people[0]).toHaveLength(2);
  expect(people[0]?.[1]).toBe(text);
  expect(people[0]?.[0]).toStartWith(NOTE);
  expect(people[0]?.[0]).toContain(
    "Memory is turned off. Don't use memories from earlier in this conversation.",
  );
  const request = JSON.stringify(wire.calls[1]);
  expectNoMemoryBlock(request, 'annex-memory');
  expectNoMemoryBlock(wireSystems(wire.calls[1]).join('\n'), 'annex-memory-changes');
  expect(request).not.toContain(MEMORY);
});

// “The frozen snapshot cleared after... a Stop and a failed run” (MEM-0 check 10).
for (const ending of ['Stop', 'failed model request']) {
  memoryRun('the next run takes a fresh snapshot after ' + ending, async () => {
    const release = Promise.withResolvers<undefined>();
    const wire = modelWire(async (_body, count, signal) => {
      if (count > 1) return modelReply('Next run finished.');
      signal.addEventListener('abort', () => release.resolve(undefined), { once: true });
      await release.promise;
      return new Response('Invalid fixture request', { status: 400 });
    });
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const memory = await app.add(MEMORY);
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    await app.send(id, 'Start with the original memory.');
    try {
      await waitFor(() => wire.calls.length === 1, 'the held model request');
      expectSnapshotWith(wireUsers(wire.calls[0])[0]?.[0], MEMORY);
      await app.edit(memory, EDITED);
      if (ending === 'Stop')
        expect((await app.request('POST', '/api/conversations/' + id + '/abort')).status).toBe(204);
    } finally {
      release.resolve(undefined);
    }
    const ended = await events.until(
      (e) => e.type === 'live' && !e.live.running && e.live.failure !== null,
      4_000,
    );
    expect(ended).toMatchObject({
      live: { failure: { reason: ending === 'Stop' ? 'aborted' : 'model_error' } },
    });
    await say(app, id, events, 'Start a fresh turn.');
    expect(wire.calls).toHaveLength(2);
    expectSnapshotWith(wireUsers(wire.calls[1])[0]?.[0], EDITED);
    expect(JSON.stringify(wire.calls[1])).not.toContain(MEMORY);
  });
}

// “Retries and recovery” and “mapping a message to its requestId” (MEM-0 queue and retry).
memoryRun(
  'a retry keeps its original note and the queued message gets its own baseline',
  async () => {
    const release = Promise.withResolvers<undefined>();
    const wire = modelWire(async (_body, count) => {
      if (count === 2) return new Response('Too Many Requests: rate limit', { status: 429 });
      if (count === 3) await release.promise;
      return modelReply('Request finished.');
    });
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const memory = await app.add(MEMORY);
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    await say(app, id, events, 'Start the conversation.');
    await app.edit(memory, EDITED);
    const first = await app.send(id, 'Repeat this question.');
    let queued: string;
    try {
      await waitFor(() => wire.calls.length === 3, 'the held retry');
      queued = await app.send(id, 'Repeat this question.');
      await events.until(
        (e) => e.type === 'live' && e.queued.some((item) => item.requestId === queued),
        2_000,
      );
      expect(wireUsers(wire.calls[1])).toEqual(wireUsers(wire.calls[2]));
      expect(latestNote(wire)).toContain('Changed: [' + memory.id + '] now says: ' + EDITED);
      expect(piEntries(app.piPath(id)).some(({ record }) => record.includes(queued))).toBe(false);
    } finally {
      release.resolve(undefined);
    }
    await answerAfter(events, queued, 0);
    expect(wire.calls).toHaveLength(4);
    expect(wireUsers(wire.calls[3]).slice(-2)).toEqual([
      ['Repeat this question.'],
      ['Repeat this question.'],
    ]);
    const reopened = await app.connect(id);
    expectSoleChangedLine(reopened, first);
  },
);

// D-MEM11 and “placement” (MEM-0 scripted approval and decline).
for (const decision of ['approve', 'decline'] as const) {
  memoryRun(
    'a scripted step ' + decision + ' activates memory and keeps its exact stored follow-up',
    async () => {
      const app = await startMemoryApp({ config: { policy: 'balanced' } });
      const memory = await app.add(MEMORY);
      const id = await app.create();
      const events = await app.connect(id);
      await say(app, id, events, 'run echo fixture');
      const asked = await events.until(
        (e) => e.type === 'approval' && e.approval.status === 'pending',
        2_000,
      );
      if (asked.type !== 'approval') throw new Error('Expected pending step approval');
      const approvalId = asked.approval.id;
      const before = app.scriptedRequests.length;
      await app.edit(memory, EDITED);
      expect(app.scriptedRequests).toHaveLength(before);
      const followUp =
        decision === 'approve' ? 'Approved ' + approvalId : 'Declined ' + approvalId + ': ' + TAGS;
      const after = events.events.length;
      const result = await app.request('POST', '/api/approvals/' + approvalId, {
        decision,
        ...(decision === 'decline' ? { note: TAGS } : {}),
      });
      expect(result.status).toBe(200);
      const response = await answerAfter(events, approvalId, after);
      await expectChangedLine(events, approvalId);
      const person = app.scriptedRequests[before]?.filter((m) => m.role === 'user').at(-1);
      if (!Array.isArray(person?.content)) throw new Error('Expected separate user text parts');
      expect(person.content).toHaveLength(2);
      expect(person.content[0]).toMatchObject({ type: 'text' });
      expect(JSON.stringify(person.content[0])).toContain(NOTE);
      expect(person.content[1]).toEqual({
        type: 'text',
        text: followUp.replace(TAGS, ESCAPED_TAGS),
      });
      const followUpRecords = piEntries(app.piPath(id))
        .map(({ record }) => JSON.parse(record) as EntryRecord)
        .filter((entry) => entry.kind === 'app.user');
      expect(followUpRecords.at(-1)?.data).toEqual({ requestId: approvalId, text: followUp });
      expect(piBytes(app.piPath(id)).includes(EDITED)).toBe(false);
      if (decision === 'approve') {
        const steps = events.events
          .slice(after)
          .flatMap((event) => (event.type === 'item' && event.item.step ? [event.item.step] : []));
        const completed = steps.filter((step) => step.status === 'ok');
        expect(completed).toHaveLength(1);
        expect(completed[0]).toMatchObject({ tool: 'bash', command: 'echo fixture' });
      } else {
        expect(response.text).toContain("I won't run it");
      }
      expect(JSON.stringify(response)).not.toContain(NOTE);
      const reopened = await app.connect(id);
      expectSoleChangedLine(reopened, approvalId);
    },
  );
}

// “mapping a message to its requestId”, shares, and part order (MEM-0 check 9).
for (const text of ['', 'Look at this local fixture.']) {
  memoryRun(
    'the scripted model handles a real share ' + (text ? 'with text' : 'without text'),
    async () => {
      const app = await startMemoryApp({ overrides: sharingSandbox().parts });
      const share = join(tempDir('mem2-share-'), 'sample.txt');
      writeFileSync(share, 'Fixture file.');
      const memory = await app.add(MEMORY);
      const id = await app.create();
      const events = await app.connect(id);
      await say(app, id, events, 'Start without shares.');
      await app.edit(memory, EDITED);

      const requestId = crypto.randomUUID();
      const after = events.events.length;
      const result = await app.request('POST', '/api/conversations/' + id + '/messages', {
        requestId,
        content: text,
        shares: [{ path: share }],
      });
      expect(result.status).toBe(202);
      const answer = await answerAfter(events, requestId, after);
      const person = app.scriptedRequests
        .at(-1)
        ?.filter((m) => m.role === 'user')
        .at(-1);
      if (!Array.isArray(person?.content)) throw new Error('Expected separate share text parts');
      expect(person.content).toHaveLength(text ? 3 : 2);
      expect(JSON.stringify(person.content[0])).toContain(NOTE);
      expect(JSON.stringify(person.content[1])).toContain('/home/alex/shared/sample.txt');
      if (text) expect(person.content[2]).toEqual({ type: 'text', text });
      await expectChangedLine(events, requestId);
      expect(answer.text).toContain(text || 'I have the shared items.');
      expect(JSON.stringify(answer)).not.toContain(EDITED);
      expect(JSON.stringify(answer)).not.toContain(NOTE);
    },
  );
}

// “mapping a message to its requestId” (MEM-0 legacy, colliding timestamps, identical text,
// and entry pages). These are fixtures in a real Pi file, consumed by Annex.
memoryRun(
  'paged Pi history with old user entries and equal timestamp slots preserves the latest note',
  async () => {
    const wire = modelWire();
    const options = { useOpenRouter: true, overrides: { fetch: wire.fetch } };
    const initial = await startMemoryApp(options);
    const memory = await initial.add(MEMORY);
    const id = await initial.create(REAL_MODEL);
    const events = await initial.connect(id);
    // Seed older groups before the first real request establishes the seen baseline.
    await initial.close();
    events.close();
    const fields = [
      {
        kind: 'pi.user',
        model: [{ role: 'user' as const, content: TAGS, timestamp: FIXTURE_TIME }],
      },
      ...Array.from({ length: 241 }, (_, i) =>
        userEntry(
          'fixture-history-' + String(i),
          'Fixture history ' + String(i),
          FIXTURE_TIME + i + 1,
        ),
      ),
      userEntry('old-typed', 'Repeated words.', FIXTURE_TIME + 500),
      userEntry('old-approval', 'Approved fixture-decision', FIXTURE_TIME + 500),
      userEntry('old-repeat', 'Repeated words.', FIXTURE_TIME + 500),
    ];
    await seedPi(initial.piPath(id), (root) => appendPi(root, fields));

    const app = await startMemoryApp({ ...options, config: { dataDir: initial.dir } });
    const reopened = await app.connect(id);
    await say(app, id, reopened, 'Baseline after older history.');
    const users = wireUsers(wire.calls[0]);
    expectSnapshotWith(users[0]?.[0], MEMORY);
    expect(users[0]?.slice(1)).toEqual([ESCAPED_TAGS]);
    expect(users.slice(-4)).toEqual([
      ['Repeated words.'],
      ['Approved fixture-decision'],
      ['Repeated words.'],
      ['Baseline after older history.'],
    ]);
    expect(users).toHaveLength(fields.length + 1);
    await app.edit(memory, EDITED);
    const { requestId } = await say(app, id, reopened, 'The next typed message.');
    expect(latestNote(wire)).toContain('Changed: [' + memory.id + '] now says: ' + EDITED);
    await expectChangedLine(reopened, requestId);
    expect(piBytes(app.piPath(id)).includes(EDITED)).toBe(false);
  },
);

// “mapping a message to its requestId” (MEM-0 text changed only in the request view).
test.todo(
  'Lane A: a prior hook changing only visible user text suppresses the change note and seen write',
);

// “Web pages”; exercise Pi's ordering for both sides of the page call.
test.each([true, false])(
  'a sequential web-page tool serializes all calls in its tool round (page first: %s)',
  async (pageFirst) => {
    const pageStarted = Promise.withResolvers<undefined>();
    const releasePage = Promise.withResolvers<undefined>();
    const order: string[] = [];
    const page = defineHostTool({
      name: 'web_page',
      description: 'A local page fixture.',
      content: 'web-page',
      runsIn: 'none',
      replaySafe: true,
      parameters: z.object({}),
      summary: () => 'Read a fixture page',
      run: async () => {
        order.push('page started');
        pageStarted.resolve(undefined);
        await releasePage.promise;
        order.push('page finished');
        return { ok: false, text: 'Fixture read failed.', details: {} };
      },
    });
    const pageCall = { name: page.name, arguments: '{}' };
    const proposal = {
      name: 'memory_write',
      arguments: JSON.stringify({
        changes: [{ kind: 'add', text: ADDED, topics: ['personal'] }],
      }),
    };
    const calls = (pageFirst ? [pageCall, proposal] : [proposal, pageCall]).map((fn, index) => ({
      index,
      id: 'fixture-call-' + String(index),
      type: 'function',
      function: fn,
    }));
    const wire = modelWire((_body, count) => {
      if (count !== 1) return modelReply('Round finished.');
      const chunk = {
        id: 'fixture-round',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', tool_calls: calls },
            finish_reason: 'tool_calls',
          },
        ],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const runtimeDir = mkdtempSync('/tmp/mp');
    madeTempDirs.add(runtimeDir);
    const agent = await startAgent(
      tempDir(),
      { port: 54221, secrets: 'env', runtimeDir },
      {
        fetch: wire.fetch,
        secrets: { openRouter: new Secret('TESTKEY-memory-page-round'), tinyFish: undefined },
        gate: allowEverything,
        hostTools: [page],
      },
    );
    let marked = false;
    const mark = spyOn(agent.memory, 'markWebPage').mockImplementation(() => {
      marked = true;
      order.push('marked');
      return undefined;
    });
    const propose = spyOn(agent.memory, 'propose').mockImplementation(() => {
      order.push(marked ? 'proposed after mark' : 'proposed before mark');
      return { cardId: 'c_round' };
    });
    try {
      const { id } = agent.service.create({ model: REAL_MODEL });
      const harness = await agent.pool.get(id);
      const answered = Promise.withResolvers<undefined>();
      const stop = await harness.watch((view) => {
        if (view.items.some((item) => item.role === 'assistant' && item.text === 'Round finished.'))
          answered.resolve(undefined);
      });
      try {
        await agent.service.send(id, {
          requestId: crypto.randomUUID(),
          content: 'Run the fixture round.',
        });
        await pageStarted.promise;
        // Give Pi time to dispatch any parallel work while the page fetch is still held open.
        await Bun.sleep(50);
        expect(order).toEqual(
          pageFirst
            ? ['marked', 'page started']
            : ['proposed before mark', 'marked', 'page started'],
        );
        releasePage.resolve(undefined);
        await answered.promise;
        expect(wire.calls).toHaveLength(2);
        expect(order).toEqual(
          pageFirst
            ? ['marked', 'page started', 'page finished', 'proposed after mark']
            : ['proposed before mark', 'marked', 'page started', 'page finished'],
        );
      } finally {
        releasePage.resolve(undefined);
        await stop();
      }
    } finally {
      mark.mockRestore();
      propose.mockRestore();
      await agent.dispose();
    }
  },
);

// “Retries and recovery” (MEM-0 SIGKILL during a model request).
memoryRun(
  'after SIGKILL, the recovered request gets the same change note and no duplicate person entry',
  async () => {
    const wire = modelWire();
    const options = { useOpenRouter: true, overrides: { fetch: wire.fetch } };
    const original = await startMemoryApp(options);
    const memory = await original.add(MEMORY);
    const id = await original.create(REAL_MODEL);
    const events = await original.connect(id);
    await say(original, id, events, 'First question before restart.');
    await original.edit(memory, EDITED);
    await original.close();

    const requestId = crypto.randomUUID();
    const marker = join(original.dir, 'held-request.json');
    const runtime = mkdtempSync('/tmp/mc');
    madeTempDirs.add(runtime);
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'memory-crash-child.ts'),
        original.dir,
        runtime,
        id,
        requestId,
        'A question to recover after the host stops.',
        marker,
      ],
      { stdout: 'ignore', stderr: 'inherit' },
    );
    let interrupted: WireRequest;
    try {
      await waitFor(
        () =>
          child.exitCode !== null || (statSync(marker, { throwIfNoEntry: false })?.size ?? 0) > 0,
        'the child process to capture its provider request',
      );
      expect(child.exitCode).toBeNull();
      interrupted = JSON.parse(readFileSync(marker, 'utf8')) as WireRequest;
      expect(wireUsers(interrupted).at(-1)?.[0]).toContain(
        'Changed: [' + memory.id + '] now says: ' + EDITED,
      );
      expect(piBytes(original.piPath(id)).includes(EDITED)).toBe(false);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await child.exited;
    }

    const rest = modelWire(() => modelReply('Recovered the interrupted answer.'));
    const recovered = await startMemoryApp({
      ...options,
      config: { dataDir: original.dir },
      overrides: { fetch: rest.fetch },
    });
    const replay = await recovered.connect(id);
    await replay.until(
      (event) =>
        (event.type === 'snapshot' &&
          event.items.some((item) => item.text === 'Recovered the interrupted answer.')) ||
        (event.type === 'item' &&
          event.item.role === 'assistant' &&
          event.item.text === 'Recovered the interrupted answer.'),
      4_000,
    );
    await waitFor(() => rest.calls.length > 0, 'the recovered provider request');
    expect(wireUsers(rest.calls[0])).toEqual(wireUsers(interrupted));
    const after = await recovered.connect(id);
    expectSoleChangedLine(after, requestId);
    expect(after.snapshot.items.filter((item) => item.requestId === requestId)).toHaveLength(1);
  },
);

// “an old-format (~/shared/) share turn followed by a new typed turn” (MEM-0 share mapping).
for (const text of ['', 'Keep the folder with the note.']) {
  memoryRun(
    'an old-format share ' +
      (text ? 'with' : 'without') +
      ' text leaves the next change note intact',
    async () => {
      const wire = modelWire();
      const options = {
        useOpenRouter: true,
        overrides: { ...sharingSandbox().parts, fetch: wire.fetch },
      };
      const initial = await startMemoryApp(options);
      const memory = await initial.add(MEMORY);
      const id = await initial.create(REAL_MODEL);
      const share = join(tempDir('mem2-old-share-'), 'index.txt');
      writeFileSync(share, 'Local file from the fixture.');
      const requests = await initial.connect(id);
      const shareRequest = crypto.randomUUID();
      expect(
        (
          await initial.request('POST', '/api/conversations/' + id + '/messages', {
            requestId: shareRequest,
            content: text,
            shares: [{ path: share }],
          })
        ).status,
      ).toBe(202);
      await answerAfter(requests, shareRequest, 0);
      await initial.edit(memory, EDITED);
      await initial.close();

      // Keep the genuine share receipt in app.sqlite and replace just the closed Pi fixture
      // so the same user entry is encoded as it was in the older release.
      rmSync(initial.piPath(id));
      const oldNote = 'The person shared: `~/shared/index.txt`.';
      await seedPi(initial.piPath(id), (root) =>
        appendPi(root, [
          userEntry(shareRequest, text, FIXTURE_TIME, [
            { type: 'text', text: text ? oldNote + '\n\n' : oldNote },
            ...(text ? [{ type: 'text' as const, text }] : []),
          ]),
        ]),
      );

      const app = await startMemoryApp({ ...options, config: { dataDir: initial.dir } });
      const events = await app.connect(id);
      const { requestId } = await say(app, id, events, 'A new typed message after the share.');
      const users = wireUsers(wire.calls.at(-1));
      expectSnapshotWith(users[0]?.[0], EDITED);
      expect(users[0]?.slice(1)).toEqual(text ? [oldNote + '\n\n', text] : [oldNote]);
      expect(users.at(-1)?.[0]).toContain('Changed: [' + memory.id + '] now says: ' + EDITED);
      await expectChangedLine(events, requestId);
      expect(app.logs.join('\n')).not.toContain('unverified_person');
    },
  );
}

// “an older group that can't be verified is reported once” (MEM-0 bad same-timestamp slot).
memoryRun(
  'an older timestamp group with a mismatched stored slot is reported once and later notes still work',
  async () => {
    const wire = modelWire();
    const options = { useOpenRouter: true, overrides: { fetch: wire.fetch } };
    const initial = await startMemoryApp(options);
    const memory = await initial.add(MEMORY);
    const id = await initial.create(REAL_MODEL);
    await initial.connect(id);
    await initial.close();
    await seedPi(initial.piPath(id), (root) =>
      appendPi(root, [
        userEntry('first-slot', 'First stored text.'),
        userEntry('mismatched-slot', 'Expected slot text.', FIXTURE_TIME, TAGS),
      ]),
    );

    const app = await startMemoryApp({ ...options, config: { dataDir: initial.dir } });
    const events = await app.connect(id);
    await say(app, id, events, 'First new request after the older mismatch.');
    await app.edit(memory, EDITED);
    const { requestId } = await say(
      app,
      id,
      events,
      'Second new request after the older mismatch.',
    );
    const users = wireUsers(wire.calls.at(-1));
    expectSnapshotWith(users[0]?.[0], EDITED);
    expect(users[1]).toEqual([ESCAPED_TAGS]);
    expect(users.at(-1)?.[0]).toContain('Changed: [' + memory.id + '] now says: ' + EDITED);
    await expectChangedLine(events, requestId);
    const report = app.logs.filter((line) => line.includes('unverified_person'));
    expect(report).toHaveLength(1);
    for (const text of [MEMORY, EDITED, TAGS, 'Expected slot text.'])
      expect(report[0]).not.toContain(text);
  },
);
