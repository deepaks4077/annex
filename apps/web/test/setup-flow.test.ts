/**
 * First-run setup as a flow: each step, skips, failures, resume,
 * and Run setup again, driven through the controller with a scripted server.
 */
import { describe, expect, test } from 'bun:test';
import { SetupController } from '../src/setup/controller.ts';
import { SetupGate, setupGate } from '../src/setup/gate.ts';
import { progressLabel, shortDescription } from '../src/setup/flow.ts';
import { requestSetup } from '../src/state/setup-intent.ts';
import type { SetupStepNumber } from '../src/setup/contract.ts';
import {
  DEAR_MODEL,
  FAKE_KEY,
  FAKE_SEARCH_KEY,
  fakeClient,
  mac,
  savedKey,
  type FakeOptions,
} from './setup-fake-client.ts';

const upTo = (n: number) => [1, 2, 3, 4, 5, 6, 7, 8].slice(0, n) as SetupStepNumber[];

async function started(options: FakeOptions = {}, mode?: 'first' | 'again') {
  const fake = fakeClient(options);
  const finished: (string | undefined)[] = [];
  const ctl = new SetupController(fake.client, (s) => finished.push(s), mode);
  await ctl.load();
  return { ctl, fake, finished };
}

describe('a whole first run', () => {
  test('walks steps 1 to 8 in order, saving progress and choices after each one', async () => {
    const { ctl, fake, finished } = await started({ needs: ['provider', 'sandbox'] });
    expect(ctl.get().phase).toBe('steps');
    expect(ctl.get().step).toBe(1);
    await ctl.next(); // Welcome → Get started
    expect(ctl.get().step).toBe(2);
    await ctl.next(); // I understand
    expect(ctl.get().step).toBe(3);
    await ctl.prepare();
    expect(ctl.get().sandbox.status).toBe('ready');
    await ctl.next();
    expect(ctl.get().step).toBe(4);
    expect(ctl.canContinueWithKey('openrouter')).toBe(false);
    await ctl.testKey('openrouter', FAKE_KEY);
    expect(fake.called('testKey')[0]?.args).toEqual(['openrouter', FAKE_KEY]);
    expect(fake.called('saveKey')).toHaveLength(0); // Test doesn't save
    expect(ctl.get().provider.message?.text).toBe(
      '✓ Connected. This key has $8.40 left of its limit.',
    );
    ctl.chooseModel(DEAR_MODEL.id);
    expect(await ctl.continueProvider(FAKE_KEY)).toBe(true);
    expect(ctl.get().provider.card).toMatchObject({ saved: true, last4: 'wxyz' });
    expect(ctl.get().step).toBe(5);
    await ctl.testKey('tinyfish', FAKE_SEARCH_KEY);
    await ctl.continueSearch(FAKE_SEARCH_KEY);
    expect(ctl.get().step).toBe(6);
    ctl.setLimit('conversation', '$3');
    ctl.setLimit('daily', '10');
    await ctl.continueLimits();
    expect(ctl.get().step).toBe(7);
    ctl.setName('agent', 'Robin');
    ctl.setName('user', 'Sam K.');
    await ctl.continueNames();
    expect(ctl.get().step).toBe(8);
    await ctl.finish('Plan a weekend trip');
    expect(ctl.get().phase).toBe('finished');
    expect(finished).toEqual(['Plan a weekend trip']);
    expect(fake.called('completeStep').map((c) => c.args)).toEqual([
      ['welcome', false],
      ['can-and-cant', false],
      ['sandbox', false],
      ['provider', false],
      ['web-search', false],
      ['limits', false],
      ['names', false],
      ['ready', false],
    ]);
    expect(fake.settings).toMatchObject({
      defaultModel: DEAR_MODEL.id,
      webSearch: true,
      budget: { conversationCapUsd: 3, dailyCapUsd: 10 },
      agentName: 'Robin',
      yourName: 'Sam K.',
    });
    expect(ctl.get().status?.nextStep).toBeNull();
    expect(ctl.get().status?.needs).toEqual([]);
  });

  test('progress shows "Step N of 7" on steps 2–7 only', () => {
    expect(progressLabel(1)).toBeUndefined();
    expect(progressLabel(4)).toBe('Step 4 of 7');
    expect(progressLabel(8)).toBeUndefined();
  });

  test('Back is on every step after Welcome and keeps earlier answers', async () => {
    const { ctl } = await started({ done: upTo(5) });
    expect(ctl.get().step).toBe(6);
    ctl.setLimit('daily', '$7');
    ctl.back();
    expect(ctl.get().step).toBe(5);
    for (let i = 0; i < 5; i++) ctl.back();
    expect(ctl.get().step).toBe(1);
    expect(ctl.get().limits.daily).toBe('$7');
  });
});

