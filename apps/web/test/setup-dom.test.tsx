/**
 * First-run setup clicked through in a DOM (happy-dom), as a person would: each step, a failure,
 * resume, and the key gone from the page after Save.
 */
/* eslint-disable @typescript-eslint/require-await -- async act() flushes React's work, even for a sync click */
/* eslint-disable @typescript-eslint/unbound-method -- the native value setter is called with .call(input) */
import { restoreGlobals, win } from './dom-env.ts';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import type { SetupStepNumber } from '../src/setup/contract.ts';
import { fakeClient, FAKE_KEY, mac, type FakeOptions } from './setup-fake-client.ts';

// react-dom decides whether it has a DOM when it loads, so load it (and the screens) only now.
let createRoot: typeof import('react-dom/client').createRoot;
let Setup: typeof import('../src/setup/Setup.tsx').Setup;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Setup } = await import('../src/setup/Setup.tsx'));
});
afterAll(restoreGlobals);

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  win.document.body.innerHTML = '';
});

const done = (n: number) => [1, 2, 3, 4, 5, 6, 7, 8].slice(0, n) as SetupStepNumber[];

async function open(options: FakeOptions = {}) {
  const fake = fakeClient(options);
  const finished: (string | undefined)[] = [];
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  await act(async () => {
    root = createRoot(container as unknown as HTMLElement);
    root.render(
      <Setup client={fake.client} mode="first" onFinish={(starter) => finished.push(starter)} />,
    );
  });
  await settle();
  return { fake, finished };
}

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => await Promise.resolve());
}

const heading = () => win.document.querySelector('h1')?.textContent ?? '';
const body = () => win.document.body.innerHTML;

function button(label: string) {
  const found = [...win.document.querySelectorAll('button')].find(
    (b) => b.textContent.trim() === label,
  );
  if (!found) throw new Error(`no button "${label}" on "${heading()}"`);
  return found;
}

async function click(label: string) {
  const b = button(label);
  expect(b.disabled).toBe(false);
  await act(async () => {
    b.click();
  });
  await settle();
}

async function type(selector: string, value: string) {
  const input = win.document.querySelector(selector) as unknown as HTMLInputElement | null;
  if (!input) throw new Error(`no ${selector}`);
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
  });
}

const allInputValues = () =>
  [...win.document.querySelectorAll('input')].map((i) => (i as unknown as HTMLInputElement).value);

