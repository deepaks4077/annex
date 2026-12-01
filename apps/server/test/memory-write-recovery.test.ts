import { Database } from 'bun:sqlite';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decisionRequestId } from '../src/memory/cards.ts';
import { ApprovalService } from '../src/approvals/service.ts';
import { allowEverything } from '../src/approvals/gate.ts';
import { madeTempDirs } from './helpers.ts';
import {
  closeMemoryApps,
  idleAfter,
  memoryCards,
  memoryWrite,
  piBytes,
  piEntries,
  say,
  sendAndIdle,
  startMemoryApp,
  waitFor,
} from './memory-test-app.ts';
import {
  guardedPauseCall,
  modelReply,
  modelWire,
  pauseOtherCall,
  pauseOtherTool,
  REAL_MODEL,
  wireParts,
} from './memory-wire-fixture.ts';
import {
  addMemory,
  appBytes,
  BISCUIT,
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
import { answered, spiedSandbox } from './tool-helpers.ts';

afterEach(closeMemoryApps);

// “Restart”: a card survives a server restart and can then be decided.
memoryCards(
  'ME-43: an open card survives restart and No thanks resumes without saving',
  async () => {
    const { app, id, events, run } = await proposeOnce(addMemory(BISCUIT));
    await run();
    const open = await nextCard(events);
    expect((await app.view()).items).toEqual([]);
    await app.close();
    const wire = modelWire();
    const reopened = await startMemoryApp({
      config: { dataDir: app.dir },
      useOpenRouter: true,
      overrides: { fetch: wire.fetch },
    });
    const after = await reopened.connect(id);
    expect(after.snapshot.memoryCards).toEqual([open]);
    expect((await decide(reopened, id, open, { accept: false })).status).toBe('declined');
    expect((await reopened.view()).items).toEqual([]);
    expect(await nextCard(after, (card) => card.status === 'declined')).toMatchObject({
      id: open.id,
    });
    await idleAfter(after, decisionRequestId(open.id));
    expect(wire.calls).toHaveLength(1);
    expect(wireParts(wire.calls[0]?.messages.at(-1))).toEqual([
      'Memory card ' + open.id + ': declined.',
    ]);
  },
);

// “Restart” and “The page lines”; Undo of an add, change or forget.
for (const kind of ['add', 'change', 'forget'] as const) {
  memoryCards('Undo reverses an automatic ' + kind + ' after a quick restart', async () => {
    const time = clock();
    const options = { useOpenRouter: true, overrides: { now: time.now } };
    const updated = 'The cat now sleeps on the Osprey chair.';
    const wire = modelWire((_body, request) =>
      request === 1
        ? modelReply('', {
            tool: memoryCall(
              kind === 'add'
                ? addMemory(updated)
                : {
                    changes: [
                      {
                        kind,
                        ...(old ? { memoryId: old.id } : {}),
                        ...(kind === 'change' ? { text: updated, topics: ['home'] } : {}),
                      },
                    ],
                  },
            ),
          })
        : modelReply(TURN_END),
    );
    const app = await startMemoryApp({
      ...options,
      overrides: { ...options.overrides, fetch: wire.fetch },
    });
    const old = kind === 'add' ? undefined : await app.add(BISCUIT, ['family', 'personal']);
    await app.settings({ memory: { askFirst: false } });
    const id = await app.create(REAL_MODEL);
    const stream = await app.connect(id);
    time.advance(1_000);
    await say(app, id, stream, 'Make an automatic memory change.');
    const line = await nextAuto(stream);
    const afterSave = (await app.view()).items;
    if (kind === 'forget') expect(afterSave).toEqual([]);
    else expect(afterSave).toMatchObject([{ id: line.memoryId, text: updated }]);
    expect(rows(app, 'SELECT id FROM memory_undo')).toEqual([{ id: line.undoId }]);
    await app.close();

    time.advance(20_000);
    const reopened = await startMemoryApp({
      ...options,
      config: { dataDir: app.dir },
      overrides: { ...options.overrides, fetch: wire.fetch },
    });
    const after = await reopened.connect(id);
    expect(after.snapshot.memoryLines).toContainEqual(line);
    expect((await reopened.request('POST', undoPath(line))).status).toBe(200);
    expect(await nextAuto(after, (current) => current.state === 'undone')).toMatchObject({
      id: line.id,
    });
    expect(wire.calls).toHaveLength(2);
    const [restored] = (await reopened.view()).items;
    if (old) {
      expect(restored).toMatchObject({
        id: old.id,
        text: old.text,
        topics: old.topics,
        source: old.source,
        createdAt: old.createdAt,
      });
      expect(restored?.version).toBeGreaterThan(afterSave[0]?.version ?? old.version);
    } else {
      expect(restored).toBeUndefined();
      expect(appBytes(reopened).includes(updated)).toBe(false);
      await say(reopened, id, after, 'What changed when I used Undo?');
      const [note, ...personWords] = wireParts(wire.calls[2]?.messages.at(-1));
      expect(note).toContain('Forgotten: [' + line.memoryId + ']');
      expect(personWords).toEqual(['What changed when I used Undo?']);
    }
    expect(rows(reopened, 'SELECT id FROM memory_undo')).toEqual([]);
    expect((await reopened.request('POST', undoPath(line))).ok).toBe(false);
  });
}

// “Restart”: the startup sweep removes expired copies and checkpoints while the app is open.
memoryWrite('an Undo that expired while Annex was stopped is erased on startup', async () => {
  const time = clock();
  const wire = modelWire((_body, count) =>
    count === 1
      ? modelReply('', {
          tool: memoryCall({ changes: [{ kind: 'forget', memoryId: remembered.id }] }),
        })
      : modelReply(TURN_END),
  );
  const options = { useOpenRouter: true, overrides: { fetch: wire.fetch, now: time.now } };
  const app = await startMemoryApp(options);
  const remembered = await app.add(BISCUIT, ['family']);
  await app.settings({ memory: { askFirst: false } });
  const id = await app.create(REAL_MODEL);
  const events = await app.connect(id);
  await say(app, id, events, 'Forget the saved cat detail.');
  const line = await nextAuto(events);
  expect((await app.view()).items).toEqual([]);
  // “Inside one run”: the very next model request drops a forgotten item.
  expect(wire.calls).toHaveLength(2);
  expect(wireParts(wire.calls[0]?.messages.find(({ role }) => role === 'user'))[0]).toContain(
    '- [' + remembered.id + '] ' + BISCUIT,
  );
  expect(toolReply(wire.calls[1])).toBe(
    'Saved as ' + remembered.id + '. The person sees a note and can undo it.',
  );
  expect(JSON.stringify(wire.calls[1])).not.toContain(BISCUIT);
  const undos = rows<{ before: string }>(app, 'SELECT before FROM memory_undo');
  expect(undos).toHaveLength(1);
  expect(undos[0]?.before).toContain(BISCUIT);
  await app.close();
  expect(appBytes(app).includes(BISCUIT)).toBe(true);
  time.advance(30_001);

  const reopened = await startMemoryApp({ ...options, config: { dataDir: app.dir } });
  expect(rows(reopened, 'SELECT id FROM memory_undo')).toEqual([]);
  expect(appBytes(reopened).includes(BISCUIT)).toBe(false);
  const snapshot = (await reopened.connect(id)).snapshot;
  const expired = snapshot.memoryLines.find((current) => current.id === line.id);
  expect(expired).toMatchObject({ state: 'expired' });
  expect(expired).not.toHaveProperty('undoId');
  expect(JSON.stringify(snapshot.memoryLines)).not.toContain(BISCUIT);
});

// “Crash and rerun” (MEM-Q17): real SIGKILL with no Pi tool result on either side of commit.
for (const boundary of ['before', 'after', 'after-invalid', 'after-legacy'] as const) {
  memoryWrite(
    'SIGKILL ' + boundary + ' propose commit rechecks permission and recovers the same call',
    async () => {
      const app = await startMemoryApp({ useOpenRouter: true });
      await app.settings({ memory: { askFirst: false } });
      const id = await app.create(REAL_MODEL);
      await app.connect(id);
      await app.close();
      const marker = join(app.dir, 'crash-boundary');
      const runtime = mkdtempSync('/tmp/m3');
      madeTempDirs.add(runtime);
      const childBoundary = boundary === 'after-legacy' ? 'after-invalid' : boundary;
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, 'memory-write-crash-child.ts'),
          app.dir,
          runtime,
          id,
          childBoundary,
          marker,
          BISCUIT,
          TOOL_CALL,
        ],
        { stdout: 'ignore', stderr: 'pipe' },
      );
      const stderr = new Response(child.stderr).text();
      const hasExited = () => child.exitCode !== null || child.signalCode !== null;
      try {
        await waitFor(hasExited, 'the crash child to exit');
        await child.exited;
        if (!existsSync(marker))
          throw new Error('Child missed the crash boundary: ' + (await stderr));
        expect(child.signalCode).toBe('SIGKILL');
        expect(readFileSync(marker, 'utf8')).toBe('Reached ' + childBoundary + ' propose');
      } finally {
        if (!hasExited()) child.kill('SIGKILL');
        await child.exited;
      }
      const legacyResult = JSON.stringify({ refused: 'bad_input' });
      if (boundary === 'after-legacy') {
        // Restore the row shape that MVP committed at this same crash boundary.
        using db = new Database(join(app.dir, 'app.sqlite'));
        expect(
          db
            .query(
              'UPDATE memory_tool_results SET result = ? WHERE conversation_id = ? AND tool_call_id = ?',
            )
            .run(legacyResult, id, TOOL_CALL).changes,
        ).toBe(1);
      }
      const committed = boundary !== 'before';
      const originals = rows<{ id: string; text: string }>(app, 'SELECT id, text FROM memories');
      const results = rows<{ tool_call_id: string; result: string }>(
        app,
        'SELECT tool_call_id, result FROM memory_tool_results',
      );
      expect(originals).toHaveLength(boundary === 'after' ? 1 : 0);
      expect(results).toHaveLength(committed ? 1 : 0);
      if (boundary === 'after') expect(originals[0]?.text).toBe(BISCUIT);
      if (boundary === 'after-invalid')
        expect(results).toEqual([
          {
            tool_call_id: TOOL_CALL,
            result: JSON.stringify({ refused: 'bad_input', index: 0, detail: 'needs_memory_id' }),
          },
        ]);
      if (boundary === 'after-legacy')
        expect(results).toEqual([{ tool_call_id: TOOL_CALL, result: legacyResult }]);
      const before = piEntries(app.piPath(id)).map(({ record }) => record);
      expect(
        before.some((record) => record.includes(TOOL_CALL) && record.includes('memory_write')),
      ).toBe(true);
      expect(
        before.some((record) => record.includes('pi.tool-result') && record.includes(TOOL_CALL)),
      ).toBe(false);

      const wire = modelWire();
      const recovered = await startMemoryApp({
        config: { dataDir: app.dir },
        useOpenRouter: true,
        deferBoot: true,
        overrides: { fetch: wire.fetch },
      });
      await recovered.settings({ memory: { enabled: false } });
      await recovered.boot();
      const events = await recovered.connect(id);
      await events.until(
        answered((text) => text === TURN_END),
        4_000,
      );
      expect(wire.calls).toHaveLength(1);
      const outcome = toolReply(wire.calls[0]);
      if (boundary === 'after') {
        const original = originals[0];
        if (!original) throw new Error('Missing the committed memory');
        expect(outcome).toBe(
          'Saved as ' + original.id + '. The person sees a note and can undo it.',
        );
      } else if (boundary === 'after-invalid') {
        expect(outcome).toBe('changes[0]: a change or forget needs memoryId from the memory list.');
        expect(recovered.logs.join('\n')).not.toContain('Biscuit');
      } else if (boundary === 'after-legacy') {
        expect(outcome).toBe('Invalid memory arguments');
      } else expect(outcome).toContain('Memory is off');
      if (committed)
        expect(rows(recovered, 'SELECT tool_call_id, result FROM memory_tool_results')).toEqual(
          results,
        );
      expect(outcome).not.toContain('no permission');
      expect(
        (await recovered.view()).items.map(({ id: savedId, text }) => ({ id: savedId, text })),
      ).toEqual(originals);
      const after = piEntries(app.piPath(id)).map(({ record }) => record);
      expect(
        after.filter((record) => record.includes('pi.tool-result') && record.includes(TOOL_CALL)),
      ).toHaveLength(1);
      expect(rows(recovered, 'SELECT * FROM approvals')).toEqual([]);
    },
    12_000,
  );
}