describe('step 0: checking this Mac', () => {
  test('all well: no screen', async () => {
    const { ctl } = await started();
    expect(ctl.get().phase).toBe('steps');
  });

  test('an Intel Mac gets a plain message and no way forward', async () => {
    const { ctl } = await started({ platform: mac({ appleSilicon: false }) });
    expect(ctl.get().phase).toBe('check');
    expect(ctl.get().check?.message).toContain(
      'Annex needs a Mac with Apple silicon (M1 or newer)',
    );
    expect(ctl.get().check?.canRetry).toBe(false);
  });

  test('virtual machines not allowed is fatal too', async () => {
    const { ctl } = await started({ platform: mac({ virtualization: false }) });
    expect(ctl.get().phase).toBe('check');
    expect(ctl.get().check?.canRetry).toBe(false);
  });

  test('low disk offers Check again', async () => {
    const { ctl } = await started({ platform: mac({ freeDiskGb: 2.4 }) });
    expect(ctl.get().phase).toBe('check');
    expect(ctl.get().check).toMatchObject({ canRetry: true, title: 'Not enough disk space' });
    expect(ctl.get().check?.message).toContain('This Mac has 2 GB free');
  });
});

describe("step 3: Alex's computer", () => {
  const damaged = {
    fail: 'image_damaged',
    message: "its Linux system didn't pass the safety check.",
  };

  test('streams progress, then shows ready', async () => {
    const seen: number[] = [];
    const { ctl } = await started({
      done: upTo(2),
      needs: ['sandbox'],
      sandboxRuns: [[10, 60, 'ready']],
    });
    ctl.subscribe(() => seen.push(ctl.get().sandbox.percent));
    expect(ctl.get().sandbox.status).toBe('idle');
    await ctl.prepare();
    expect(seen).toContain(10);
    expect(seen).toContain(60);
    expect(ctl.get().sandbox).toMatchObject({ status: 'ready', percent: 100 });
    expect(ctl.get().status?.needs).not.toContain('sandbox');
  });

  test('a failure offers Try again; after two, Continue without it (recorded as skipped)', async () => {
    const { ctl, fake } = await started({
      done: upTo(2),
      needs: ['sandbox'],
      sandboxRuns: [[55, damaged]],
    });
    await ctl.prepare();
    expect(ctl.get().sandbox).toMatchObject({ status: 'failed', failures: 1 });
    await ctl.continueWithoutSandbox();
    expect(ctl.get().step).toBe(3); // not yet: only after two failures
    await ctl.prepare();
    expect(ctl.get().sandbox.failures).toBe(2);
    await ctl.continueWithoutSandbox();
    expect(ctl.get().step).toBe(4);
    expect(fake.called('completeStep').map((c) => c.args)).toEqual([['sandbox', true]]);
    expect(ctl.get().status?.needs).toContain('sandbox');
  });

  test('a stream that ends early is a failure', async () => {
    const { ctl } = await started({ done: upTo(2), needs: ['sandbox'], sandboxRuns: [[30]] });
    await ctl.prepare();
    expect(ctl.get().sandbox.error?.code).toBe('interrupted');
  });

  test("Copy details is the server's report, with home paths turned into ~", async () => {
    const { ctl } = await started({
      done: upTo(2),
      needs: ['sandbox'],
      sandboxRuns: [
        [
          {
            fail: 'failed',
            message: 'It stopped.',
            details: 'Step: sandbox\nError: failed\nAt: /Users/sam/Library/Caches/aart/x',
          },
        ],
      ],
    });
    await ctl.prepare();
    const report = ctl.sandboxReport();
    expect(report).toContain('Error: failed');
    expect(report).toContain('~/Library/Caches/aart/x');
    expect(report).not.toContain('/Users/sam');
  });

  test('without server details, Copy details has the step, code, version and macOS', async () => {
    const { ctl, fake } = await started({ done: upTo(2), needs: ['sandbox'] });
    fake.client.prepareSandbox = () => Promise.reject(new TypeError('Failed to fetch'));
    await ctl.prepare();
    const report = ctl.sandboxReport();
    expect(report).toContain("Step: 3 Prepare Alex's computer");
    expect(report).toContain('Error: unreachable');
    expect(report).toContain('Annex: 0.1.0');
    expect(report).toContain('macOS: 26.1');
  });

  test('the development stand-in counts as ready', async () => {
    const { ctl } = await started({ done: upTo(2), sandboxState: 'fake' });
    expect(ctl.get().sandbox).toMatchObject({ status: 'ready', fake: true });
  });
});

