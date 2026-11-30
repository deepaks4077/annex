import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { act, useState, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { DEFAULT_MEMORY_LIMITS, type AppSettings } from '@alexagent/protocol';
import { AccountMenu, type AccountMenuProps } from '../src/candidates/studio/AccountMenu.tsx';
import { ModelDialog } from '../src/candidates/studio/ModelDialog.tsx';
import { KeyDialog } from '../src/candidates/studio/KeyDialog.tsx';
import { RemoveDataDialog } from '../src/candidates/studio/RemoveDataDialog.tsx';
import {
  SettingsScreen,
  type SettingsScreenProps,
} from '../src/candidates/studio/SettingsScreen.tsx';
import type { KeyActions } from '../src/candidates/studio/account-types.ts';

let dom: Window;
let root: Root;
let browserWindow: typeof globalThis;
let container: HTMLDivElement;
const originals = new Map<string, PropertyDescriptor | undefined>();

beforeEach(async () => {
  dom = new Window({ url: 'http://localhost/#conversation-test' });
  browserWindow = dom as unknown as typeof globalThis;
  // Install before loading React DOM's event support; restore descriptors after every test
  // so the other Bun files continue to exercise their ordinary SSR environment.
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
  // happy-dom does not implement native modal focus trapping. These tests exercise
  // React's focus restoration and dialog lifecycle, not browser modal behavior.
  dom.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  dom.HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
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

const render = async (node: ReactNode) => {
  await flush(() => root.render(node));
};
function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('Missing expected DOM element');
  return value;
}
async function flush(action: () => void) {
  await act(async () => {
    action();
    await Promise.resolve();
  });
}
// The selector determines the expected DOM subtype at each call site.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
function get<T extends Element = Element>(selector: string): T {
  const element = container.querySelector<T>(selector);
  if (!element) throw new Error(`Missing element: ${selector}`);
  return element;
}
function button(text: string, scope: ParentNode = container): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll('button')).find(
    (item) => item.textContent === text,
  );
  if (!found) throw new Error(`Missing button: ${text}`);
  return found;
}
const click = async (element: HTMLElement) => {
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
};
const key = async (element: Element, value: string) => {
  await flush(() => {
    element.dispatchEvent(
      new browserWindow.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }),
    );
  });
};
async function type(input: HTMLInputElement, value: string) {
  // Bypass React's instance value tracker as a real user edit does.
  const descriptor = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value');
  // The native setter is explicitly called with the input as its receiver.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const setter = descriptor?.set;
  if (!setter) throw new Error('Missing native input setter');
  await flush(() => {
    setter.call(input, value);
    input.dispatchEvent(new browserWindow.Event('input', { bubbles: true }));
  });
}
const noop = () => {};
const settings: AppSettings = {
  yourName: 'Ada',
  aboutYou: null,
  howToWork: null,
  memory: { enabled: true, askFirst: true },
  memoryLimits: { ...DEFAULT_MEMORY_LIMITS },
  memoryLimitsSetByEnvironment: [],
  webSearchReady: true,
  setByEnvironment: [],
  version: '0.1.0',
  models: ['example/model'],
  defaultModel: 'example/model',
  webSearch: true,
  agentName: 'Alex',
  budget: { conversationCapUsd: 2, dailyCapUsd: 10, todayUsd: 1 },
};
const menuProps: AccountMenuProps = {
  name: 'Ada',
  openrouter: { status: 'connected', last4: '1234' },
  tinyfish: { status: 'not-connected' },
  settings,
  modelName: 'Example',
  version: '0.1.0',
  theme: 'system',
  onTheme: noop,
  onKey: noop,
  onSettings: noop,
  onPrivacy: noop,
};
const screenProps: SettingsScreenProps = {
  section: 'ai',
  settings,
  userName: 'Ada',
  models: [],
  openrouter: menuProps.openrouter,
  tinyfish: menuProps.tinyfish,
  version: '0.1.0',
  locks: {},
  computer: { state: 'Ready' },
  theme: 'system',
  onTheme: noop,
  onSave: async () => {},
  onTest: async () => {},
  onRemove: async () => {},
  onKey: noop,
  onPrivacy: noop,
  onDone: noop,
};