// “When the re-check blocks”, also point 2. This part landed in MEM-C1.
test('a Locked host-tool rerun does not run and counts toward the three-refusals stop', async () => {
  const started = Promise.withResolvers<undefined>();
  const originalWire = modelWire(() =>
    modelReply('', {
      tool: { id: 'call_locked_recovered', name: 'web_search', args: { query: 'keychain' } },
    }),
  );
  const first = await startMemoryApp({
    useOpenRouter: true,
    useTinyFish: true,
    overrides: {
      gate: allowEverything,
      fetch: Object.assign(
        (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (url.origin !== 'https://api.search.tinyfish.ai')
            return originalWire.fetch(input, init);
          started.resolve(undefined);
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(new Error('Offline search test interrupted')),
              {
                once: true,
              },
            );
          });
        },
        { preconnect: () => undefined },
      ),
    },
  });
  const id = await first.create(REAL_MODEL);
  await first.send(id, 'Search the offline fixture.');
  await Promise.race([
    started.promise,
    Bun.sleep(2_000).then(() => {
      throw new Error('Search never started');
    }),
  ]);
  const before = piEntries(first.piPath(id)).map(({ record }) => record);
  expect(
    before.some(
      (record) => record.includes('call_locked_recovered') && record.includes('pi.tool-result'),
    ),
  ).toBe(false);

  await first.close();

  let realSearches = 0;
  const wire = modelWire((_body, n, signal) =>
    n <= 2
      ? modelReply('', {
          tool: {
            id: 'call_locked_extra_' + String(n),
            name: 'web_search',
            args: { query: 'keychain' },
          },
        })
      : new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new Error('Offline model test interrupted')),
            { once: true },
          );
        }),
  );
  const app = await startMemoryApp({
    useOpenRouter: true,
    useTinyFish: true,
    config: { dataDir: first.dir },
    overrides: {
      fetch: Object.assign(
        (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (url.origin !== 'https://api.search.tinyfish.ai') return wire.fetch(input, init);
          realSearches++;
          return Promise.resolve(Response.json({ results: [] }));
        },
        { preconnect: () => undefined },
      ),
    },
  });
  const stream = await app.connect(id);
  const stopped = (text: string) => text.includes("tried 3 commands that aren't allowed");
  await stream.until(
    (event) =>
      event.type === 'snapshot'
        ? event.items.some((item) => stopped(item.text))
        : event.type === 'item' && stopped(event.item.text),
    4_000,
  );
  expect(realSearches).toBe(0);
  const original = toolReply(wire.calls[0], 'call_locked_recovered');
  expect(original).toContain('This step is not allowed:');
  expect(toolReply(wire.calls[1], 'call_locked_extra_1')).toBe(original);
  const entries = piEntries(app.piPath(id)).map(({ record }) => record);
  const third = entries.find(
    (record) => record.includes('pi.tool-result') && record.includes('call_locked_extra_2'),
  );
  expect(third).toContain('This step is not allowed:');
});