describe('step 4: Connect OpenRouter', () => {
  const at4: FakeOptions = { done: upTo(3), needs: ['provider'] };

  test.each([
    ['key_refused', "That key wasn't accepted. Check you copied all of it, or create a new one."],
    [
      'no_credit',
      'Your OpenRouter account has no credit left. Add credit on OpenRouter, then press Test again.',
    ],
    ['unreachable', "Couldn't reach OpenRouter. Check your internet connection and try again."],
    ['service_error', 'OpenRouter is having problems right now. Try again in a few minutes.'],
    ['rate_limited', 'OpenRouter asked us to slow down. Wait a minute and press Test again.'],
  ] as const)('%s: a plain error, and Continue stays off', async (code, text) => {
    const { ctl } = await started({
      ...at4,
      tests: { openrouter: [{ ok: false, code, message: 'server text' }] },
    });
    await ctl.testKey('openrouter', FAKE_KEY);
    expect(ctl.get().provider.message?.text).toBe(text);
    expect(ctl.get().provider.message?.text).not.toContain(FAKE_KEY);
    expect(ctl.canContinueWithKey('openrouter')).toBe(false);
    expect(await ctl.continueProvider(FAKE_KEY)).toBe(false);
    expect(ctl.get().step).toBe(4);
  });

  test('a network failure during Test reads as offline', async () => {
    const { ctl, fake } = await started(at4);
    fake.client.testKey = () => Promise.reject(new TypeError('Failed to fetch'));
    await ctl.testKey('openrouter', FAKE_KEY);
    expect(ctl.get().provider.message?.text).toContain("Couldn't reach OpenRouter");
  });

  test('editing the key after a passing test needs a new test', async () => {
    const { ctl } = await started(at4);
    await ctl.testKey('openrouter', FAKE_KEY);
    expect(ctl.canContinueWithKey('openrouter')).toBe(true);
    ctl.keyEdited('openrouter');
    expect(ctl.canContinueWithKey('openrouter')).toBe(false);
  });

  test('Test with an empty field asks for the key and calls nothing', async () => {
    const { ctl, fake } = await started(at4);
    await ctl.testKey('openrouter', '   ');
    expect(ctl.get().provider.message?.text).toBe('Paste your key first, then press Test.');
    expect(fake.called('testKey')).toHaveLength(0);
  });

  test('a key already in the Keychain is used as is: tested by itself, never re-sent', async () => {
    const { ctl, fake } = await started({ done: upTo(3), providerKey: savedKey('a1b2') });
    expect(ctl.canContinueWithKey('openrouter')).toBe(true);
    await ctl.testKey('openrouter', '');
    expect(fake.called('testKey')[0]?.args).toEqual(['openrouter', undefined]);
    expect(await ctl.continueProvider('')).toBe(true);
    expect(fake.called('saveKey')).toHaveLength(0);
    expect(ctl.get().step).toBe(5);
  });

  test('a saved key with a known problem shows it, and needs a passing Test', async () => {
    const { ctl } = await started({
      done: upTo(3),
      providerKey: savedKey('a1b2', {
        problem: { code: 'no_credit', message: 'x', at: '2026-11-12T09:00:00Z' },
      }),
    });
    expect(ctl.get().provider.message?.text).toContain('no credit left');
    expect(ctl.canContinueWithKey('openrouter')).toBe(false);
    await ctl.testKey('openrouter', '');
    expect(ctl.canContinueWithKey('openrouter')).toBe(true);
  });

  test("I'll do this later: setup goes on (skipped), and the app will show the banner", async () => {
    const { ctl, fake } = await started(at4);
    await ctl.later();
    expect(ctl.get().step).toBe(5);
    expect(fake.called('completeStep').map((c) => c.args)).toEqual([['provider', true]]);
    expect(ctl.get().status?.needs).toContain('provider');
    expect(fake.called('saveKey')).toHaveLength(0);
  });

  test('the saved key is never kept in setup state', async () => {
    const { ctl } = await started(at4);
    await ctl.testKey('openrouter', FAKE_KEY);
    await ctl.continueProvider(FAKE_KEY);
    expect(JSON.stringify(ctl.get())).not.toContain(FAKE_KEY);
    expect(JSON.stringify(ctl.get())).not.toContain(FAKE_KEY.slice(0, -4));
  });

  test("the model list's error is kept to explain a short list", async () => {
    const { ctl } = await started({ ...at4, modelsError: "Couldn't reach OpenRouter." });
    expect(ctl.get().models).toHaveLength(1);
    expect(ctl.get().modelsError).toBe("Couldn't reach OpenRouter.");
  });
});

