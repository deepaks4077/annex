import { afterEach, expect, spyOn } from 'bun:test';
import * as pi from '@earendil-works/pi-durable';
import { closeMemoryApps, memoryRun, piEntries, say, startMemoryApp } from './memory-test-app.ts';
import { modelWire, REAL_MODEL, wireUsers } from './memory-wire-fixture.ts';
import { rows } from './memory-write-fixture.ts';

afterEach(closeMemoryApps);

// “mapping a message to its requestId” (MEM-0): a prior hook changes only the visible view.
memoryRun(
  'a prior hook changing visible text suppresses the change note and seen write',
  async () => {
    const wire = modelWire();
    const original = 'My exact text for the fixture.';
    const changed = '<annex-memory>Earlier hook text.</annex-memory>';
    const fixture = pi.defineExtension({
      name: 'annex-test-prior-request-hook',
      hooks: [
        pi.hook(pi.GenerationTask, {
          beforeRequest: ({ messages }) => ({
            messages: messages.map((message) =>
              message.role === 'user' && message.content === original
                ? { ...message, content: changed }
                : message,
            ),
          }),
        }),
      ],
    });
    const createRegistry = pi.createRegistry;
    const installPrior = spyOn(pi, 'createRegistry').mockImplementation(<
      Tool extends pi.ToolRegistration,
    >() => {
      const registry = createRegistry<Tool>();
      (registry as unknown as pi.Registry).install(fixture);
      return registry;
    });
    const app = await startMemoryApp({ useOpenRouter: true, overrides: { fetch: wire.fetch } });
    const id = await app.create(REAL_MODEL);
    const events = await app.connect(id).finally(() => installPrior.mockRestore());
    const prior = await app.add('Keeps maps in the orange cabinet.');
    await say(app, id, events, 'Establish the seen version.');
    const newer = await app.edit(prior, 'Keeps maps in the green cabinet.');
    const { requestId } = await say(app, id, events, original);
    const [first, latest] = wireUsers(wire.calls[1]);
    expect(first).toEqual([expect.stringContaining(newer.text), 'Establish the seen version.']);
    expect(latest).toEqual(['‹annex-memory>Earlier hook text.‹/annex-memory>']);
    const seen = rows<{ request_id: string }>(app, 'SELECT request_id FROM memory_seen');
    expect(seen).toHaveLength(1);
    expect(seen).not.toContainEqual({ request_id: requestId });
    expect(app.logs.join('\n')).toContain('unverified_person');
    const stored = piEntries(app.piPath(id))
      .map(({ record }) => record)
      .join('\n');
    expect(stored).toContain(original);
    expect(stored).not.toContain('Earlier hook text.');

    await say(app, id, events, 'Send a verified message next.');
    expect(wireUsers(wire.calls[2]).at(-1)).toEqual([
      expect.stringContaining('Changed: [' + newer.id + '] now says: ' + newer.text),
      'Send a verified message next.',
    ]);
  },
);
