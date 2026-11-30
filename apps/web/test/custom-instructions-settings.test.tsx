import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { DEFAULT_MEMORY_LIMITS, SCRIPTED_MODEL, type AppSettings } from '@alexagent/protocol';
import { ApiFailure } from '../src/api.ts';
import {
  SettingsScreen,
  type SettingsScreenProps,
} from '../src/candidates/studio/SettingsScreen.tsx';

const settings: AppSettings = {
  agentName: 'Alex',
  yourName: null,
  defaultModel: SCRIPTED_MODEL,
  models: [SCRIPTED_MODEL],
  webSearch: false,
  webSearchReady: false,
  budget: { conversationCapUsd: 2, dailyCapUsd: 5, todayUsd: 0 },
  setByEnvironment: [],
  version: '0.2.1',
  aboutYou: null,
  howToWork: null,
  memory: { enabled: true, askFirst: true },
  memoryLimits: { ...DEFAULT_MEMORY_LIMITS },
  memoryLimitsSetByEnvironment: [],
};

const disconnected = { status: 'not-connected', setByEnvironment: false } as const;
const noop = () => undefined;
let dom: Window;
let root: Root;
let container: HTMLDivElement;
const originals = new Map<string, PropertyDescriptor | undefined>();

beforeEach(async () => {
  dom = new Window({ url: 'http://127.0.0.1:45391/' });
  for (const [name, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    Node: dom.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  container = document.createElement('div');
  document.body.append(container);
  const { createRoot } = await import('react-dom/client');
  root = createRoot(container);
});

afterEach(async () => {
  try {
    await flush(() => root.unmount());
    await dom.happyDOM.close();
  } finally {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    originals.clear();
  }
});

async function render(onSave: SettingsScreenProps['onSave'], appSettings = settings) {
  await flush(() =>
    root.render(
      <SettingsScreen
        section="assistant"
        settings={appSettings}
        userName=""
        models={[]}
        openrouter={disconnected}
        tinyfish={disconnected}
        version={settings.version}
        locks={{}}
        computer={{ state: 'Ready' }}
        theme="system"
        onTheme={noop}
        onSave={onSave}
        onTest={() => Promise.resolve()}
        onRemove={() => Promise.resolve()}
        onKey={noop}
        onPrivacy={noop}
        onDone={noop}
      />,
    ),
  );
}

function box(label: string) {
  const field = [...container.querySelectorAll('label')].find(
    (item) => item.firstChild?.textContent === label,
  );
  const textarea = field?.querySelector('textarea');
  const form = textarea?.form;
  const save = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  const counter = form?.querySelector('small');
  if (!textarea || !form || !save || !counter) throw new Error('Missing settings field ' + label);
  return { textarea, form, save, counter };
}

async function type(textarea: HTMLTextAreaElement, value: string) {
  // Use the native setter to bypass React's value tracker, as a browser edit would.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')?.set;
  if (!setter) throw new Error('Textarea setter unavailable');
  await flush(() => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
}

async function flush(action: () => void) {
  await act(async () => {
    action();
    await Promise.resolve();
  });
}

test('Alex and you saves each instruction box independently and can clear a saved value', async () => {
  const onSave = mock<SettingsScreenProps['onSave']>(() => Promise.resolve());
  await render(onSave, { ...settings, aboutYou: 'Previously saved' });
  expect(container.querySelector('#settings-assistant h2')?.textContent).toBe('Alex and you');
  const about = box('About you');
  const work = box('How Alex should work for you');
  await type(work.textarea, '  Use British spelling. ');
  await type(about.textarea, '');
  await flush(() => work.save.click());
  expect(onSave.mock.calls).toEqual([[{ howToWork: 'Use British spelling.' }]]);
  expect(about.textarea.value).toBe('');
  await flush(() => about.save.click());
  expect(onSave.mock.calls.at(-1)).toEqual([{ aboutYou: '' }]);
});

test('CI-5 page: a made-up key gets the fixed refusal and remains an unsaved draft', async () => {
  const message = "This looks like a password or key. Annex doesn't send those to the AI.";
  const onSave = mock<SettingsScreenProps['onSave']>(() =>
    Promise.reject(new ApiFailure(422, 'refused', message)),
  );
  await render(onSave, { ...settings, aboutYou: 'Previously saved' });
  const { textarea, form, save } = box('About you');
  const text = 'My key is sk-or-v1-FAKE0123456789abcdef0123456789abcdef';
  await type(textarea, text);
  await flush(() => save.click());
  expect(onSave.mock.calls).toEqual([[{ aboutYou: text }]]);
  expect(form.querySelector('[role="alert"]')?.textContent).toBe(message);
  expect(textarea.value).toBe(text);
  await render(onSave, { ...settings, aboutYou: 'Previously saved' });
  expect(box('About you').textarea.value).toBe(text);
});

test('CI-7 page: 1,600 characters stay in the box with a red counter and Save is refused', async () => {
  const onSave = mock<SettingsScreenProps['onSave']>(() => Promise.resolve());
  await render(onSave);
  const { textarea, form, save, counter } = box('How Alex should work for you');
  const text = 'x'.repeat(1600);
  await type(textarea, text);
  expect(textarea.value).toBe(text);
  expect(counter.textContent).toBe('1,600 of 1,500');
  expect(counter.classList.contains('st-account-danger')).toBe(true);
  await flush(() => save.click());
  expect(onSave).not.toHaveBeenCalled();
  expect(form.querySelector('[role="alert"]')?.textContent).toBe(
    'Too long: 1,500 characters at most.',
  );
  expect(textarea.value).toBe(text);
});

test('the page counts an owl as one character and saves 751 of them', async () => {
  const onSave = mock<SettingsScreenProps['onSave']>(() => Promise.resolve());
  await render(onSave);
  const { textarea, save, counter } = box('About you');
  const text = '🦉'.repeat(751);
  await type(textarea, ' ' + text + ' ');
  expect(counter.textContent).toBe('751 of 1,500');
  expect(counter.classList.contains('st-account-danger')).toBe(false);
  await flush(() => save.click());
  expect(onSave.mock.calls).toEqual([[{ aboutYou: text }]]);
});

test('the page saves 1,500 characters and refuses 1,501', async () => {
  const onSave = mock<SettingsScreenProps['onSave']>(() => Promise.resolve());
  await render(onSave);
  const { textarea, form, save, counter } = box('How Alex should work for you');
  const atLimit = 'x'.repeat(1500);
  await type(textarea, atLimit);
  expect(counter.textContent).toBe('1,500 of 1,500');
  expect(counter.classList.contains('st-account-danger')).toBe(false);
  expect(form.querySelector('[role="alert"]')).toBeNull();
  await flush(() => save.click());
  expect(onSave.mock.calls).toEqual([[{ howToWork: atLimit }]]);

  await type(textarea, atLimit + 'x');
  expect(counter.textContent).toBe('1,501 of 1,500');
  expect(counter.classList.contains('st-account-danger')).toBe(true);
  await flush(() => save.click());
  expect(onSave).toHaveBeenCalledTimes(1);
  expect(form.querySelector('[role="alert"]')?.textContent).toBe(
    'Too long: 1,500 characters at most.',
  );
});

test('both counters use the launch limit and show where it was set', async () => {
  const onSave = mock<SettingsScreenProps['onSave']>(() => Promise.resolve());
  await render(onSave, {
    ...settings,
    memoryLimits: { ...settings.memoryLimits, instructionsMaxChars: 5 },
    memoryLimitsSetByEnvironment: ['instructionsMaxChars'],
  });
  const about = box('About you');
  const work = box('How Alex should work for you');
  expect(about.counter.textContent).toBe('0 of 5');
  expect(work.counter.textContent).toBe('0 of 5');
  expect(
    [...container.querySelectorAll('p')].some(
      (p) => p.textContent === 'Set when Annex was started',
    ),
  ).toBe(true);
  await type(about.textarea, '12345');
  await type(work.textarea, 'abcde');
  expect(about.counter.textContent).toBe('5 of 5');
  expect(work.counter.textContent).toBe('5 of 5');
  await flush(() => about.save.click());
  await flush(() => work.save.click());
  expect(onSave.mock.calls).toEqual([[{ aboutYou: '12345' }], [{ howToWork: 'abcde' }]]);
});

test('saving keeps keyboard focus in the same textarea when the saved value refreshes', async () => {
  const pending = Promise.withResolvers<undefined>();
  const onSave = mock<SettingsScreenProps['onSave']>(() => pending.promise);
  await render(onSave, { ...settings, aboutYou: 'Before' });
  const { textarea, save } = box('About you');
  await type(textarea, 'After');
  await flush(() => {
    save.focus();
    save.click();
  });
  await render(onSave, { ...settings, aboutYou: 'After' });
  await flush(() => pending.resolve(undefined));
  expect(box('About you').textarea).toBe(textarea);
  expect(box('About you').save).toBe(save);
  expect(document.activeElement).toBe(textarea);
  expect(textarea.value).toBe('After');
  expect(save.disabled).toBe(true);
});