describe('step 5: web search (optional)', () => {
  const at5: FakeOptions = { done: upTo(4) };

  test('Skip leaves web search off', async () => {
    const { ctl, fake } = await started(at5);
    await ctl.skipSearch();
    expect(ctl.get().step).toBe(6);
    expect(fake.settings.webSearch).toBe(false);
    expect(fake.called('completeStep').map((c) => c.args)).toEqual([['web-search', true]]);
    expect(fake.called('saveKey')).toHaveLength(0);
  });

  test('same errors as step 4, named for TinyFish', async () => {
    const { ctl } = await started({
      ...at5,
      tests: { tinyfish: [{ ok: false, code: 'key_refused', message: '' }] },
    });
    await ctl.testKey('tinyfish', FAKE_SEARCH_KEY);
    expect(ctl.get().search.message?.text).toContain("That key wasn't accepted");
    expect(ctl.canContinueWithKey('tinyfish')).toBe(false);
  });
});

describe('step 6: spending limits', () => {
  const at6: FakeOptions = { done: upTo(5) };

  test('defaults are $2 per conversation and $5 per day', async () => {
    const { ctl } = await started(at6);
    expect(ctl.get().limits).toMatchObject({ conversation: '$2.00', daily: '$5.00' });
  });

  test.each([
    ['0', 'Enter an amount above $0.'],
    ['-1', 'Enter an amount in dollars, for example $5.'],
    ['lots', 'Enter an amount in dollars, for example $5.'],
    ['1001', 'Enter at most $1,000.'],
  ])('%s is refused inline', async (text, error) => {
    const { ctl } = await started(at6);
    ctl.setLimit('daily', text);
    await ctl.continueLimits();
    expect(ctl.get().step).toBe(6);
    expect(ctl.get().limits.errors.daily).toBe(error);
  });

  test('Skip keeps the defaults', async () => {
    const { ctl, fake } = await started(at6);
    ctl.setLimit('daily', '$50');
    await ctl.skipLimits();
    expect(ctl.get().step).toBe(7);
    expect(fake.settings.budget).toMatchObject({ conversationCapUsd: 2, dailyCapUsd: 5 });
    expect(fake.called('saveSettings')).toHaveLength(0);
  });

  test('a limit set by the environment is left alone', async () => {
    const { ctl, fake } = await started({
      ...at6,
      settings: { setByEnvironment: ['dailyCapUsd'] },
    });
    ctl.setLimit('daily', 'nonsense');
    ctl.setLimit('conversation', '$4');
    await ctl.continueLimits();
    expect(ctl.get().step).toBe(7);
    expect(fake.called('saveSettings')[0]?.args).toEqual([{ budget: { conversationCapUsd: 4 } }]);
  });
});

describe('step 7: names', () => {
  const at7: FakeOptions = { done: upTo(6) };

  test('a name that breaks the rule gets an inline message', async () => {
    const { ctl } = await started(at7);
    ctl.setName('agent', 'Al<x>');
    await ctl.continueNames();
    expect(ctl.get().step).toBe(7);
    expect(ctl.get().names.errors.agent).toBe("Use only letters, numbers, spaces, and . ' -");
    ctl.setName('agent', 'x'.repeat(41));
    await ctl.continueNames();
    expect(ctl.get().names.errors.agent).toBe('Use at most 40 characters.');
  });

  test('an empty "your name" clears it', async () => {
    const { ctl, fake } = await started({ ...at7, settings: { yourName: 'Sam' } });
    ctl.setName('user', '  ');
    await ctl.continueNames();
    expect(fake.called('saveSettings')[0]?.args).toEqual([{ agentName: 'Alex', yourName: null }]);
  });

  test('Skip keeps Alex and no name for you', async () => {
    const { ctl, fake } = await started(at7);
    ctl.setName('agent', 'Robin');
    await ctl.skipNames();
    expect(ctl.get().step).toBe(8);
    expect(fake.settings.agentName).toBe('Alex');
    expect(ctl.get().choices.userName).toBe('');
  });
});