test('account arrows wrap, Home/End move focus, Escape restores trigger, and disabled items are skipped', async () => {
  await render(
    <AccountMenu {...menuProps} openrouter={{ ...menuProps.openrouter, setByEnvironment: true }} />,
  );
  const trigger = get<HTMLButtonElement>('[aria-haspopup="menu"]');
  trigger.focus();
  await key(trigger, 'ArrowDown');
  const items = Array.from(
    container.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)'),
  );
  expect(document.activeElement).toBe(required(items[0]));
  expect(items[0]?.textContent).toMatch(/^Model/);
  await key(required(document.activeElement), 'ArrowDown');
  expect(document.activeElement).toBe(required(items[1]));
  await key(required(document.activeElement), 'End');
  expect(document.activeElement).toBe(required(items.at(-1)));
  await key(required(document.activeElement), 'ArrowDown');
  expect(document.activeElement).toBe(required(items[0]));
  await key(required(document.activeElement), 'ArrowUp');
  expect(document.activeElement).toBe(required(items.at(-1)));
  await key(required(document.activeElement), 'Home');
  expect(document.activeElement).toBe(required(items[0]));
  await key(required(document.activeElement), 'Escape');
  expect(container.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  await key(trigger, 'ArrowUp');
  expect(document.activeElement?.textContent).toContain('Privacy');
});