describe('clicking through first-run setup', () => {
  test('the whole flow, from Welcome to the first conversation', async () => {
    const { fake, finished } = await open({ needs: ['sandbox', 'provider'] });
    expect(heading()).toBe('Meet Alex');
    await click('Get started');
    expect(heading()).toBe("What Alex can and can't do");
    expect(body()).toContain('Step 2 of 7');
    await click('I understand');
    expect(heading()).toBe("Prepare Alex's computer");
    await click('Prepare');
    expect(body()).toContain("✓ Alex's computer is ready.");
    await click('Continue');
    expect(heading()).toBe('Connect OpenRouter');
    expect(button('Continue').disabled).toBe(true);

    await type('#su-key-openrouter', FAKE_KEY);
    await click('Test');
    expect(body()).toContain('✓ Connected. This key has $8.40 left of its limit.');
    await click('Continue');
    expect(fake.called('saveKey')[0]?.args).toEqual(['openrouter', FAKE_KEY]);
    expect(heading()).toBe('Web search optional');

    await click('Skip');
    expect(heading()).toBe('Spending limits');
    await type('#su-limit-daily', '$12');
    await click('Continue');
    expect(heading()).toBe('Names');
    await type('#su-agent-name', 'Robin');
    await type('#su-user-name', 'Sam K.');
    await click('Continue');
    expect(heading()).toBe("You're ready");
    expect(body()).toContain('$2 per conversation · $12 per day');
    expect(body()).toContain('Robin · you: Sam K.');
    expect(body()).toContain('key •••• wxyz');

    await click('Plan a weekend trip');
    expect(finished).toEqual(['Plan a weekend trip']);
    expect(fake.called('completeStep').map((c) => c.args[0])).toEqual([
      'welcome',
      'can-and-cant',
      'sandbox',
      'provider',
      'web-search',
      'limits',
      'names',
      'ready',
    ]);
  });

  test('after Save the key is nowhere in the page, not even in an input', async () => {
    await open({ done: done(3) });
    await type('#su-key-openrouter', FAKE_KEY);
    expect(allInputValues()).toContain(FAKE_KEY); // while typing, only in the field itself
    expect(body()).not.toContain(FAKE_KEY); // never as an attribute
    await click('Test');
    await click('Continue');
    expect(heading()).toBe('Web search optional');
    await click('Back');
    expect(heading()).toBe('Connect OpenRouter');
    expect(body()).toContain('key •••• wxyz');
    expect(body()).not.toContain(FAKE_KEY.slice(0, 12));
    expect(allInputValues()).not.toContain(FAKE_KEY);
  });

  test('if saving the step fails after the key is saved, the field is still emptied', async () => {
    await open({ done: done(3), failCompleteStep: true });
    await type('#su-key-openrouter', FAKE_KEY);
    await click('Test');
    await click('Continue');
    expect(heading()).toBe('Connect OpenRouter');
    expect(body()).toContain("Couldn't save that");
    expect(allInputValues()).not.toContain(FAKE_KEY);
    expect(body()).not.toContain(FAKE_KEY.slice(0, 12));
  });

  test('the key field is a password field the browser doesn’t fill or check', async () => {
    await open({ done: done(3) });
    const input = win.document.querySelector('#su-key-openrouter');
    expect(input?.getAttribute('type')).toBe('password');
    expect(input?.getAttribute('autocomplete')).toBe('off');
    expect(input?.getAttribute('spellcheck')).toBe('false');
    expect(input?.closest('form')).toBeNull();
  });

  test('a wrong key shows the plain error, and changing it clears the result', async () => {
    await open({
      done: done(3),
      tests: { openrouter: [{ ok: false, code: 'key_refused', message: '' }] },
    });
    await type('#su-key-openrouter', 'sk-or-v1-wrong');
    await click('Test');
    expect(body()).toContain("That key wasn't accepted.");
    expect(button('Continue').disabled).toBe(true);
    await type('#su-key-openrouter', 'sk-or-v1-wrong2');
    expect(body()).not.toContain("That key wasn't accepted.");
  });

  test("I'll do this later goes on to web search", async () => {
    await open({ done: done(3), needs: ['provider'] });
    await click("I'll do this later");
    expect(heading()).toBe('Web search optional');
  });

  test('Prepare fails twice, then Continue without Alex’s computer', async () => {
    await open({
      done: done(2),
      needs: ['sandbox'],
      sandboxRuns: [[{ fail: 'image_damaged', message: 'fingerprint mismatch.' }]],
    });
    await click('Prepare');
    expect(body()).toContain('fingerprint mismatch.');
    expect(() => button("Continue without Alex's computer")).toThrow();
    await click('Try again');
    await click("Continue without Alex's computer");
    expect(heading()).toBe('Connect OpenRouter');
  });

  test('resume: a reload opens at the first unfinished step', async () => {
    await open({ done: done(5) });
    expect(heading()).toBe('Spending limits');
    expect(body()).toContain('Step 6 of 7');
  });

  test('an invalid name stays on the step with an inline message', async () => {
    await open({ done: done(6) });
    await type('#su-agent-name', '<Alex>');
    await click('Continue');
    expect(heading()).toBe('Names');
    expect(body()).toContain('Use only letters, numbers, spaces');
    expect(win.document.querySelector('#su-agent-name')?.getAttribute('aria-invalid')).toBe('true');
  });

  test('Change on the summary goes to the step and back', async () => {
    await open({ done: done(7) });
    await act(async () => {
      (
        win.document.querySelector(
          '[aria-label="Change spending limits"]',
        ) as unknown as HTMLElement
      ).click();
    });
    expect(heading()).toBe('Spending limits');
    await click('Continue');
    expect(heading()).toBe("You're ready");
  });

  test('a Mac that can’t run Annex stops at the check', async () => {
    await open({
      platform: mac({ appleSilicon: false }),
    });
    expect(heading()).toBe("This Mac can't run Annex");
    expect(() => button('Get started')).toThrow();
  });
});