describe('step 8 and Change links', () => {
  test('Change goes to the step, and Continue comes back to the summary', async () => {
    const { ctl } = await started({ done: upTo(7) });
    expect(ctl.get().step).toBe(8);
    ctl.change(6);
    expect(ctl.get().step).toBe(6);
    ctl.setLimit('daily', '$8');
    await ctl.continueLimits();
    expect(ctl.get().step).toBe(8);
    expect(ctl.get().choices.budget.dailyCapUsd).toBe(8);
  });
});

describe('resume (FS5)', () => {
  test.each([
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 4],
    [4, 5],
    [5, 6],
    [6, 7],
    [7, 8],
  ])('with %p steps done it opens at step %p, earlier answers filled in', async (done, step) => {
    const { ctl } = await started({
      done: upTo(done),
      settings: {
        agentName: 'Robin',
        budget: { conversationCapUsd: 3, dailyCapUsd: 9, todayUsd: 0 },
      },
    });
    expect(ctl.get().step).toBe(step as SetupStepNumber);
    expect(ctl.get().names.agent).toBe('Robin');
    expect(ctl.get().limits.daily).toBe('$9.00');
  });

  test('a failed save keeps you on the step, with a plain message', async () => {
    const { ctl } = await started({ failCompleteStep: true });
    expect(await ctl.next()).toBe(false);
    expect(ctl.get().step).toBe(1);
    expect(ctl.get().error).toContain("Couldn't save that");
  });

  test("setup that can't load says so", async () => {
    const fake = fakeClient();
    fake.client.state = () => Promise.reject(new Error('down'));
    const ctl = new SetupController(fake.client);
    await ctl.load();
    expect(ctl.get().phase).toBe('error');
  });

  test('a preparation already running is followed, not restarted', async () => {
    const { fake } = await started({ done: upTo(2), sandboxState: 'preparing' });
    expect(fake.called('prepareSandbox')).toHaveLength(1);
  });
});