test('account click opens, actions return focus, and outside pointer dismisses without stealing focus', async () => {
  const onSettings = mock(noop);
  await render(<AccountMenu {...menuProps} onSettings={onSettings} />);
  const trigger = get<HTMLButtonElement>('[aria-haspopup="menu"]');
  await click(trigger);
  await click(
    required(
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((item) =>
        item.textContent.includes('Limits'),
      ),
    ),
  );
  expect(onSettings).toHaveBeenCalledWith('spending');
  expect(document.activeElement).toBe(trigger);
  await click(trigger);
  const outside = document.createElement('button');
  document.body.append(outside);
  outside.focus();
  await flush(() => {
    outside.dispatchEvent(new browserWindow.PointerEvent('pointerdown', { bubbles: true }));
  });
  expect(container.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(outside);
});

function KeyHarness({ actions, onSaved = noop }: { actions: KeyActions; onSaved?: () => void }) {
  const [open, setOpen] = useState(true);
  return open ? (
    <KeyDialog
      service="openrouter"
      card={{ status: 'connected', last4: 'old4' }}
      actions={actions}
      onSaved={onSaved}
      onClose={() => setOpen(false)}
    />
  ) : null;
}

test('password Test failure leaves Save disabled and never replaces the old key', async () => {
  const actions: KeyActions = {
    test: mock(() => Promise.resolve({ ok: false as const, code: 'key_refused' })),
    save: mock(async () => {}),
  };
  await render(<KeyHarness actions={actions} />);
  const input = get<HTMLInputElement>('input');
  expect(input.type).toBe('password');
  expect(input.value).toBe('');
  expect(document.activeElement).toBe(input);
  expect(button('Test').disabled).toBe(true);
  expect(button('Save').disabled).toBe(true);
  await type(input, 'fake-rejected-test-key');
  await click(button('Test'));
  expect(actions.test).toHaveBeenCalledWith('openrouter', 'fake-rejected-test-key');
  expect(get('[role="status"]').textContent).toContain("That key wasn't accepted");
  expect(button('Save').disabled).toBe(true);
  await click(button('Save'));
  expect(actions.save).not.toHaveBeenCalled();
});

test('successful Test enables Save; editing invalidates it until the changed key passes', async () => {
  const actions: KeyActions = {
    test: mock(() => Promise.resolve({ ok: true as const, creditUsd: 5 })),
    save: mock(async () => {}),
  };
  const saved = mock(noop);
  await render(<KeyHarness actions={actions} onSaved={saved} />);
  const input = get<HTMLInputElement>('input');
  await type(input, 'fake-first-test-key');
  await click(button('Test'));
  expect(button('Save').disabled).toBe(false);
  expect(get('[role="status"]').textContent).toContain('This key has $5.00 left of its limit.');
  expect(get('[role="status"]').textContent).not.toContain('account');
  await type(input, 'fake-changed-test-key');
  expect(button('Save').disabled).toBe(true);
  expect(container.querySelector('[role="status"]')).toBeNull();
  await click(button('Save'));
  expect(actions.save).not.toHaveBeenCalled();
  await click(button('Test'));
  await click(button('Save'));
  expect(actions.save).toHaveBeenCalledTimes(1);
  expect(actions.save).toHaveBeenCalledWith('openrouter', 'fake-changed-test-key');
  expect(saved).toHaveBeenCalledTimes(1);
  expect(input.value).toBe('');
  expect(container.querySelector('dialog')).toBeNull();
});

test('Cancel after a successful test preserves the old key, clears the detached password and returns focus', async () => {
  let storedKey = 'fake-old-stored-key';
  const actions: KeyActions = {
    test: mock(() => Promise.resolve({ ok: true as const })),
    save: mock((_service: string, value: string) => {
      storedKey = value;
      return Promise.resolve();
    }),
  };
  const trigger = document.createElement('button');
  document.body.append(trigger);
  trigger.focus();
  await render(<KeyHarness actions={actions} />);
  const input = get<HTMLInputElement>('input');
  await type(input, 'fake-cancelled-test-key');
  await click(button('Test'));
  expect(get('[role="status"]').textContent).toBe('Connected.');
  await click(button('Cancel'));
  expect(actions.save).not.toHaveBeenCalled();
  expect(storedKey).toBe('fake-old-stored-key');
  expect(input.value).toBe('');
  expect(input.isConnected).toBe(false);
  expect(container.querySelector('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test('settings saves spending and trimmed names, selects theme, and section links preserve the conversation hash', async () => {
  const onSave = mock(async (_change: Parameters<SettingsScreenProps['onSave']>[0]) => {});
  const onTheme = mock(noop);
  await render(<SettingsScreen {...screenProps} onSave={onSave} onTheme={onTheme} />);
  for (const [label, value, expected] of [
    ['Per conversation ($)', '3.25', { budget: { conversationCapUsd: 3.25 } }],
    ['Per day ($)', '20', { budget: { dailyCapUsd: 20 } }],
    ['Assistant’s name', '  Casey  ', { agentName: 'Casey' }],
    ['Your name (optional)', '  Grace  ', { yourName: 'Grace' }],
    ['Your name (optional)', '', { yourName: '' }],
  ] as const) {
    const form = Array.from(container.querySelectorAll('form')).find((item) =>
      item.textContent.includes(label),
    );
    if (!form) throw new Error(`Missing field ${label}`);
    await type(required(form.querySelector('input')), value);
    expect(button('Save', form).disabled).toBe(false);
    // happy-dom 21 checks decimal steps with floating-point remainder and rejects
    // valid cents values; leave browser constraint validation to browser tests.
    form.noValidate = true;
    await click(button('Save', form));
    expect(onSave).toHaveBeenLastCalledWith(expected);
  }
  const dark = Array.from(container.querySelectorAll('label'))
    .find((item) => item.textContent === 'Dark')
    ?.querySelector('input');
  if (!dark) throw new Error('Missing dark theme');
  await click(dark);
  expect(onTheme).toHaveBeenCalledWith('dark');
  for (const link of container.querySelectorAll<HTMLAnchorElement>(
    'nav[aria-label="Settings sections"] a',
  )) {
    await click(link);
    expect(dom.location.hash).toBe('#conversation-test');
    expect(document.activeElement).toBe(container.querySelector(`${link.hash} h2`));
  }
});

function RemoveHarness({ onRemove }: { onRemove: () => Promise<void> }) {
  const [open, setOpen] = useState(true);
  return open ? <RemoveDataDialog onRemove={onRemove} onClose={() => setOpen(false)} /> : null;
}

test('remove data requires exact lowercase delete before the API can run', async () => {
  const onRemove = mock(async () => {});
  await render(<RemoveHarness onRemove={onRemove} />);
  const input = get<HTMLInputElement>('input');
  for (const value of ['', 'Delete', 'DELETE', ' delete', 'delete ', 'delet']) {
    await type(input, value);
    expect(button('Remove all data').disabled).toBe(true);
    await click(button('Remove all data'));
    // A submit event (e.g. Enter) must also be guarded in the handler.
    await flush(() => {
      get('form').dispatchEvent(
        new browserWindow.Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(onRemove).not.toHaveBeenCalled();
  }
  await type(input, 'delete');
  expect(button('Remove all data').disabled).toBe(false);
  await click(button('Remove all data'));
  expect(onRemove).toHaveBeenCalledTimes(1);
  expect(button('Removing…').disabled).toBe(true);
});

test('remove data Cancel never calls the API even with a valid confirmation', async () => {
  const onRemove = mock(async () => {});
  await render(<RemoveHarness onRemove={onRemove} />);
  await type(get<HTMLInputElement>('input'), 'delete');
  await click(button('Cancel'));
  expect(onRemove).not.toHaveBeenCalled();
  expect(container.querySelector('dialog')).toBeNull();
});

const models = Array.from({ length: 200 }, (_, index) => ({
  id: `example/model-${index}`,
  label: `Example Model ${index}`,
  description: '',
  provider: 'example',
  tested: true,
}));
function ModelHarness({ onSelect }: { onSelect: (id: string) => Promise<void> }) {
  const [open, setOpen] = useState(true);
  return open ? (
    <ModelDialog
      models={models.slice(195)}
      selected="example/model-199"
      onSelect={onSelect}
      onMore={noop}
      onClose={() => setOpen(false)}
    />
  ) : null;
}

test('conversation model picker stays short and selects without changing the default', async () => {
  const onSelect = mock((_id: string) => Promise.resolve());
  await render(<ModelHarness onSelect={onSelect} />);
  expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(5);
  expect(container.querySelector('input[type="search"]')).toBeNull();
  expect((document.activeElement as HTMLInputElement).checked).toBe(true);
  expect(button('More models…')).toBeDefined();
  await click(get<HTMLInputElement>('input[type="radio"]'));
  expect(onSelect).toHaveBeenCalledWith('example/model-195');
  expect(container.querySelector('dialog')).toBeNull();
});

test('More models opens searchable Settings and switches this conversation only', async () => {
  const onSave = mock(async () => {});
  const onSelect = mock((_id: string) => Promise.resolve());
  function Harness() {
    const [more, setMore] = useState(false);
    return more ? (
      <SettingsScreen
        {...screenProps}
        onSave={onSave}
        models={models.map((m) => ({ ...m, priceHint: '' }))}
        modelSelection={{ selected: 'example/model-199', onSelect }}
      />
    ) : (
      <ModelDialog
        models={models.slice(195)}
        selected="example/model-199"
        onSelect={onSelect}
        onMore={() => setMore(true)}
        onClose={noop}
      />
    );
  }
  await render(<Harness />);
  await click(button('More models…'));
  expect(container.querySelector('dialog')).toBeNull();
  const search = get<HTMLInputElement>('input[type="search"]');
  await type(search, 'EXAMPLE MODEL 173');
  expect(container.querySelectorAll('input[name="default-model"]')).toHaveLength(1);
  await click(get<HTMLInputElement>('input[name="default-model"]'));
  expect(onSelect).toHaveBeenCalledWith('example/model-173');
  expect(onSave).not.toHaveBeenCalled();
});

test('model picker handles native Escape cancellation without selecting and restores focus', async () => {
  const onSelect = mock((_id: string) => Promise.resolve());
  const trigger = document.createElement('button');
  document.body.append(trigger);
  trigger.focus();
  await render(<ModelHarness onSelect={onSelect} />);
  await key(get('input'), 'Escape');
  // happy-dom has no native Escape default action; emit the cancel event a browser sends.
  await flush(() => {
    get('dialog').dispatchEvent(new browserWindow.Event('cancel', { cancelable: true }));
  });
  expect(onSelect).not.toHaveBeenCalled();
  expect(container.querySelector('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});