test('a sandbox call after a card is refused before permission or sandbox startup', async () => {
  const check = spyOn(ApprovalService.prototype, 'check');
  const sandbox = spiedSandbox();
  const bash = { name: 'bash', id: 'call_guarded_bash', args: { command: 'ls' } };
  const wire = modelWire((_body, count) => {
    if (count === 1)
      return modelReply('', { tools: [memoryCall(addMemory(BISCUIT)), pauseOtherCall] });
    if (count === 2) return modelReply('', { tool: bash });
    return modelReply(TURN_END);
  });
  try {
    const app = await startMemoryApp({
      useOpenRouter: true,
      allowFixtureTools: [pauseOtherCall.name],
      config: { policy: 'sandbox-free' },
      overrides: { ...sandbox.parts, fetch: wire.fetch, hostTools: [pauseOtherTool] },
    });
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id);
    await sendAndIdle(app, id, events, 'Consider this detail, then try to list files.');
    expect(check.mock.calls.map(([call]) => call.toolCallId)).toEqual([TOOL_CALL]);
    expect(sandbox.ensureCalls).toEqual([]);
    expect(sandbox.execs).toEqual([]);
    expect(wire.calls).toHaveLength(2);
    const result = piEntries(app.piPath(id)).find(
      ({ record }) => record.includes('pi.tool-result') && record.includes(bash.id),
    );
    expect(result?.record).toContain('Your reply has ended; the card is waiting for the person.');
  } finally {
    check.mockRestore();
  }
});