describe('Run setup again (§7)', () => {
  const all: FakeOptions = {
    done: upTo(8),
    settings: { agentName: 'Robin', yourName: 'Sam' },
    providerKey: savedKey('a1b2'),
    searchKey: savedKey('9f3c'),
  };

  test('clears only the progress, then walks the same screens filled in; keys as •••• last4', async () => {
    const fake = fakeClient(all);
    const gate = new SetupGate(fake.client);
    await gate.load();
    expect(gate.get().phase).toBe('app');
    await gate.runAgain();
    expect(fake.called('restart')).toHaveLength(1);
    expect(gate.get()).toMatchObject({ phase: 'setup', mode: 'again' });
    const ctl = new SetupController(fake.client, () => undefined, 'again');
    await ctl.load();
    expect(ctl.get().step).toBe(1);
    expect(ctl.get().names).toMatchObject({ agent: 'Robin', user: 'Sam' });
    expect(ctl.get().provider.card).toEqual({
      saved: true,
      last4: 'a1b2',
      testedAt: '2026-11-12T10:00:00Z',
    });
    expect(ctl.canContinueWithKey('openrouter')).toBe(true);
    expect(ctl.canContinueWithKey('tinyfish')).toBe(true);
  });

  test('Replace and Remove a saved key', async () => {
    const { ctl, fake } = await started({ ...all, done: upTo(4) }, 'again');
    ctl.replaceKey('tinyfish');
    expect(ctl.canContinueWithKey('tinyfish')).toBe(false);
    ctl.cancelReplace('tinyfish');
    expect(ctl.canContinueWithKey('tinyfish')).toBe(true);
    await ctl.removeKey('tinyfish');
    expect(fake.called('removeKey')[0]?.args).toEqual(['tinyfish']);
    expect(ctl.get().search.card.saved).toBe(false);
  });

  test('a replaced key is tested as pasted, then saved', async () => {
    const { ctl, fake } = await started({ ...all, done: upTo(3) }, 'again');
    ctl.replaceKey('openrouter');
    await ctl.testKey('openrouter', FAKE_KEY);
    expect(fake.called('testKey')[0]?.args).toEqual(['openrouter', FAKE_KEY]);
    await ctl.continueProvider(FAKE_KEY);
    expect(fake.called('saveKey')[0]?.args).toEqual(['openrouter', FAKE_KEY]);
    expect(ctl.get().provider.card.last4).toBe('wxyz');
  });

  test('never touches conversations: only setup and settings calls are made', async () => {
    const { ctl, fake } = await started({ ...all, done: [] }, 'again');
    for (let i = 0; i < 7; i++) {
      if (ctl.get().step === 4) await ctl.continueProvider('');
      else if (ctl.get().step === 5) await ctl.continueSearch('');
      else if (ctl.get().step === 6) await ctl.continueLimits();
      else if (ctl.get().step === 7) await ctl.continueNames();
      else await ctl.next();
    }
    await ctl.finish();
    const methods = new Set(fake.calls.map((c) => c.method));
    expect([...methods].sort()).toEqual(['completeStep', 'saveSettings', 'state']);
  });

  test('after Run setup again, Done goes back without starting a conversation', async () => {
    const gate = new SetupGate(fakeClient(all).client);
    await gate.load();
    await gate.runAgain();
    await gate.finished();
    expect(gate.get().phase).toBe('app');
    expect(gate.takeStarter()).toBeUndefined();
  });

  test('requestSetup("start" | "sandbox") from the account menu opens setup again', async () => {
    requestSetup('sandbox');
    await Promise.resolve();
    expect(setupGate.get()).toMatchObject({ phase: 'setup', mode: 'again', startAt: 3 });
  });

  test('Prepare again opens at step 3 and comes back to the summary', async () => {
    const fake = fakeClient(all);
    const ctl = new SetupController(fake.client, () => undefined, 'again');
    await ctl.load(3);
    expect(ctl.get().step).toBe(3);
    await ctl.prepare();
    await ctl.next();
    expect(ctl.get().step).toBe(8);
    expect(fake.called('restart')).toHaveLength(0);
  });
});

describe('the gate on page load', () => {
  test('unfinished setup shows setup; a finished one shows the app', async () => {
    const fresh = new SetupGate(fakeClient().client);
    await fresh.load();
    expect(fresh.get().phase).toBe('setup');
    const done = new SetupGate(fakeClient({ done: upTo(8) }).client);
    await done.load();
    expect(done.get().phase).toBe('app');
  });

  test('a server without setup never locks the person out', async () => {
    const fake = fakeClient();
    fake.client.state = () => Promise.reject(new Error('404'));
    const gate = new SetupGate(fake.client);
    await gate.load();
    expect(gate.get().phase).toBe('app');
  });

  test('a first run hands the app its starter idea, once', async () => {
    const gate = new SetupGate(fakeClient().client);
    await gate.load();
    await gate.finished('Summarise a PDF');
    expect(gate.takeStarter()).toEqual({ text: 'Summarise a PDF' });
    expect(gate.takeStarter()).toBeUndefined();
  });

  test('Settings can own where the banners lead; until then they open setup at the step', async () => {
    const gate = new SetupGate(fakeClient().client);
    gate.openSettings('ai-service');
    await Promise.resolve();
    expect(gate.get()).toMatchObject({ phase: 'setup', startAt: 4 });
    const opened: string[] = [];
    gate.registerOpenSettings((section) => opened.push(section));
    gate.openSettings('computer');
    expect(opened).toEqual(['computer']);
  });
});

describe('model descriptions', () => {
  test('long live descriptions become one short line', () => {
    expect(shortDescription('Fast and good value')).toBe('Fast and good value.');
    expect(shortDescription('Fast. Cheap too.')).toBe('Fast.');
    const long = shortDescription('word '.repeat(40));
    expect(long.length).toBeLessThanOrEqual(88);
    expect(long.endsWith('…')).toBe(true);
    expect(
      shortDescription(`${'word '.repeat(15)}snapshot, served by a host under a long name`),
    ).not.toContain(',…');
    expect(shortDescription(undefined)).toBe('');
  });
});
