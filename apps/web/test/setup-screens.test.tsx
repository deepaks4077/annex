/**
 * Each setup screen as it renders, the key field's
 * rules, the banners, and the stream reader for step 3.
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { SetupController } from '../src/setup/controller.ts';
import { SetupScreen } from '../src/setup/Setup.tsx';
import { SetupBanners } from '../src/setup/Banners.tsx';
import { parseSandboxEvent, readEventStream } from '../src/setup/client.ts';
import { budgetHint, priceHint, scrub } from '../src/setup/flow.ts';
import type { SetupNeed, SetupStepNumber } from '../src/setup/contract.ts';
import {
  CHEAP_MODEL,
  DEAR_MODEL,
  FAKE_KEY,
  FAKE_SEARCH_KEY,
  fakeClient,
  GOOD_MAC,
  mac,
  savedKey,
  type FakeOptions,
} from './setup-fake-client.ts';

const upTo = (n: number) => [1, 2, 3, 4, 5, 6, 7, 8].slice(0, n) as SetupStepNumber[];

async function at(step: number, options: FakeOptions = {}) {
  const fake = fakeClient({ done: upTo(step - 1), ...options });
  const ctl = new SetupController(fake.client);
  await ctl.load();
  return {
    ctl,
    fake,
    html: () => renderToStaticMarkup(<SetupScreen view={ctl.get()} ctl={ctl} />),
  };
}

const buttons = (html: string) =>
  [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
    (m[1] ?? '').replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'"),
  );

describe('the screens, in order', () => {
  test('1 Welcome: one main button, no Back, no progress line', async () => {
    const html = (await at(1)).html();
    expect(html).toContain('Meet Alex');
    expect(html).toContain('Private by design.');
    expect(html).toContain('About 3 minutes');
    expect(buttons(html)).toEqual(['Get started']);
    expect(html).toContain('visibility:hidden');
  });

  test("2 What Alex can and can't do", async () => {
    const html = (await at(2)).html();
    expect(html).toContain('What Alex can and can&#x27;t do');
    expect(html).toContain('Step 2 of 7');
    expect(html).toContain('Change your folders until you press <b>Apply</b>');
    expect(html).toContain('Alex can make mistakes');
    expect(buttons(html)).toEqual(['Back', 'I understand']);
  });

  test('3 Prepare: disk space, downloaded during setup, and Prepare', async () => {
    const page = (await at(3, { needs: ['sandbox'] })).html();
    expect(page).toContain('about 1 GB');
    expect(page).toContain('about 0.5 GB');
    expect(page).toContain('none now: the Linux system was downloaded during setup');
    expect(buttons(page)).toEqual(['Back', 'Prepare']);
  });

  test('3 Prepare: failed twice shows the reason, Copy details, Try again and Continue without', async () => {
    const { ctl, html } = await at(3, {
      needs: ['sandbox'],
      sandboxRuns: [[{ fail: 'image_damaged', message: "its Linux system didn't pass." }]],
    });
    await ctl.prepare();
    expect(buttons(html())).toEqual(['Copy details', 'Back', 'Try again']);
    await ctl.prepare();
    const page = html();
    expect(page).toContain('Couldn&#x27;t prepare Alex&#x27;s computer: its Linux system');
    expect(buttons(page)).toEqual([
      'Copy details',
      'Back',
      "Continue without Alex's computer",
      'Try again',
    ]);
  });

  test('3 Prepare: ready shows Continue', async () => {
    const { ctl, html } = await at(3, { needs: ['sandbox'] });
    await ctl.prepare();
    expect(html()).toContain('✓ Alex&#x27;s computer is ready.');
    expect(buttons(html())).toEqual(['Back', 'Continue']);
  });

  test("4 Connect OpenRouter: password field, Get a key, I'll do this later, Continue off", async () => {
    const page = (await at(4, { needs: ['provider'] })).html();
    expect(page).toContain('Connect OpenRouter');
    expect(page).toContain('Step 4 of 7');
    expect(page).toMatch(/<input id="su-key-openrouter"[^>]*type="password"/);
    expect(page).toMatch(/<input id="su-key-openrouter"[^>]*autoComplete="off"/);
    expect(page).toMatch(/<input id="su-key-openrouter"[^>]*spellCheck="false"/);
    expect(page).toContain('href="https://openrouter.ai/settings/keys"');
    expect(page).not.toMatch(/<form/);
    expect(buttons(page)).toEqual(['Test', 'Back', "I'll do this later", 'Continue']);
    expect(page).toMatch(/<button type="button" class="su-btn primary" disabled="">Continue/);
  });

  test('4 after a passing test: Connected with credit, and the models with price hints', async () => {
    const { ctl, html } = await at(4);
    await ctl.testKey('openrouter', FAKE_KEY);
    const page = html();
    expect(page).toContain('✓ Connected. This key has $8.40 left of its limit.');
    expect(page).toContain('DeepSeek V4.1 Flash');
    expect(page).toContain('Fast and good value. Tested with Alex.');
    expect(page).toContain('Choose another model…');
    expect(page).not.toContain('A stronger model'); // until Choose another model…
    expect(page).toMatch(/<button type="button" class="su-btn primary">Continue/);
  });

  test('4 a refused key: the plain error with Get a key', async () => {
    const { ctl, html } = await at(4, {
      tests: { openrouter: [{ ok: false, code: 'key_refused', message: '' }] },
    });
    await ctl.testKey('openrouter', FAKE_KEY);
    expect(html()).toContain('That key wasn&#x27;t accepted.');
    expect(html()).toContain('>Get a key</a>');
  });

  test('4 a key already in the Keychain: only •••• last4, with Test, Replace and Remove', async () => {
    const page = (await at(4, { providerKey: savedKey('a1b2') })).html();
    expect(page).toContain('key •••• a1b2');
    expect(page).not.toMatch(/type="password"/);
    expect(buttons(page)).toEqual([
      'Test',
      'Replace',
      'Remove',
      'Choose another model…',
      'Back',
      'Continue',
    ]);
  });

  test('4 a key set by the environment: no Replace or Remove', async () => {
    const page = (
      await at(4, { providerKey: savedKey('a1b2', { setByEnvironment: true }) })
    ).html();
    expect(page).toContain('Set when Annex was started');
    expect(buttons(page)).not.toContain('Replace');
  });

  test('5 Web search: optional, with Skip', async () => {
    const page = (await at(5)).html();
    expect(page).toContain('Web search <span class="su-optional">optional</span>');
    expect(page).toMatch(/<input id="su-key-tinyfish"[^>]*type="password"/);
    expect(buttons(page)).toEqual(['Test', 'Back', 'Skip', 'Continue']);
  });

  test('6 Spending limits: $2 and $5 with an estimate from the model price', async () => {
    const page = (await at(6)).html();
    expect(page).toContain('value="$2.00"');
    expect(page).toContain('value="$5.00"');
    expect(page).toContain('With DeepSeek V4.1 Flash, $5 is roughly 3800 typical answers');
    expect(buttons(page)).toEqual(['Back', 'Skip', 'Continue']);
  });

  test('6 an invalid limit is marked inline', async () => {
    const { ctl, html } = await at(6);
    ctl.setLimit('conversation', '0');
    await ctl.continueLimits();
    expect(html()).toContain('aria-invalid="true"');
    expect(html()).toContain('Enter an amount above $0.');
  });

  test('6 a limit set by the environment is read-only', async () => {
    const page = (await at(6, { settings: { setByEnvironment: ['dailyCapUsd'] } })).html();
    expect(page).toMatch(/id="su-limit-daily"[^>]*readOnly=""/);
    expect(page).toContain('Set when Annex was started');
  });

  test('7 Names: Alex by default, your name optional and local', async () => {
    const page = (await at(7)).html();
    expect(page).toContain('value="Alex"');
    expect(page).toContain('Your name <span class="su-faint">(optional)</span>');
    expect(page).toContain('It isn&#x27;t sent to the AI.');
    expect(buttons(page)).toEqual(['Back', 'Skip', 'Continue']);
  });

  test("8 You're ready: the summary with Change links, three starter ideas", async () => {
    const page = (
      await at(8, { providerKey: savedKey('a1b2'), settings: { yourName: 'Sam K.' } })
    ).html();
    expect(page).toContain('OpenRouter · DeepSeek V4.1 Flash');
    expect(page).toContain('key •••• a1b2');
    expect(page).toContain('$2 per conversation · $5 per day');
    expect(page).toContain('Alex · you: Sam K.');
    expect(buttons(page)).toEqual([
      'Change',
      'Change',
      'Change',
      'Change',
      'Summarise a PDF',
      'Plan a weekend trip',
      'Tidy a folder of receipts',
      'Back',
      'Start your first conversation',
    ]);
  });

  test('8 without an AI service: says so, and the starter ideas wait', async () => {
    const page = (await at(8, { needs: ['provider'] })).html();
    expect(page).toContain('Not connected yet');
    expect(page).toMatch(
      /<button type="button" disabled="" title="Connect OpenRouter first">Summarise a PDF/,
    );
  });

  test("0 Mac check: what's wrong and what passed; no way forward on an Intel Mac", async () => {
    const page = (await at(1, { platform: mac({ appleSilicon: false, freeDiskGb: 38 }) })).html();
    expect(page).toContain('This Mac can&#x27;t run Annex');
    expect(page).toContain('Intel processor found');
    expect(page).toContain('38 GB free disk space (5 GB needed)');
    expect(page).toContain('macOS 26.1');
    expect(buttons(page)).toEqual(['Copy details']);
  });

  test('0 low disk: Check again', async () => {
    const page = (await at(1, { platform: mac({ freeDiskGb: 1 }) })).html();
    expect(buttons(page)).toEqual(['Copy details', 'Check again']);
  });

  test('Run setup again: Done instead of Start your first conversation', async () => {
    const fake = fakeClient({ done: upTo(8), providerKey: savedKey('a1b2') });
    const ctl = new SetupController(fake.client, () => undefined, 'again');
    await ctl.load(8);
    const page = renderToStaticMarkup(<SetupScreen view={ctl.get()} ctl={ctl} />);
    expect(page).toContain('>Done</button>');
  });
});

describe('keys stay out of the page (§8)', () => {
  test('after Save, the key appears nowhere in the rendered page', async () => {
    const { ctl, html } = await at(4);
    await ctl.testKey('openrouter', FAKE_KEY);
    await ctl.continueProvider(FAKE_KEY);
    ctl.back();
    const page = html();
    expect(page).toContain('key •••• wxyz');
    expect(page).not.toContain(FAKE_KEY);
    expect(page).not.toContain(FAKE_KEY.slice(0, 12));
    ctl.change(8);
    expect(html()).not.toContain(FAKE_KEY.slice(0, 12));
  });

  test('the key field never carries a value attribute', async () => {
    const { ctl, html } = await at(5);
    await ctl.testKey('tinyfish', FAKE_SEARCH_KEY);
    expect(html()).not.toMatch(/<input id="su-key-tinyfish"[^>]*value=/);
    expect(html()).not.toContain(FAKE_SEARCH_KEY);
  });

  test('the screens keep the key out of React state, browser storage and logs', async () => {
    const source = await Bun.file(new URL('../src/setup/Setup.tsx', import.meta.url)).text();
    expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie/);
    expect(source).not.toMatch(/readText\(/); // never reads the clipboard
    expect(source).toContain("ref.current.value = ''");
    for (const file of ['controller.ts', 'flow.ts', 'gate.ts', 'client.ts']) {
      const text = await Bun.file(new URL(`../src/setup/${file}`, import.meta.url)).text();
      expect(text).not.toMatch(/localStorage|sessionStorage|indexedDB|console\./);
    }
  });

  test('Copy details text cuts out anything shaped like a key, and home paths', () => {
    expect(scrub(`bad key ${FAKE_KEY} at /Users/sam/x`)).toBe('bad key [key removed] at ~/x');
  });
});

describe('banners in the app (FS-Q4, FS-Q5)', () => {
  const state = (needs: SetupNeed[]) => ({
    completedSteps: [],
    skippedSteps: [],
    nextStep: null,
    needs,
    platform: GOOD_MAC,
    sandbox: {
      state: 'ready' as const,
      failures: 0,
      diskGb: 1,
      totals: { count: 0, running: 0, paused: 0, diskUsedGb: null },
    },
  });
  test('no AI service: Connect an AI service to start chatting', () => {
    const html = renderToStaticMarkup(
      <SetupBanners status={state(['provider'])} agentName="Alex" />,
    );
    expect(html).toContain('Connect an AI service to start chatting');
  });
  test('no computer: Alex can only chat and search', () => {
    const html = renderToStaticMarkup(
      <SetupBanners status={state(['sandbox'])} agentName="Robin" />,
    );
    expect(html).toContain(
      'Robin&#x27;s computer isn&#x27;t ready, so Robin can only chat and search the web.',
    );
  });
  test('nothing missing: nothing shown', () => {
    expect(renderToStaticMarkup(<SetupBanners status={state([])} agentName="Alex" />)).toBe('');
  });
});

describe('the welcome suggestions are starter ideas, not test commands (public-release.md S2)', () => {
  test('Studio offers the three starter ideas', async () => {
    const studio = await Bun.file(
      new URL('../src/candidates/studio/Studio.tsx', import.meta.url),
    ).text();
    expect(studio).not.toMatch(/'run ls \/'|'fail'|'change touch notes\.txt'|SUGGESTIONS/);
    expect(studio).toContain('STARTER_IDEAS.map');
  });
});

describe('price hints (ai-providers.md §7)', () => {
  test('a cheap model and a dearer one', () => {
    expect(priceHint(CHEAP_MODEL)).toBe('under 1¢ an answer · ≈ 3800 answers for $5');
    expect(priceHint(DEAR_MODEL)).toBe('about 2¢ an answer · ≈ 230 answers for $5');
    expect(priceHint({ ...CHEAP_MODEL, priceHint: undefined })).toBeUndefined();
  });
  test('a free model', () => {
    expect(
      budgetHint({ ...CHEAP_MODEL, priceHint: { perAnswerUsd: 0, answersPerFiveUsd: 0 } }, 5),
    ).toBe("This model is free to run; limits don't apply.");
  });
});

describe('the step 3 stream', () => {
  test('reads server-sent events split across chunks', async () => {
    const chunks = [
      'data: {"type":"progress","stage":"verifying","message":"Checking","percent":20}\n\nda',
      'ta: {"type":"progress","stage":"preparing","message":"Getting ready"}\n\n: comment\n\n',
      'data: {"type":"done","setup":{"nextStep":"provider"}}\n\n',
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
        controller.close();
      },
    });
    const seen: unknown[] = [];
    await readEventStream(body, (data) => seen.push(parseSandboxEvent(data)));
    expect(seen).toEqual([
      { type: 'progress', stage: 'verifying', message: 'Checking', percent: 20 },
      { type: 'progress', stage: 'preparing', message: 'Getting ready' },
      { type: 'done', setup: { nextStep: 'provider' } },
    ]);
  });
  test('ignores what it does not know', () => {
    expect(parseSandboxEvent('not json')).toBeUndefined();
    expect(parseSandboxEvent('{"type":"other"}')).toBeUndefined();
    expect(parseSandboxEvent('{"type":"failed","code":"x"}')).toBeUndefined();
  });
});