for (const [boundary, name] of [
  ['after', 'a crash rerun renders the stored card and ends without a model request'],
  ['after-card-mixed', 'a crash rerun renders the stored card and guards the next round'],
  ['after-card-settled', 'a crash after Pi settles a mixed card round still guards the next round'],
  ['guarded-host', 'a recorded host call remains guarded after a crash inside beforeTool'],
  ['guarded-sandbox', 'a recorded sandbox call remains guarded after a crash inside beforeTool'],
] as const) {
  test(
    name,
    async () => {
      const app = await startMemoryApp({ useOpenRouter: true });
      const id = await app.create(REAL_MODEL);
      await app.close();
      const mixed = boundary !== 'after';
      const recordedCall =
        boundary === 'guarded-host' || boundary === 'guarded-sandbox'
          ? guardedPauseCall(boundary === 'guarded-host' ? 'host' : 'sandbox')
          : undefined;
      const alreadySettled = boundary === 'after-card-settled' || recordedCall !== undefined;
      const marker = join(app.dir, 'crash-boundary');
      const runtime = mkdtempSync('/tmp/m4');
      madeTempDirs.add(runtime);
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, 'memory-write-crash-child.ts'),
          app.dir,
          runtime,
          id,
          boundary,
          marker,
          BISCUIT,
          TOOL_CALL,
        ],
        { stdout: 'ignore', stderr: 'pipe' },
      );
      const stderr = new Response(child.stderr).text();
      try {
        await waitFor(
          () => child.exitCode !== null || child.signalCode !== null,
          'the crash child',
        );
        if (!existsSync(marker)) throw new Error('Child missed the crash point: ' + (await stderr));
        expect(child.signalCode).toBe('SIGKILL');
        if (alreadySettled)
          expect(readFileSync(marker, 'utf8')).toBe(
            recordedCall
              ? 'Reached beforeTool in the guarded round'
              : 'Reached the next model request',
          );
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await child.exited;
      }
      const saved = rows<{ tool_call_id: string; result: string }>(
        app,
        'SELECT tool_call_id, result FROM memory_tool_results',
      );
      expect(saved).toHaveLength(1);
      expect(saved[0]?.tool_call_id).toBe(TOOL_CALL);
      expect(saved[0]?.result).toContain('cardId');
      expect(
        piEntries(app.piPath(id)).some(
          ({ record }) => record.includes('pi.tool-result') && record.includes(TOOL_CALL),
        ),
      ).toBe(alreadySettled);

      if (recordedCall) {
        const transcript = piEntries(app.piPath(id)).map(({ record }) => record);
        expect(
          transcript.find(
            (record) => record.includes('pi.assistant') && record.includes(recordedCall.id),
          ),
        ).toBeDefined();
        expect(
          transcript.some(
            (record) => record.includes('pi.tool-result') && record.includes(recordedCall.id),
          ),
        ).toBe(false);
      }
      const sandbox = spiedSandbox();
      const follow = recordedCall ?? { ...pauseOtherCall, id: 'call_after_recovery' };
      const fresh = { ...pauseOtherCall, id: 'call_fresh' };
      const wire = modelWire((body, count) => {
        if (mixed && !recordedCall && count === 1) return modelReply('', { tool: follow });
        if (alreadySettled && count === 2 && latestWords(body) === 'Try a fresh step.')
          return modelReply('', { tool: fresh });
        return modelReply(TURN_END);
      });
      const recovered = await startMemoryApp({
        config: { dataDir: app.dir },
        useOpenRouter: true,
        overrides: {
          ...sandbox.parts,
          fetch: wire.fetch,
          hostTools: [pauseOtherTool],
        },
        allowFixtureTools: [pauseOtherCall.name, 'bash'],
      });
      const events = await recovered.connect(id);
      if (events.snapshot.live.running)
        await events.until((event) => event.type === 'live' && !event.live.running, 4_000);
      expect(wire.calls).toHaveLength(mixed && !recordedCall ? 1 : 0);
      expect(sandbox.ensureCalls).toEqual([]);
      const records = piEntries(app.piPath(id)).map(({ record }) => record);
      const cardResults = records.filter(
        (record) => record.includes('pi.tool-result') && record.includes(TOOL_CALL),
      );
      expect(cardResults).toHaveLength(1);
      expect(cardResults[0]).toContain('Your reply ends here');
      if (mixed) {
        if (!recordedCall) expect(toolReply(wire.calls[0], pauseOtherCall.id)).toBe('Fixture ran.');
        const guardedResults = records.filter(
          (record) => record.includes('pi.tool-result') && record.includes(follow.id),
        );
        expect(guardedResults).toHaveLength(1);
        expect(guardedResults[0]).toContain(
          'Your reply has ended; the card is waiting for the person.',
        );
      }
      expect(rows(recovered, 'SELECT tool_call_id, result FROM memory_tool_results')).toEqual(
        saved,
      );
      expect(events.snapshot.memoryCards).toMatchObject([{ status: 'open' }]);
      expect(events.snapshot.live.failure).toBeNull();
      if (recordedCall) {
        using db = new Database(app.piPath(id), { readonly: true });
        expect(
          db.query('SELECT status FROM submissions WHERE request_id IS NOT NULL').all(),
        ).toEqual([{ status: 'done' }]);
      }
      if (alreadySettled && !recordedCall) {
        await say(recovered, id, events, 'Try a fresh step.');
        expect(wire.calls).toHaveLength(3);
        expect(toolReply(wire.calls[2], fresh.id)).toBe('Fixture ran.');
      }
    },
    12_000,
  );
}

test('SIGKILL between a committed decision and its message is recovered once at startup', async () => {
  const { app, id, events, run } = await proposeOnce(addMemory(BISCUIT));
  await run();
  const card = await nextCard(events);
  const requestId = decisionRequestId(card.id);
  await app.close();

  const marker = join(app.dir, 'decision-crash-boundary');
  const runtime = mkdtempSync('/tmp/m4');
  madeTempDirs.add(runtime);
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'memory-decision-crash-child.ts'),
      app.dir,
      runtime,
      id,
      card.id,
      String(card.revision),
      marker,
    ],
    { stdout: 'ignore', stderr: 'pipe' },
  );
  const stderr = new Response(child.stderr).text();
  try {
    await waitFor(
      () => child.exitCode !== null || child.signalCode !== null,
      'the decision crash child',
    );
    if (!existsSync(marker))
      throw new Error('Child missed the decision follow-up: ' + (await stderr));
    expect(child.signalCode).toBe('SIGKILL');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await child.exited;
  }
  expect(
    rows(app, 'SELECT status, followup_sent_at, outcome_noted_request FROM memory_cards'),
  ).toEqual([{ status: 'declined', followup_sent_at: null, outcome_noted_request: requestId }]);
  expect(piBytes(app.piPath(id)).includes(requestId)).toBe(false);

  const wire = modelWire();
  const recovered = await startMemoryApp({
    config: { dataDir: app.dir },
    useOpenRouter: true,
    overrides: { fetch: wire.fetch },
    deferBoot: true,
  });
  const after = await recovered.connect(id);
  await recovered.boot();
  await idleAfter(after, requestId);
  expect(wire.calls).toHaveLength(1);
  expect(wireParts(wire.calls[0]?.messages.at(-1))).toEqual([
    'Memory card ' + card.id + ': declined.',
  ]);
  expect(
    rows<{ followup_sent_at: string }>(recovered, 'SELECT followup_sent_at FROM memory_cards')[0]
      ?.followup_sent_at,
  ).toBeTruthy();
  await recovered.boot();
  expect(wire.calls).toHaveLength(1);
}, 12_000);
