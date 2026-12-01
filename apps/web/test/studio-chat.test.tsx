/**
 * Today's chat screen (Studio), clicked through in a DOM (happy-dom) as a person would: typing,
 * Enter, Stop, Retry, approvals, steps and the "no AI service" state (the acceptance
 * tests CH-*, AP-*, LM-*, SB-*, AM-6). The tests find things by what a person sees (roles, labels,
 * placeholders and visible text), never by class names or file layout, so they should survive a
 * swap of the chat components. The server is a stand-in (chat-fake-server.ts): no real app, no
 * model, no network.
 */
/* eslint-disable @typescript-eslint/require-await -- async act() flushes React's work, even for a sync event */
/* eslint-disable @typescript-eslint/unbound-method -- the native value setter is called with .call(box) */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import {
  IDLE_LIVE,
  PROTOCOL_VERSION,
  SCRIPTED_MODEL,
  SCRIPTED_SLOW_MODEL,
  type AppSettings,
  type ConversationSummary,
  type ListEvent,
  type MacEntry,
  type MacListing,
  type MacSearch,
  type MemoryCard,
  type MemoryItem,
  type MemoryLine,
  type SendMessageRequest,
} from '@alexagent/protocol';
import {
  FakeEventSource,
  FakeServer,
  approval,
  conversation,
  message,
  running,
  step,
  stepMessage,
  type Reply,
} from './chat-fake-server.ts';

// ---------- a browser window and a stand-in server ----------

const win = new Window({ url: 'http://127.0.0.1:4414/' });
let server = new FakeServer();
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [name, value] of Object.entries({
  window: win,
  document: win.document,
  navigator: win.navigator,
  location: win.location,
  HTMLElement: win.HTMLElement,
  HTMLInputElement: win.HTMLInputElement,
  HTMLTextAreaElement: win.HTMLTextAreaElement,
  Node: win.Node,
  Event: win.Event,
  KeyboardEvent: win.KeyboardEvent,
  MouseEvent: win.MouseEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  ResizeObserver: win.ResizeObserver,
  localStorage: win.localStorage,
  sessionStorage: win.sessionStorage,
  EventSource: FakeEventSource,
  fetch: (input: string, init?: RequestInit) => server.fetch(input, init),
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

// react-dom decides whether it has a DOM when it loads, so load it (and the app) only now.
let createRoot: typeof import('react-dom/client').createRoot;
let Studio: typeof import('../src/candidates/studio/Studio.tsx').Studio;
let STARTER_IDEAS: readonly string[];
let stopList: () => void;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Studio } = await import('../src/candidates/studio/Studio.tsx'));
  ({ STARTER_IDEAS } = await import('../src/setup/flow.ts'));
  const { listStore } = await import('../src/state/stores.ts');
  stopList = () => listStore.stop();
});

let root: Root | undefined;
beforeEach(() => {
  server = new FakeServer();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  win.document.body.innerHTML = '';
  win.location.hash = '';
});
afterAll(async () => {
  stopList();
  for (const [name, before] of saved) {
    if (before) Object.defineProperty(globalThis, name, before);
    else Reflect.deleteProperty(globalThis, name);
  }
  await win.happyDOM.close();
});

let nextId = 0;
/** Opens the app on a new conversation, and the server sends its first snapshot. */
async function openChat(
  state: Parameters<FakeServer['snapshot']>[1] = {},
  c = conversation(`c${++nextId}`),
) {
  win.location.hash = `#/c/${c.id}`;
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  await act(async () => {
    root = createRoot(container as unknown as HTMLElement);
    root.render(<Studio />);
  });
  await settle();
  await act(async () =>
    server.emitList({
      type: 'snapshot',
      protocolVersion: PROTOCOL_VERSION,
      conversations: [c],
      memory: { revision: 0, count: 0 },
    }),
  );
  await settle();
  await act(async () => server.snapshot(c, state));
  await settle();
  return c;
}

test('memory events wait for their tool anchors and leave conversation attention unchanged', async () => {
  const existing = 'This existing message stays visible.';
  const c = await openChat({ items: [message('assistant', existing)] });
  await act(async () => {
    server.emitList({ type: 'memory', revision: 1, count: 1 });
    server.emit(c.id, {
      type: 'memory.card',
      card: {
        id: 'card1',
        conversationId: c.id,
        toolCallId: 'call1',
        revision: 1,
        kind: 'single',
        webPage: false,
        sensitive: false,
        flaggedByAlex: false,
        status: 'open',
        items: [{ itemId: 'item1', kind: 'add', text: 'Memory card example' }],
      },
    });
    server.emit(c.id, {
      type: 'memory.line',
      line: {
        kind: 'auto',
        action: 'add',
        id: 'line1',
        toolCallId: 'call2',
        memoryId: 'memory1',
        state: 'saved',
        text: 'Memory line example',
      },
    });
  });
  await settle();
  expect(win.document.body.textContent).toContain(existing);
  expect(log()).not.toContain('Memory card example');
  expect(log()).not.toContain('Memory line example');
  expect(page()).not.toContain('Needs you');
});

test('a legacy list snapshot shows the reload prompt in the sidebar', async () => {
  const c = await openChat();
  expect(win.document.body.textContent).not.toContain('Annex was updated.');
  const source = FakeEventSource.open.find(({ url }) => url === '/api/events');
  if (!source) throw new Error('Expected a list stream');
  await act(async () => source.push({ type: 'snapshot', conversations: [c] }));
  expect(win.document.body.textContent).toContain('Annex was updated.');
  expect(button('Reload')).toBeDefined();
  await act(async () =>
    server.emitList({
      type: 'snapshot',
      protocolVersion: PROTOCOL_VERSION,
      conversations: [c],
      memory: { revision: 0, count: 0 },
    }),
  );
  expect(win.document.body.textContent).not.toContain('Annex was updated.');
});

test.each([
  { layout: 'a wide window with a collapsed sidebar', width: 1024, collapsed: true },
  { layout: 'a narrow window with a closed overlay', width: 480, collapsed: false },
])(
  'a legacy list snapshot shows the reload prompt in the main area on $layout',
  async ({ width, collapsed }) => {
    const preference = 'alexagent.studio.sidebar';
    const savedPreference = win.localStorage.getItem(preference);
    const savedWidth = win.innerWidth;
    win.happyDOM.setViewport({ width });
    win.localStorage.setItem(preference, JSON.stringify({ width: null, collapsed }));
    try {
      const c = await openChat();
      const emptyList = {
        type: 'snapshot',
        protocolVersion: PROTOCOL_VERSION,
        conversations: [],
        memory: { revision: 0, count: 0 },
      } satisfies ListEvent;
      await act(async () => server.emitList(emptyList));
      expect(button('Show conversations').getAttribute('aria-expanded')).toBe('false');
      expect(
        FakeEventSource.open.some(({ url }) => url === `/api/conversations/${c.id}/events`),
      ).toBe(false);
      expect(page()).not.toContain('Annex was updated.');
      const source = FakeEventSource.open.find(({ url }) => url === '/api/events');
      if (!source) throw new Error('Expected a list stream');
      await act(async () => source.push({ type: 'snapshot', conversations: [c] }));
      expect(page()).toContain('Annex was updated.');
      expect(button('Reload').closest('main')).not.toBeNull();
      await act(async () => server.emitList(emptyList));
      expect(page()).not.toContain('Annex was updated.');
    } finally {
      await act(async () => win.happyDOM.setViewport({ width: savedWidth }));
      if (savedPreference === null) win.localStorage.removeItem(preference);
      else win.localStorage.setItem(preference, savedPreference);
    }
  },
);

test('a v10 conversation snapshot without memory fields shows the reload prompt', async () => {
  const c = await openChat();
  const source = FakeEventSource.open.find(
    ({ url }) => url === `/api/conversations/${c.id}/events`,
  );
  if (!source) throw new Error('Expected a conversation stream');
  expect(win.document.body.textContent).not.toContain('Annex was updated.');
  await act(async () =>
    source.push({
      type: 'snapshot',
      protocolVersion: 10,
      conversation: c,
      items: [],
      hasEarlier: false,
      live: IDLE_LIVE,
      queued: [],
      pendingApprovals: [],
      sandbox: null,
    }),
  );
  expect(win.document.body.textContent).toContain('Annex was updated.');
  expect(button('Reload')).toBeDefined();
});

/** Lets the page's requests answer and React redraw. */
async function settle() {
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

async function wait(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

/** The server pushes an event to the open conversation. */
async function serverSays(c: ConversationSummary, event: Parameters<FakeServer['emit']>[1]) {
  await act(async () => server.emit(c.id, event));
  await settle();
}

// ---------- reading the page like a person ----------

const isShown = (el: Element) => !el.closest('[hidden]');
/** What a screen reader calls it: its label, or its text without the decorative (aria-hidden) parts. */
function nameOf(el: Element): string {
  const label = el.getAttribute('aria-label');
  if (label) return label;
  const copy = el.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
  return copy.textContent.replace(/\s+/g, ' ').trim();
}
const page = () => win.document.body.textContent;
/** The conversation itself (the live log), as text. */
const log = () => win.document.querySelector('[role="log"]')?.textContent ?? '';

function buttons(name: string | RegExp) {
  const all = [...win.document.querySelectorAll('button')] as unknown as HTMLButtonElement[];
  return all.filter((b) => {
    const n = nameOf(b);
    return isShown(b) && (typeof name === 'string' ? n === name : name.test(n));
  });
}

function button(name: string | RegExp): HTMLButtonElement {
  const found = buttons(name);
  if (found.length !== 1) throw new Error(`expected one button "${String(name)}", ${found.length}`);
  return found[0] as HTMLButtonElement;
}

/** The message box, found by its label. */
function box(): HTMLTextAreaElement {
  const found = win.document.querySelector('[aria-label="Message"]');
  if (!found) throw new Error('no message box');
  return found as unknown as HTMLTextAreaElement;
}

function byPlaceholder(text: string): HTMLInputElement {
  const found = [...win.document.querySelectorAll('input, textarea')].find(
    (el) => el.getAttribute('placeholder') === text,
  );
  if (!found) throw new Error(`no field "${text}"`);
  return found as unknown as HTMLInputElement;
}

/** The approval cards on the page. */
const approvalCards = () =>
  [...win.document.querySelectorAll('[role="group"]')].filter((el) =>
    /approval/i.test(el.getAttribute('aria-label') ?? ''),
  );

/** How often `text` appears on the page. */
const count = (text: string) => page().split(text).length - 1;

/** Each text appears in the conversation, in this order. */
function expectInOrder(...texts: string[]) {
  const all = log();
  const at = texts.map((t) => all.indexOf(t));
  expect(at.every((i) => i >= 0)).toBe(true);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
}

// ---------- doing things like a person ----------

async function type(field: HTMLTextAreaElement | HTMLInputElement, text: string) {
  const proto =
    field.tagName === 'TEXTAREA'
      ? win.HTMLTextAreaElement.prototype
      : win.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  await act(async () => {
    setter?.call(field, text);
    field.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
  });
}

/** One key press, as its own browser task (so React redraws between two quick presses). */
async function press(target: Element, key: string, options: { shiftKey?: boolean } = {}) {
  const event = new win.KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...options,
  });
  await act(async () => {
    target.dispatchEvent(event as unknown as Event);
  });
  await settle();
  return event;
}

// happy-dom dispatches key events without the browser's focus and activation defaults.
async function tabToNextControl() {
  const active = document.activeElement ?? document.body;
  if ((await press(active, 'Tab')).defaultPrevented) return;
  const controls = document.querySelectorAll<HTMLElement>(
    'button, input, textarea, a[href], [tabindex]',
  );
  const next = [...controls].find(
    (node) =>
      (active.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 &&
      node.tabIndex >= 0 &&
      !node.matches(':disabled') &&
      isShown(node),
  );
  await act(async () => next?.focus());
}

async function pressFocusedButton(key: 'Enter' | ' ') {
  const active = document.activeElement;
  if (!(active instanceof win.HTMLButtonElement)) throw new Error('Expected a focused button');
  const button = active as unknown as HTMLButtonElement;
  const down = await press(button, key);
  const up = new win.KeyboardEvent('keyup', { key, bubbles: true, cancelable: true });
  await act(async () => button.dispatchEvent(up as unknown as Event));
  if (!down.defaultPrevented && (key === 'Enter' || !up.defaultPrevented)) await click(button);
}

async function click(target: HTMLButtonElement) {
  await act(async () => {
    target.click();
  });
  await settle();
}

const sends = () =>
  server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/messages'));
const sendBody = (i: number) => sends()[i]?.body as SendMessageRequest;
const aborts = () =>
  server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/abort'));

function instructionBox(name: string) {
  const label = [...document.querySelectorAll('label')].find(
    (item) => item.firstChild?.textContent === name,
  );
  const textarea = label?.querySelector('textarea');
  const save = textarea?.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!textarea || !save) throw new Error(`Missing instruction box "${name}"`);
  return { textarea, save };
}

test('Studio Settings accepts the MEM-C1 settings response on protocol v11', async () => {
  const existing = server.settings;
  const legacy = {
    agentName: existing.agentName,
    yourName: existing.yourName,
    defaultModel: existing.defaultModel,
    models: existing.models,
    webSearch: existing.webSearch,
    webSearchReady: existing.webSearchReady,
    budget: existing.budget,
    setByEnvironment: existing.setByEnvironment,
    version: existing.version,
  };
  const fetch = server.fetch;
  const route = spyOn(server, 'fetch').mockImplementation((input, init) => {
    if (input === '/api/web-search')
      return Promise.resolve(
        Response.json({
          name: 'TinyFish',
          enabled: legacy.webSearch,
          ready: legacy.webSearchReady,
          key: { set: true, last4: 'FAKE', setByEnvironment: false, problem: null, testedAt: null },
        }),
      );
    if (input !== '/api/settings') return fetch(input, init);
    if (init?.method === 'PUT') {
      const body =
        typeof init.body === 'string' ? (JSON.parse(init.body) as { webSearch?: boolean }) : {};
      server.requests.push({ method: 'PUT', path: '/api/settings', body });
      if (body.webSearch === undefined)
        return Promise.resolve(
          Response.json(
            { error: { code: 'bad_request', message: 'Nothing to change' } },
            { status: 400 },
          ),
        );
      legacy.webSearch = body.webSearch;
      legacy.webSearchReady = body.webSearch;
    }
    return Promise.resolve(Response.json(legacy));
  });

  try {
    await openChat();
    await click(button('Settings'));
    const about = instructionBox('About you');
    const work = instructionBox('How Alex should work for you');
    for (const { textarea } of [about, work]) {
      expect(textarea.value).toBe('');
      expect(textarea.readOnly).toBe(false);
      const counter = document.getElementById(textarea.getAttribute('aria-describedby') ?? '');
      expect(counter?.textContent).toBe('0 of 1,500');
    }

    const webSearch = document.querySelector<HTMLInputElement>(
      '#settings-web input[type="checkbox"]',
    );
    if (!webSearch) throw new Error('Missing Web search switch');
    expect(webSearch.disabled).toBe(false);
    await act(async () => webSearch.click());
    await settle();
    expect(webSearch.checked).toBe(true);
    expect(server.sent('PUT', '/api/settings').at(-1)?.body).toEqual({ webSearch: true });

    const draft = 'I work in a library.';
    await type(about.textarea, draft);
    await click(about.save);
    expect(server.sent('PUT', '/api/settings').at(-1)?.body).toEqual({ aboutYou: draft });
    expect(about.textarea.value).toBe(draft);
    expect(about.save.disabled).toBe(false);
    expect(about.textarea.form?.querySelector('[role="alert"]')?.textContent).toContain(
      'Couldn’t save',
    );
    expect(webSearch.checked).toBe(true);
  } finally {
    route.mockRestore();
  }
});

test.each([200, 503])(
  'Studio keeps the confirmed instruction when the settings refresh returns %i',
  async (status) => {
    const previous = 'Use short paragraphs.';
    server.settings.howToWork = previous;
    let failNextRead = false;
    let failedReads = 0;
    const fetch = server.fetch;
    const route = spyOn(server, 'fetch').mockImplementation((input, init) => {
      if (input !== '/api/settings') return fetch(input, init);
      if (failNextRead && (init?.method ?? 'GET') === 'GET') {
        failNextRead = false;
        failedReads++;
        server.requests.push({ method: 'GET', path: '/api/settings', body: undefined });
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      if (init?.method !== 'PUT') return fetch(input, init);
      const body =
        typeof init.body === 'string' ? (JSON.parse(init.body) as { howToWork?: string }) : {};
      server.requests.push({ method: 'PUT', path: '/api/settings', body });
      server.settings.howToWork = body.howToWork ?? null;
      failNextRead = status === 503;
      return Promise.resolve(Response.json(server.settings));
    });
    try {
      await openChat();
      await click(button('Settings'));
      const { textarea, save } = instructionBox('How Alex should work for you');
      expect(textarea.value).toBe(previous);
      const text = 'Use headings for longer replies.';
      const before = server.sent('GET', '/api/settings').length;
      await type(textarea, text);
      await click(save);
      expect(server.sent('PUT', '/api/settings').map((request) => request.body)).toEqual([
        { howToWork: text },
      ]);
      expect(server.sent('GET', '/api/settings').length).toBeGreaterThan(before);
      expect(failedReads).toBe(status === 503 ? 1 : 0);
      expect(textarea.value).toBe(text);
      expect(save.disabled).toBe(true);
      expect(textarea.form?.querySelector('[role="alert"]')).toBeNull();
      await click(button('Done'));
      await click(button('Settings'));
      expect(instructionBox('How Alex should work for you').textarea.value).toBe(text);
    } finally {
      route.mockRestore();
    }
  },
);

test.each([200, 422])(
  'Studio queues the second save until the first PUT returns %i',
  async (status) => {
    server.settings.aboutYou = 'I work from home.';
    server.settings.howToWork = 'Use short paragraphs.';
    const about = 'I work in a library.';
    const work = 'Use headings for longer replies.';
    const firstReply = Promise.withResolvers<Response>();
    let firstPutReceived = false;
    let failedReads = 0;
    const fetch = server.fetch;
    const route = spyOn(server, 'fetch').mockImplementation((input, init) => {
      if (input !== '/api/settings') return fetch(input, init);
      if (init?.method === 'PUT') {
        const body =
          typeof init.body === 'string'
            ? (JSON.parse(init.body) as { aboutYou?: string; howToWork?: string })
            : {};
        server.requests.push({ method: 'PUT', path: '/api/settings', body });
        if (body.aboutYou !== undefined) {
          firstPutReceived = true;
          return firstReply.promise;
        }
        if (body.howToWork !== undefined) server.settings.howToWork = body.howToWork;
        return Promise.resolve(Response.json(server.settings));
      }
      if (firstPutReceived) {
        failedReads++;
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      return fetch(input, init);
    });

    try {
      await openChat();
      await click(button('Settings'));
      const aboutField = instructionBox('About you');
      const workField = instructionBox('How Alex should work for you');
      await type(aboutField.textarea, about);
      await click(aboutField.save);
      expect(firstPutReceived).toBe(true);
      expect(failedReads).toBe(0);

      await type(workField.textarea, work);
      await click(workField.save);
      expect(workField.save.disabled).toBe(true);
      expect(workField.textarea.readOnly).toBe(true);
      expect(server.sent('PUT', '/api/settings').map((request) => request.body)).toEqual([
        { aboutYou: about },
      ]);
      expect(server.settings.howToWork).toBe('Use short paragraphs.');

      if (status === 200) server.settings.aboutYou = about;
      const reply =
        status === 200
          ? Response.json(server.settings)
          : Response.json({ error: { code: 'refused', message: 'Test save refusal' } }, { status });
      await act(async () => firstReply.resolve(reply));
      await settle();
      expect(server.sent('PUT', '/api/settings').map((request) => request.body)).toEqual([
        { aboutYou: about },
        { howToWork: work },
      ]);
      expect(failedReads).toBe(status === 200 ? 2 : 1);
      expect(server.settings.aboutYou).toBe(status === 200 ? about : 'I work from home.');
      expect(server.settings.howToWork).toBe(work);
      expect(aboutField.textarea.value).toBe(about);
      expect(workField.textarea.value).toBe(work);
      expect(workField.save.disabled).toBe(true);
      expect(workField.textarea.form?.querySelector('[role="alert"]')).toBeNull();
      expect(aboutField.save.disabled).toBe(status === 200);
      expect(Boolean(aboutField.textarea.form?.querySelector('[role="alert"]'))).toBe(
        status !== 200,
      );
    } finally {
      firstReply.resolve(new Response(null, { status: 503 }));
      route.mockRestore();
    }
  },
);

test('Studio drops a stale GET that returns while a save is in flight', async () => {
  const previous = 'I work from home.';
  server.settings.aboutYou = previous;
  server.settings.howToWork = 'Use headings.';
  const saved = 'I work in a library.';
  const pending = Promise.withResolvers<Response>();
  let writing = false;
  let staleReads = 0;
  const fetch = server.fetch;
  const route = spyOn(server, 'fetch').mockImplementation((input, init) => {
    if (input !== '/api/settings') return fetch(input, init);
    if (init?.method === 'PUT') {
      writing = true;
      return pending.promise;
    }
    if (writing) {
      staleReads++;
      return Promise.resolve(
        Response.json({
          ...server.settings,
          aboutYou: previous,
          howToWork: 'This is an older setting.',
        }),
      );
    }
    return fetch(input, init);
  });

  try {
    const { settingsStore } = await import('../src/state/stores.ts');
    await openChat();
    await click(button('Settings'));
    const about = instructionBox('About you');
    const work = instructionBox('How Alex should work for you');
    await type(about.textarea, saved);
    await click(about.save);
    expect(writing).toBe(true);
    const before = settingsStore.get();
    await act(() => settingsStore.refresh());
    expect(staleReads).toBe(1);
    expect(settingsStore.get()).toBe(before);
    expect(work.textarea.value).toBe('Use headings.');

    writing = false;
    server.settings.aboutYou = saved;
    await act(async () => pending.resolve(Response.json(server.settings)));
    await settle();
    expect(about.textarea.value).toBe(saved);
    expect(about.save.disabled).toBe(true);
    expect(about.textarea.form?.querySelector('[role="alert"]')).toBeNull();
  } finally {
    pending.resolve(new Response(null, { status: 503 }));
    route.mockRestore();
  }
});

function memoryItem(id: number, text: string, topics = ['home']): MemoryItem {
  const createdAt = new Date(Date.UTC(2026, 10, id)).toISOString();
  return {
    id: 'memory-' + String(id),
    text,
    topics,
    createdAt,
    updatedAt: createdAt,
    version: 1,
    source: 'added by you',
  };
}

async function openMemory(items: MemoryItem[] = []) {
  server.memory.items = items;
  server.memory.topics = [
    { id: 'personal', name: 'Personal', sort: 1, sensitive: false, description: 'About you' },
    { id: 'home', name: 'Home', sort: 2, sensitive: false, description: 'Household' },
  ];
  await openChat();
  await click(button('Settings'));
  const link = win.document.querySelector('a[href="#settings-memory"]');
  if (!(link instanceof win.HTMLAnchorElement)) throw new Error('Missing Memory in Settings');
  await act(async () => link.click());
  await settle();
  expect(link.getAttribute('aria-current')).toBe('location');
}

const openMemoryDialog = () => {
  const dialog = win.document.querySelector('dialog[open]');
  if (!dialog) throw new Error('Expected a dialog');
  return dialog;
};

function memoryButton(name: string, parent = '#settings-memory') {
  const found = buttons(name).find((candidate) => candidate.closest(parent));
  if (!found) throw new Error('Missing memory button ' + name);
  return found;
}

async function memoryForm(text: string, topic?: string) {
  const dialog = openMemoryDialog();
  const input = dialog.querySelector('textarea');
  if (!input) throw new Error('Expected a memory text box');
  await type(input as unknown as HTMLTextAreaElement, text);
  if (topic) {
    const checkbox = [...dialog.querySelectorAll('label')]
      .find((label) => label.textContent.trim() === topic)
      ?.querySelector('input');
    if (!checkbox) throw new Error('Missing the ' + topic + ' topic');
    await act(async () => checkbox.click());
  }
  return dialog;
}

function memoryToggle(label: string) {
  const fieldLabel = [...win.document.querySelectorAll('#settings-memory label')].find(
    (element) => element.textContent.trim() === label,
  );
  const control = win.document.getElementById(fieldLabel?.getAttribute('for') ?? '');
  if (!(control instanceof win.HTMLInputElement)) throw new Error('Missing ' + label);
  expect(control.getAttribute('role')).toBe('switch');
  return control;
}

test('Memory Settings groups by topic, switches to newest first, and filters and searches', async () => {
  const receipts = memoryItem(2, 'Keeps the receipts in a blue folder.', ['personal', 'home']);
  const older = memoryItem(1, 'Lives near a long walking trail.', ['personal']);
  const others = Array.from({ length: 9 }, (_, i) =>
    memoryItem(i + 3, 'Routine number ' + String(i)),
  );
  await openMemory([receipts, ...others, older]);
  expect(count(receipts.text)).toBe(2);
  const personal = win.document.querySelector('#settings-memory section[aria-label="Personal"]');
  const rows = personal?.querySelectorAll('li > div > p');
  expect(Array.from(rows ?? []).map((entry) => entry.textContent)).toEqual([
    older.text,
    receipts.text,
  ]);
  await click(button('Newest first'));
  expect(count(receipts.text)).toBe(1);
  expect(page().indexOf(others[8]?.text ?? '')).toBeLessThan(page().indexOf(receipts.text));
  await click(button('Home'));
  expect(page()).not.toContain(older.text);
  await type(byPlaceholder('Search memories…'), 'RECEIPTS');
  expect(page()).toContain(receipts.text);
  expect(page()).not.toContain(others[0]?.text);
  await type(byPlaceholder('Search memories…'), 'unknown phrase');
  expect(page()).toContain('No matching memories.');
});

test('Memory Settings applies successful adds and versioned edits even when a refresh fails', async () => {
  await openMemory();
  const initial = memoryItem(1, 'Keeps a blue folder for receipts.');
  const edited = {
    ...initial,
    text: 'Keeps a green folder for receipts.',
    version: 2,
    topics: ['home', 'personal'],
  };
  server.memoryWrite = ({ method }) => {
    const item = method === 'POST' ? initial : edited;
    server.memory.items = [item];
    server.memoryRead = () => ({ status: 503 });
    return { status: method === 'POST' ? 201 : 200, body: { ok: true, item } };
  };
  await click(button('Add a memory…'));
  expect(memoryButton('Save', 'dialog[open]').disabled).toBe(true);
  await memoryForm(initial.text, 'Home');
  await click(memoryButton('Save', 'dialog[open]'));
  expect(server.sent('POST', '/api/memory').map(({ body }) => body)).toEqual([
    { text: initial.text, topics: ['home'] },
  ]);
  expect(page()).toContain(initial.text);
  expect(page()).toContain('Couldn’t refresh memory.');

  await click(button('Edit'));
  expect(openMemoryDialog().querySelector('textarea')?.value).toBe(initial.text);
  await memoryForm(edited.text, 'Personal');
  await click(memoryButton('Save', 'dialog[open]'));
  expect(server.sent('PATCH', '/api/memory/' + initial.id).map(({ body }) => body)).toEqual([
    { text: edited.text, topics: edited.topics, expectedVersion: 1 },
  ]);
  expect(page()).toContain(edited.text);
  expect(page()).not.toContain(initial.text);
});

test.each([
  { opener: 'Delete', confirm: 'Delete memory' },
  { opener: 'Forget everything…', confirm: 'Forget everything' },
])(
  '$opener removes erased text even when the next Memory GET fails',
  async ({ opener, confirm }) => {
    const erased = memoryItem(1, 'Keeps the old records.');
    const other = memoryItem(2, 'Keeps passports in the dresser.');
    await openMemory([erased, other]);
    server.memoryWrite = ({ method }) => {
      server.memory.items = method === 'DELETE' ? [other] : [];
      server.memoryRead = () => ({ status: 503 });
      return method === 'DELETE' ? { status: 200, body: { ok: true } } : { status: 204 };
    };
    await click(memoryButton(opener));
    await click(memoryButton(confirm, 'dialog[open]'));
    expect(page()).toContain('Couldn’t refresh memory.');
    expect(page()).not.toContain(erased.text);
    if (opener === 'Delete') expect(page()).toContain(other.text);
    else {
      expect(page()).not.toContain(other.text);
      expect(page()).toContain('No memories yet.');
    }
  },
);

test('Memory Settings confirms delete and Forget everything before writing', async () => {
  const item = memoryItem(1, 'Knows where the old receipts are.');
  const other = memoryItem(2, 'Keeps passports in a different box.');
  await openMemory([item, other]);
  server.memoryWrite = ({ method }) => {
    server.memory.items = method === 'DELETE' ? [other] : [];
    return method === 'DELETE' ? { status: 200, body: { ok: true } } : { status: 204 };
  };
  const path = '/api/memory/' + item.id + '?expectedVersion=1';
  await click(memoryButton('Delete'));
  expect(openMemoryDialog().textContent).toContain(item.text);
  expect(openMemoryDialog().textContent).toContain(
    'Conversations already open are told when you next write there.',
  );
  await click(button('Cancel'));
  expect(server.sent('DELETE', path)).toHaveLength(0);
  await click(memoryButton('Delete'));
  await click(button('Delete memory'));
  expect(server.sent('DELETE', path)).toHaveLength(1);
  expect(page()).not.toContain(item.text);
  expect(page()).toContain(other.text);

  await click(button('Forget everything…'));
  expect(openMemoryDialog().textContent).toContain('This can’t be undone.');
  await click(button('Cancel'));
  expect(server.sent('POST', '/api/memory/forget-all')).toHaveLength(0);
  await click(button('Forget everything…'));
  await click(button('Forget everything'));
  expect(server.sent('POST', '/api/memory/forget-all').map(({ body }) => body)).toEqual([
    { confirm: 'forget' },
  ]);
  expect(page()).toContain('No memories yet.');
});

test('Memory Settings uses model capacity, marks environment limits read-only, and keeps a refused draft', async () => {
  server.memory.used = { tokens: 1140, limitTokens: 1600 };
  server.memory.limits.itemMaxChars = 120;
  server.settings.memoryLimitsSetByEnvironment = ['itemMaxChars', 'contextPercent'];
  await openMemory([memoryItem(1, 'Keeps a blue folder for receipts.')]);
  const meter = win.document.querySelector('meter[aria-label="Memory use"]');
  expect(meter?.getAttribute('max')).toBe('1600');
  expect(meter?.getAttribute('value')).toBe('1140');
  expect(page()).toContain('1,140 of 1,600 tokens (about 2 of 3 pages)');
  server.memory.used.limitTokens = 5000;
  server.memory.revision++;
  await act(async () =>
    server.emitList({ type: 'memory', revision: server.memory.revision, count: 1 }),
  );
  await settle();
  expect(page()).toContain('1,140 of 5,000 tokens (about 2 of 8 pages)');
  const label = [...win.document.querySelectorAll('#settings-memory dt')].find(
    ({ textContent }) => textContent === 'Longest memory (characters)',
  );
  expect(label?.nextElementSibling.textContent).toBe('120');
  expect(label?.nextElementSibling.querySelector('input')).toBeNull();
  expect(page()).toContain('Set when Annex was started · read-only');

  server.memoryWrite = () => ({ status: 422, body: { refused: 'memory_full' } });
  const draft = 'Prefers to keep the paper receipts.';
  await click(button('Add a memory…'));
  const dialog = await memoryForm(draft, 'Home');
  await click(memoryButton('Save', 'dialog[open]'));
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
    'Memory is full. Delete or shorten a memory first.',
  );
  expect(dialog.querySelector('textarea')?.value).toBe(draft);
});

test('Memory Settings writes both switches and refetches after a list-stream revision', async () => {
  const kept = memoryItem(1, 'Keeps the old records.');
  await openMemory([kept]);
  server.memoryWrite = ({ body }) => {
    const settings = body as { memory: Partial<AppSettings['memory']> };
    server.settings.memory = { ...server.settings.memory, ...settings.memory };
    server.memory = { ...server.memory, ...settings.memory };
    return { status: 200, body: server.settings };
  };
  for (const label of ['Use memory', 'Ask before saving']) {
    expect(memoryToggle(label).checked).toBe(true);
    await act(async () => memoryToggle(label).click());
    await settle();
    expect(memoryToggle(label).checked).toBe(false);
    expect(page()).toContain(kept.text);
  }
  expect(server.sent('PUT', '/api/settings').map(({ body }) => body)).toEqual([
    { memory: { enabled: false } },
    { memory: { askFirst: false } },
  ]);

  server.memory.items = [];
  server.memory.revision++;
  await act(async () =>
    server.emitList({ type: 'memory', revision: server.memory.revision, count: 0 }),
  );
  await settle();
  expect(page()).not.toContain(kept.text);
});

test.each([
  { label: 'Ask before saving', field: 'askFirst' },
  { label: 'Use memory', field: 'enabled' },
] as const)(
  '$label shows the confirmed setting when the Memory GET fails',
  async ({ label, field }) => {
    const kept = memoryItem(1, 'Keeps the old records.');
    await openMemory([kept]);
    server.memoryWrite = ({ body }) => {
      const change = body as { memory: Partial<AppSettings['memory']> };
      server.settings.memory = { ...server.settings.memory, ...change.memory };
      server.memoryRead = () => ({ status: 503 });
      return { status: 200, body: server.settings };
    };
    expect(memoryToggle(label).checked).toBe(true);
    await act(async () => memoryToggle(label).click());
    await settle();
    expect(server.sent('PUT', '/api/settings').map(({ body }) => body)).toEqual([
      { memory: { [field]: false } },
    ]);
    expect(page()).toContain('Couldn’t refresh memory.');
    expect(memoryToggle(label).checked).toBe(false);
    expect(server.memory[field]).toBe(true); // The last Memory response had the old value.
    expect(page()).toContain(kept.text);
  },
);

test.each([
  { label: 'Ask before saving', field: 'askFirst' },
  { label: 'Use memory', field: 'enabled' },
] as const)(
  '$label reflects a newer value from another tab after a Memory GET',
  async ({ label, field }) => {
    await openMemory();
    expect(memoryToggle(label).checked).toBe(true);
    const added = memoryItem(1, 'Keeps the travel documents in the dresser.');
    server.memory.items = [added];
    server.memory[field] = false;
    server.memory.revision++;
    await act(async () =>
      server.emitList({ type: 'memory', revision: server.memory.revision, count: 1 }),
    );
    await settle();
    expect(page()).toContain(added.text);
    expect(memoryToggle(label).checked).toBe(false);
    expect(server.sent('PUT', '/api/settings')).toHaveLength(0);
  },
);

test('a second-tab forget closes an untouched editor while the read is pending and after it fails', async () => {
  const saved = memoryItem(1, 'Keeps the old records.');
  await openMemory([saved]);
  await click(memoryButton('Edit'));
  expect(openMemoryDialog().querySelector('textarea')?.value).toBe(saved.text);

  const read = Promise.withResolvers<Reply>();
  server.memoryRead = () => read.promise;
  server.memory.items = [];
  server.memory.revision++;
  await act(async () =>
    server.emitList({ type: 'memory', revision: server.memory.revision, count: 0 }),
  );
  await settle();
  expect(win.document.querySelector('dialog')).toBeNull();
  expect(page()).not.toContain(saved.text);

  await act(async () => read.resolve({ status: 503 }));
  await settle();
  expect(page()).toContain('Couldn’t load your memories.');
  expect(page()).not.toContain(saved.text);
  expect(win.document.querySelector('dialog')).toBeNull();
});

test('a failed refresh after a second-tab forget hides the old rows and preserves the draft', async () => {
  const first = memoryItem(1, 'Keeps the old records.');
  const forgotten = memoryItem(2, 'Keeps passports in the dresser.');
  await openMemory([first, forgotten]);
  await click(memoryButton('Edit'));
  const draft = 'Keeps the records in a blue folder.';
  const dialog = await memoryForm(draft, 'Personal');
  server.memory.items = [first];
  server.memory.revision++;
  server.memoryRead = () => ({ status: 503 });
  await act(async () =>
    server.emitList({ type: 'memory', revision: server.memory.revision, count: 1 }),
  );
  await settle();
  expect(openMemoryDialog()).toBe(dialog);
  expect(dialog.querySelector('textarea')?.value).toBe(draft);
  expect(dialog.textContent).toContain('Couldn’t load your memories.');
  expect(dialog.textContent).toContain('This memory changed or was forgotten in another tab.');
  expect(page()).not.toContain(first.text);
  expect(page()).not.toContain(forgotten.text);

  server.memoryRead = () => ({ status: 200, body: server.memory });
  await click(memoryButton('Try again', 'dialog[open]'));
  expect(openMemoryDialog()).toBe(dialog);
  expect(dialog.querySelector('textarea')?.value).toBe(draft);
  expect(dialog.querySelectorAll('input:checked')).toHaveLength(2);
  expect(dialog.textContent).not.toContain('Couldn’t load your memories.');
  expect(dialog.textContent).not.toContain('This memory changed or was forgotten in another tab.');
  expect(page()).toContain(first.text);
  expect(page()).not.toContain(forgotten.text);
});

test.each([
  { status: 404, body: { error: { code: 'not_found', message: 'Memory not found.' } } },
  { status: 409, body: { conflict: true } },
] as const)(
  'a missing edit target ($status) offers to save the draft as a new memory',
  async (missing) => {
    const erased = memoryItem(1, 'Keeps the old records.');
    const draft = 'Keeps the new records in a blue folder.';
    const replacement = memoryItem(2, draft, ['home', 'personal']);
    await openMemory([erased]);
    await click(memoryButton('Edit'));
    const dialog = await memoryForm(draft, 'Personal');
    server.memory.items = [];
    server.memoryWrite = ({ method }) => {
      if (method === 'PATCH') return missing;
      server.memory.items = [replacement];
      return { status: 201, body: { ok: true, item: replacement } };
    };
    await click(memoryButton('Save', 'dialog[open]'));
    expect(openMemoryDialog()).toBe(dialog);
    expect(dialog.textContent).toContain('This memory changed or was forgotten in another tab.');
    expect(dialog.querySelector('textarea')?.value).toBe(draft);
    expect(page()).not.toContain(erased.text);
    expect(server.sent('POST', '/api/memory')).toHaveLength(0);
    await click(memoryButton('Save as new', 'dialog[open]'));
    expect(server.sent('POST', '/api/memory').map(({ body }) => body)).toEqual([
      { text: draft, topics: ['home', 'personal'] },
    ]);
    expect(page()).toContain(draft);
    expect(win.document.querySelector('dialog')).toBeNull();
  },
);

test.each(['before the list event', 'after the list event'] as const)(
  'Forget everything rechecks the count when another tab adds a memory %s',
  async (timing) => {
    const first = memoryItem(1, 'Keeps the old records.');
    const addedElsewhere = memoryItem(2, 'Keeps passports in the dresser.');
    await openMemory([first]);
    await click(memoryButton('Forget everything…'));
    expect(openMemoryDialog().textContent).toContain('the one saved memory');

    server.memory.items = [first, addedElsewhere];
    server.memory.revision = 1;
    server.memoryWrite = ({ memoryRevision }) => {
      if (memoryRevision !== String(server.memory.revision))
        return { status: 409, body: { conflict: true, count: server.memory.items.length } };
      server.memory.items = [];
      server.memory.revision++;
      return { status: 204 };
    };
    const confirm = () => memoryButton('Forget everything', 'dialog[open]');
    if (timing === 'after the list event') {
      await act(async () => server.emitList({ type: 'memory', revision: 1, count: 2 }));
      await settle();
    } else {
      await click(confirm());
      expect(openMemoryDialog().textContent).toContain(
        'Review the updated count before confirming.',
      );
      expect(server.memory.items).toEqual([first, addedElsewhere]);
    }
    expect(openMemoryDialog().textContent).toContain('all 2 memories');
    await click(confirm());
    expect(
      server.sent('POST', '/api/memory/forget-all').map(({ memoryRevision }) => memoryRevision),
    ).toEqual(timing === 'after the list event' ? ['1'] : ['0', '1']);
    expect(page()).toContain('No memories yet.');
  },
);

test('Memory Settings preserves a draft on a version conflict and requires a fresh edit', async () => {
  const first = memoryItem(1, 'Keeps the old records.');
  const elsewhere = { ...first, version: 2, text: 'Keeps the updated records.' };
  await openMemory([first]);
  server.memoryWrite = () => {
    server.memory.items = [elsewhere];
    return { status: 409, body: { conflict: true, current: elsewhere } };
  };
  await click(button('Edit'));
  const draft = 'Keeps the records in a blue folder.';
  const dialog = await memoryForm(draft);
  await click(memoryButton('Save', 'dialog[open]'));
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
    'This memory changed elsewhere.',
  );
  expect(dialog.querySelector('textarea')?.value).toBe(draft);
  expect(memoryButton('Save', 'dialog[open]').disabled).toBe(true);
  await click(button('Cancel'));
  await click(button('Edit'));
  expect(openMemoryDialog().querySelector('textarea')?.value).toBe(elsewhere.text);
});

test('the model picker warns only for models with too little room for memory', async () => {
  const model = { label: 'Small window', description: '', provider: 'scripted', tested: true };
  server.models = [
    { ...model, id: SCRIPTED_MODEL, contextWindow: 64_000 },
    { ...model, id: SCRIPTED_SLOW_MODEL, label: 'Unknown window' },
  ];
  server.settings.models = [SCRIPTED_MODEL, SCRIPTED_SLOW_MODEL];
  server.settings.defaultModel = SCRIPTED_MODEL;
  server.memory.used = { tokens: 4000, limitTokens: 5000 };
  await openChat({}, conversation('memory-model', { model: SCRIPTED_SLOW_MODEL }));
  await click(button('Model: Unknown window'));
  const options = [...openMemoryDialog().querySelectorAll('label')];
  const warning = 'Your memories don’t all fit this model. Alex will see about 80% of them.';
  expect(
    options.find((label) => label.textContent.includes('Small window'))?.textContent,
  ).toContain(warning);
  expect(
    options.find((label) => label.textContent.includes('Unknown window'))?.textContent,
  ).not.toContain(warning);
  expect(server.requests.some(({ method }) => method === 'PATCH')).toBe(false);
  await click(button('More models…'));
  expect(win.document.querySelector('#settings-ai')?.textContent).toContain(warning);
});

test('a Memory changed line waits for its message and is restored above an approval on reload', async () => {
  const text = 'Where do I put receipts?';
  const user = message('user', text, { requestId: 'person-request' });
  const approvalText = 'Approved 7eb9517f-b882-4c27-915d-ad1f7defd364';
  const followUp = message('user', approvalText, { requestId: 'approval-request' });
  const changed = {
    kind: 'changed',
    id: 'change-1',
    requestId: 'person-request',
    added: 1,
    changed: 0,
    forgotten: 2,
  } as const;
  const approvalChange = {
    ...changed,
    id: 'change-2',
    requestId: 'approval-request',
    added: 0,
    forgotten: 0,
    changed: 1,
  };
  const zeroCounts = { ...changed, id: 'change-3', added: 0, forgotten: 0 };
  const c = await openChat();
  await serverSays(c, { type: 'memory.line', line: changed });
  expect(log()).not.toContain('Memory changed');
  await serverSays(c, { type: 'item', item: user });
  const title = 'Memory changed since you last wrote here';
  expectInOrder(title + ': 1 new, 2 forgotten', text);
  expect(log()).not.toContain('0 changed');
  await act(async () => root?.unmount());
  await openChat(
    { items: [user, followUp], memoryLines: [changed, approvalChange, zeroCounts] },
    c,
  );
  expectInOrder(
    title + ': 1 new, 2 forgotten',
    text,
    title + ': 1 changed',
    'You approved this step once',
  );
  expect(log().split(title)).toHaveLength(3);
  expect(log()).not.toContain(approvalText);
});

test('a Memory changed line appears once directly above its message when older history loads', async () => {
  const older = message('user', 'Where are the stored receipts?', { requestId: 'older-request' });
  const later = message('assistant', 'Here is where to find them.');
  const change = {
    kind: 'changed',
    id: 'older-change',
    requestId: 'older-request',
    added: 1,
    changed: 0,
    forgotten: 0,
  } as const;
  const c = await openChat({ items: [later], hasEarlier: true, memoryLines: [change] });
  const label = 'Memory changed since you last wrote here: 1 new';
  expect(log()).not.toContain(label);
  expect(log()).not.toContain(older.text);

  const expanded = { items: [older, later], memoryLines: [change] };
  await act(async () => server.snapshot(c, expanded));
  await settle();
  expectInOrder(label, older.text, later.text);
  const line = [...win.document.querySelectorAll('[role="log"] p, [role="log"] div')].find(
    (element) => element.textContent.trim() === label,
  );
  expect(line?.nextElementSibling.textContent).toContain(older.text);
  expect(log().split(label)).toHaveLength(2);
  await act(async () => server.snapshot(c, expanded));
  expect(log().split(label)).toHaveLength(2);
});

// ---------- the Share window ----------

const shareLabel = 'Share a folder or file';
const openShareDialog = () => click(button(shareLabel));
const shareDialog = () => win.document.querySelector('dialog[open]');
const shareSearch = () => byPlaceholder('Search, or paste a path…');
const fixtureHome = '/tmp/annex-shares-fixture';

function macEntry(
  name: string,
  display: string,
  kind: MacEntry['kind'] = 'folder',
  patch: Partial<MacEntry> = {},
): MacEntry {
  return {
    path: `${fixtureHome}${display.slice(1)}`,
    display,
    name,
    kind,
    canBrowse: kind === 'folder',
    canShare: true,
    ...patch,
  };
}

const home = macEntry('Home', '~', 'folder', {
  canShare: false,
  refused: 'your whole home folder',
});
const documents = macEntry('Documents', '~/Documents', 'folder', { privacy: 'Documents' });
const desktop = macEntry('Desktop', '~/Desktop', 'folder', { privacy: 'Desktop' });
const downloads = macEntry('Downloads', '~/Downloads', 'folder', { privacy: 'Downloads' });
const library = macEntry('Library', '~/Library', 'folder', {
  canBrowse: false,
  canShare: false,
  refused: 'your Mac’s private settings',
});
const receipts = macEntry('Receipts', '~/Documents/Receipts', 'folder', {
  sharedAt: '2026-11-26T10:00:00.000Z',
});
const taxes = macEntry('Taxes', '~/Documents/Taxes');
const taxLetter = macEntry('tax-letter.pdf', '~/Documents/tax-letter.pdf', 'file', {
  size: 240000,
});

const ok = (body: unknown): Reply => ({ status: 200, body });
function searchResults(entries: MacEntry[], patch: Partial<MacSearch> = {}): Reply {
  return ok({ entries, partial: false, denied: [], ...patch } satisfies MacSearch);
}
function listing(place: MacEntry | null, parent: string | null, entries: MacEntry[]): Reply {
  return ok({
    path: place?.path ?? null,
    display: place?.display ?? 'On your Mac',
    parent,
    entries,
  } satisfies MacListing);
}

function fakeMacFiles(url: URL): Reply {
  if (url.pathname.endsWith('/recent')) return ok({ entries: [receipts] });
  if (url.pathname.endsWith('/search')) {
    const query = url.searchParams.get('q');
    if (query === taxes.display) return searchResults([taxes]);
    if (query === taxLetter.path) return searchResults([taxLetter]);
    if (query === 'tax') return searchResults([taxes, taxLetter]);
    return searchResults([]);
  }
  const path = url.searchParams.get('path');
  if (path === home.path || path === '~') return listing(home, null, [desktop, documents, library]);
  if (path === documents.path || path === documents.display)
    return listing(documents, home.path, [receipts, taxes, taxLetter]);
  if (path === taxes.path) return listing(taxes, documents.path, []);
  return listing(null, null, [home, documents, desktop, downloads]);
}

describe('drafting shares in Studio', () => {
  beforeEach(() => {
    server.files = fakeMacFiles;
  });

  test('opens a folder with ›, selects a file, removes it, and sends the text by itself', async () => {
    await openChat();
    await type(box(), 'Summarize this');
    const sendButton = button('Send');
    expect(sendButton.previousElementSibling?.getAttribute('aria-label')).toBe(shareLabel);
    await openShareDialog();
    const start = shareDialog()?.textContent ?? '';
    expect(start.indexOf('Shared before')).toBeLessThan(start.indexOf('On your Mac'));
    expect(start).toContain('Downloads');
    expect(button('Share folder').disabled).toBe(true);

    await click(button('Open Documents'));
    expect(button('Home')).toBeDefined();
    expect(shareDialog()?.querySelector('[aria-current="location"]')?.textContent).toBe(
      'Documents',
    );
    const contents = shareDialog()?.textContent ?? '';
    expect(contents.indexOf('Taxes')).toBeLessThan(contents.indexOf('tax-letter.pdf'));
    const row = button(/tax-letter.pdf/);
    expect(row.textContent).toContain('240 KB');
    await click(row);
    expect(row.getAttribute('aria-pressed')).toBe('true');
    await click(button('Share file'));
    expect(shareDialog()).toBeNull();
    expect(box().value).toBe('Summarize this');
    expect(win.document.querySelector('[aria-label="Draft shares"]')?.textContent).toContain(
      'tax-letter.pdf',
    );
    expect(button('Send').disabled).toBe(false);
    for (const idea of STARTER_IDEAS) expect(button(idea).disabled).toBe(true);
    expect(sends()).toHaveLength(0);
    expect(box().value).toBe('Summarize this');

    await click(button('Remove tax-letter.pdf'));
    expect(win.document.querySelector('[aria-label="Draft shares"]')).toBeNull();
    expect(button('Send').disabled).toBe(false);
    await click(button('Send'));
    expect(sends()).toHaveLength(1);
    const { requestId, ...body } = sendBody(0);
    expect(typeof requestId).toBe('string');
    expect(body).toEqual({ content: 'Summarize this' });
  });

  test('browses Home without sharing it and gives the reason for a private entry', async () => {
    await openChat();
    await openShareDialog();
    expect(button(/^Home/).disabled).toBe(true);
    await click(button('Open Home'));
    expect(shareDialog()?.textContent).toContain('Your whole home folder can’t be shared');
    expect(button(/^Library/).disabled).toBe(true);
    expect(button(/^Library/).textContent).toContain('your Mac’s private settings');
    expect(buttons('Open Library')).toHaveLength(0);
    expect(button('Share folder').disabled).toBe(true);
    await click(button('Back'));
    expect(shareDialog()?.textContent).toContain('Shared before');
    await click(button(/^Receipts/));
    await click(button('Share folder'));
    const chips = win.document.querySelector('[aria-label="Draft shares"]');
    expect(chips?.textContent).toContain('Receipts');
    expect(chips?.querySelector('small')?.textContent).toBe('folder');
  });

  test('searches by name or pasted path, and lets Enter and Escape stay in the dialog', async () => {
    await openChat({ live: running() });
    await type(box(), 'Keep this draft');
    await openShareDialog();
    const search = shareSearch();
    expect(win.document.activeElement.getAttribute('placeholder')).toBe(search.placeholder);
    await type(search, 'tax');
    const enter = await press(search, 'Enter');
    expect(enter.defaultPrevented).toBe(true);
    await wait(200);
    expect(button(/^tax-letter.pdf/).textContent).toContain('~/Documents/tax-letter.pdf');
    expect(button('Share folder').disabled).toBe(true);

    await type(search, taxes.display);
    await settle();
    expect(button(/^Go to Taxes/).getAttribute('aria-pressed')).toBe('true');
    expect(button('Share folder').disabled).toBe(false);
    await click(button('Open Taxes'));
    expect(shareDialog()?.querySelector('[aria-current="location"]')?.textContent).toBe('Taxes');
    await type(shareSearch(), taxLetter.path);
    await settle();
    expect(button('Share file').disabled).toBe(false);

    await press(shareSearch(), 'Escape');
    expect(shareDialog()).toBeNull();
    expect(win.document.activeElement.getAttribute('aria-label')).toBe(shareLabel);
    expect(box().value).toBe('Keep this draft');
    expect(sends()).toHaveLength(0);
    expect(aborts()).toHaveLength(0);
  });

  test('explains a possible privacy prompt when the start list takes at least one second', async () => {
    let finishListing: ((reply: Reply) => void) | undefined;
    const pending = new Promise<Reply>((resolve) => {
      finishListing = resolve;
    });
    server.files = (url) =>
      url.pathname === '/api/files/list' && !url.searchParams.has('path')
        ? pending
        : fakeMacFiles(url);
    await openChat();
    await openShareDialog();
    const status = () => shareDialog()?.querySelector('[role="status"]')?.textContent;
    expect(status()).toBe('Looking on your Mac…');
    await wait(1000);
    expect(status()).toContain('Waiting for your Mac…');
    expect(status()).toContain('Your Mac may be asking whether Annex can see your files.');
    expect(status()).toContain('click Allow.');
    expect(button('Cancel').disabled).toBe(false);
    expect(button('Share folder').disabled).toBe(true);
    await act(async () => finishListing?.(listing(null, null, [home, documents, desktop])));
    await settle();
    expect(status()).toBeUndefined();
    expect(button('Open Documents')).toBeDefined();
  });

  test('shows a wait only after one second, explains Mac privacy denial, and retries the folder', async () => {
    let finishListing: ((reply: Reply) => void) | undefined;
    const pending = new Promise<Reply>((resolve) => {
      finishListing = resolve;
    });
    let attempts = 0;
    server.files = (url) => {
      if (url.searchParams.get('path') === documents.path && ++attempts === 1) return pending;
      return fakeMacFiles(url);
    };
    await openChat();
    await openShareDialog();
    await click(button('Open Documents'));
    expect(shareDialog()?.textContent).not.toContain('Waiting for your Mac');
    expect(button('Share folder').disabled).toBe(true);
    await wait(1000);
    expect(shareDialog()?.textContent).toContain('Waiting for your Mac…');
    expect(shareDialog()?.textContent).toContain('whether Annex may see your Documents folder');
    await act(async () =>
      finishListing?.({
        status: 403,
        body: {
          error: {
            code: 'mac_access_denied',
            message: 'Your Mac didn’t let Annex see Documents.',
            macAccess: { path: documents.path, folder: 'Documents', privacy: 'Documents' },
          },
        },
      }),
    );
    await settle();
    expect(shareDialog()?.textContent).not.toContain('Waiting for your Mac');
    expect(shareDialog()?.textContent).toContain('Your Mac didn’t let Annex see Documents.');
    expect(shareDialog()?.textContent).toContain(
      'System Settings → Privacy & Security → Files & Folders',
    );
    expect(shareDialog()?.textContent).toContain('Documents Folder');
    await click(button('Try again'));
    expect(attempts).toBe(2);
    expect(button(/^tax-letter.pdf/)).toBeDefined();
    await click(button('Cancel'));
    expect(shareDialog()).toBeNull();
    expect(sends()).toHaveLength(0);
  });

  test('aborts superseded searches and keeps available results alongside privacy denials', async () => {
    let oldSignal: AbortSignal | null | undefined;
    let lateReply: ((reply: Reply) => void) | undefined;
    const oldSearch = new Promise<Reply>((resolve) => {
      lateReply = resolve;
    });
    server.files = (url, signal) => {
      if (url.searchParams.get('q') === 'old') {
        oldSignal = signal;
        return oldSearch;
      }
      if (url.searchParams.get('q') === 'new')
        return searchResults([taxLetter], {
          partial: true,
          denied: [{ path: desktop.path, folder: 'Desktop', privacy: 'Desktop' }],
        });
      return fakeMacFiles(url);
    };
    await openChat();
    await openShareDialog();
    await type(shareSearch(), 'old');
    await wait(200);
    expect(oldSignal?.aborted).toBe(false);
    await type(shareSearch(), 'new');
    expect(oldSignal?.aborted).toBe(true);
    await wait(200);
    await act(async () => lateReply?.(searchResults([receipts])));
    await settle();
    expect(shareDialog()?.textContent).toContain('Your Mac didn’t let Annex see Desktop.');
    expect(shareDialog()?.textContent).toContain('Showing the matches found so far.');
    expect(shareDialog()?.textContent).not.toContain('Receipts');
    await click(button(/^tax-letter.pdf/));
    expect(button('Share file').disabled).toBe(false);
  });

  test('caps draft shares at ten and re-enables the folder button when one is removed', async () => {
    await openChat();
    for (let i = 0; i < 10; i++) {
      await openShareDialog();
      await click(button(/^Receipts/));
      await click(button('Share folder'));
    }
    const chips = buttons('Remove Receipts');
    expect(chips).toHaveLength(10);
    expect(button(shareLabel).disabled).toBe(true);
    const [first] = chips;
    if (!first) throw new Error('No draft share to remove');
    await click(first);
    expect(buttons('Remove Receipts')).toHaveLength(9);
    expect(button(shareLabel).disabled).toBe(false);
  });
});

// ---------- the message box ----------

describe('sending shares', () => {
  beforeEach(() => {
    server.files = fakeMacFiles;
  });

  async function attachReceiptFolder() {
    await openShareDialog();
    await click(button(/^Receipts/));
    await click(button('Share folder'));
  }

  const draftShares = () => win.document.querySelector('[aria-label="Draft shares"]');
  const sentShares = () => win.document.querySelector('[role="log"] [aria-label="Shared items"]');

  test('sends a folder without text and renders the server’s chip again after a reload', async () => {
    const c = await openChat();
    await attachReceiptFolder();
    expect(button('Send').disabled).toBe(false);
    await click(button('Send'));
    expect(sends()).toHaveLength(1);
    expect(sendBody(0)).toMatchObject({ content: '', shares: [{ path: receipts.path }] });
    expect(draftShares()).toBeNull();
    expect(sentShares()).toBeNull();
    expect(win.sessionStorage.getItem(`alexagent.pending.${c.id}`)).not.toContain(receipts.path);

    const item = message('user', '', {
      requestId: sendBody(0).requestId,
      shares: [{ name: 'Receipts 2', kind: 'folder' }],
    });
    await serverSays(c, { type: 'item', item });
    expect(sentShares()?.textContent).toContain('Receipts 2');
    expect(sentShares()?.querySelector('small')?.textContent).toBe('folder');
    expect(sentShares()?.querySelector('button')).toBeNull();
    await act(async () => root?.unmount());
    win.document.body.innerHTML = '';
    await openChat({ items: [item] }, c);
    expect(sentShares()?.textContent).toContain('Receipts 2');
    expect(draftShares()).toBeNull();
    expect(sends()).toHaveLength(1);
  });

  test('queues shares with text by Enter during an answer and shows the server’s queued chip', async () => {
    const c = await openChat({ live: running() });
    await attachReceiptFolder();
    await type(box(), 'Summarize the receipts');
    await press(box(), 'Enter');
    const { requestId, ...body } = sendBody(0);
    expect(body).toEqual({ content: 'Summarize the receipts', shares: [{ path: receipts.path }] });
    await serverSays(c, {
      type: 'live',
      live: running(),
      queued: [
        {
          id: 'q1',
          text: body.content,
          requestId,
          shares: [{ name: 'Receipts 2', kind: 'folder' }],
        },
      ],
    });
    expect(sentShares()?.textContent).toContain('Receipts 2');
    expectInOrder('Receipts 2', 'Summarize the receipts', 'Waiting for the current answer');
  });

  test('waits for a slow share and returns both text and chips when the server refuses it', async () => {
    const reply = Promise.withResolvers<Reply>();
    server.sendReplies.push(reply.promise);
    await openChat({ sandbox: { state: 'paused', pendingRestart: false } });
    await attachReceiptFolder();
    await type(box(), 'Summarize these');
    await press(box(), 'Enter');
    await press(box(), 'Enter');
    expect(sends()).toHaveLength(1);
    expect(button('Send').disabled).toBe(true);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 1020)));
    expect(page()).toContain('Starting Alex’s computer…');
    const reason = "That's too big: Alex's computers would go over their 10 GB limit.";
    await act(async () =>
      reply.resolve({ status: 400, body: { error: { code: 'refused', message: reason } } }),
    );
    await settle();
    expect(win.document.querySelector('[role="alert"]')?.textContent).toBe(reason);
    expect(box().value).toBe('Summarize these');
    expect(draftShares()?.textContent).toContain('Receipts');
    expect(sentShares()).toBeNull();

    await click(button('Send'));
    expect(sends()).toHaveLength(2);
    expect(sendBody(1)).toMatchObject({
      content: 'Summarize these',
      shares: [{ path: receipts.path }],
    });
    expect(page()).not.toContain(reason);
  });

  test('keeps the same request available for Retry if the composer closes before refusal', async () => {
    const reply = Promise.withResolvers<Reply>();
    server.sendReplies.push(reply.promise);
    const c = await openChat();
    await attachReceiptFolder();
    await click(button('Send'));
    await act(async () => root?.unmount());
    win.document.body.innerHTML = '';
    await act(async () =>
      reply.resolve({
        status: 400,
        body: { error: { code: 'refused', message: 'That folder is private.' } },
      }),
    );
    await openChat({}, c);
    expect(log()).toContain('Not sent: That folder is private.');
    await click(button('Retry'));
    expect(sends()).toHaveLength(2);
    expect(sendBody(1)).toEqual(sendBody(0));
  });
});

describe('Shared and Reset computer', () => {
  const panel = () => win.document.querySelector('aside[aria-labelledby]');
  const modified = '2026-11-29T10:00:00.000Z';

  test('shows both groups, metadata, and direct download links from the snapshot', async () => {
    const clearsAt = new Date(2026, 11, 2, 14).getTime();
    server.shared = {
      entries: [
        {
          name: 'Receipts & tax',
          kind: 'folder',
          size: 1_200_000,
          modified,
          from: 'you',
          realPath: receipts.display,
        },
        { name: 'summary #1.csv', kind: 'file', size: 120, modified, from: 'alex' },
      ],
      clearsAt,
    };
    const c = await openChat({ sandbox: { state: 'paused', pendingRestart: false } });
    const shared = button('Shared');
    const before = server.requests.length;
    await click(shared);
    expect(shared.getAttribute('aria-expanded')).toBe('true');
    expect(server.requests.slice(before)).toEqual([
      { method: 'GET', path: `/api/conversations/${c.id}/shared`, body: undefined },
    ]);
    expect(panel()?.textContent).toContain('Alex’s computer is asleep. Downloading wakes it up.');
    expect(panel()?.textContent).toContain('cleared on 2 Dec');
    expect(panel()?.textContent).toContain('Download anything you want to keep.');
    const [you, alex] = [...(panel()?.querySelectorAll('section') ?? [])];
    expect(you?.textContent).toContain('You shared');
    expect(you?.textContent).toContain('1.2 MB');
    expect(you?.querySelector('time')?.getAttribute('datetime')).toBe(modified);
    expect(you?.querySelector('a')?.getAttribute('href')).toBe(
      `/api/conversations/${c.id}/shared/download?name=Receipts+%26+tax`,
    );
    expect(you?.querySelector('a')?.textContent).toBe('Download .zip');
    expect(alex?.textContent).toContain('From Alex');
    expect(alex?.textContent).toContain('120 B');
    expect(alex?.querySelector('a')?.getAttribute('href')).toBe(
      `/api/conversations/${c.id}/shared/download?name=summary+%231.csv`,
    );
    expect(alex?.querySelector('a')?.textContent).toBe('Download');

    const close = button('Close Shared');
    expect(Object.is(win.document.activeElement, close)).toBe(true);
    await press(close, 'Escape');
    expect(panel()).toBeNull();
    expect(Object.is(win.document.activeElement, shared)).toBe(true);
  });

  test('shows an empty Shared panel and keeps a clear-away notice visible without a computer', async () => {
    const c = await openChat();
    await click(button('Shared'));
    expect(panel()?.textContent).toContain('Nothing shared yet.');
    expect(panel()?.querySelector('time')).toBeNull();
    await serverSays(c, {
      type: 'sandbox',
      sandbox: {
        state: 'deleted',
        pendingRestart: false,
        notice: "Alex's computer was cleared after 3 days unused; ~/shared is empty.",
      },
    });
    expect(page()).toContain("Alex's computer was cleared after 3 days unused; ~/shared is empty.");
    expect(buttons('Reset computer')).toHaveLength(0);
  });

  test('Reset computer says it empties Shared before asking for confirmation', async () => {
    await openChat({ sandbox: { state: 'running', pendingRestart: false } });
    expect(page()).toContain('Sandbox running');
    expect(buttons('Pause')).toHaveLength(0);
    await click(button('Reset computer'));
    const confirmation = win.document.querySelector('[role="group"][aria-label="Reset computer"]');
    expect(confirmation?.textContent).toContain(
      'This also empties Shared. Download anything you want to keep first.',
    );
    expect(server.requests.some((request) => request.path.endsWith('/sandbox/reset'))).toBe(false);
    await click(button('Cancel'));
    expect(win.document.querySelector('[role="group"][aria-label="Reset computer"]')).toBeNull();
  });
});

describe('sending a message (CH-5, CH-7, CH-8)', () => {
  test('Enter sends the message once; it shows as sending until the server saves it', async () => {
    const c = await openChat();
    await type(box(), 'Hello there');
    await press(box(), 'Enter');
    expect(sends()).toHaveLength(1);
    expect(sendBody(0).content).toBe('Hello there');
    expect(box().value).toBe('');
    expect(log()).toContain('Hello there');
    expect(log()).toContain('Sending…');

    await serverSays(c, {
      type: 'item',
      item: message('user', 'Hello there', { requestId: sendBody(0).requestId }),
    });
    expect(count('Hello there')).toBe(1);
    expect(log()).not.toContain('Sending…');
  });

  test('pressing Enter twice quickly sends once', async () => {
    await openChat();
    await type(box(), 'Only once, please');
    await press(box(), 'Enter');
    await press(box(), 'Enter');
    expect(sends()).toHaveLength(1);
    expect(count('Only once, please')).toBe(1);
  });

  test('clicking Send twice quickly sends once', async () => {
    await openChat();
    await type(box(), 'Clicked twice');
    const send = button('Send');
    await click(send);
    await click(send);
    expect(sends()).toHaveLength(1);
  });

  test('Shift+Enter is left to the box (a new line), and does not send', async () => {
    await openChat();
    await type(box(), 'First line');
    const shiftEnter = await press(box(), 'Enter', { shiftKey: true });
    // The browser adds the new line itself: the app must not cancel the key or send.
    expect(shiftEnter.defaultPrevented).toBe(false);
    expect(sends()).toHaveLength(0);
    expect(box().value).toBe('First line');

    await type(box(), 'First line\nSecond line');
    const enter = await press(box(), 'Enter');
    expect(enter.defaultPrevented).toBe(true);
    expect(sendBody(0).content).toBe('First line\nSecond line');
  });

  test('Send is greyed out when the box is empty or only spaces, and Enter sends nothing', async () => {
    await openChat();
    expect(button('Send').disabled).toBe(true);
    await type(box(), '   \n  ');
    expect(button('Send').disabled).toBe(true);
    await press(box(), 'Enter');
    expect(sends()).toHaveLength(0);
    await type(box(), ' a ');
    expect(button('Send').disabled).toBe(false);
    await press(box(), 'Enter');
    expect(sendBody(0).content).toBe('a');
  });
});

// ---------- while an answer is running ----------

describe('while an answer is being written (CH-3, CH-2)', () => {
  test('a new message waits for the current answer, sent as a queued message, never a steer', async () => {
    const c = await openChat({
      items: [message('user', 'Write me a poem')],
      live: running({ text: 'Roses are' }),
    });
    expect(box().getAttribute('placeholder')).toBe(
      'Agent is working. Your message will wait its turn.',
    );
    expect(buttons('Send')).toHaveLength(0);
    expect(buttons('Stop')).toHaveLength(1);

    await type(box(), 'Make it rhyme');
    await press(box(), 'Enter');
    expect(sends()).toHaveLength(1);
    expect(sendBody(0).mode).not.toBe('steer');
    expect(count('Make it rhyme')).toBe(1);
    expect(count('Waiting for the current answer')).toBe(1);

    // The server puts it in line: still shown once, still waiting.
    await serverSays(c, {
      type: 'live',
      live: running({ text: 'Roses are red' }),
      queued: [{ id: 'q1', text: 'Make it rhyme', requestId: sendBody(0).requestId }],
    });
    expect(count('Make it rhyme')).toBe(1);
    expect(count('Waiting for the current answer')).toBe(1);

    // The answer ends and the waiting message is saved: shown once, no longer waiting.
    await serverSays(c, { type: 'item', item: message('assistant', 'Roses are red.') });
    await serverSays(c, {
      type: 'item',
      item: message('user', 'Make it rhyme', { requestId: sendBody(0).requestId }),
    });
    await serverSays(c, { type: 'live', live: running(), queued: [] });
    expect(count('Make it rhyme')).toBe(1);
    expect(page()).not.toContain('Waiting for the current answer');
  });

  test('Esc in the message box stops the answer; the answer then shows Stopped early', async () => {
    const c = await openChat({
      items: [message('user', 'Count to a million')],
      live: running({ text: 'One, two' }),
    });
    await press(box(), 'Escape');
    expect(aborts()).toHaveLength(1);

    await serverSays(c, {
      type: 'item',
      item: message('assistant', 'One, two', { status: 'stopped' }),
    });
    await serverSays(c, {
      type: 'live',
      live: { ...running(), running: false, failure: { reason: 'aborted' } },
      queued: [],
    });
    expect(log()).toContain('Stopped early');
    expect(buttons('Send')).toHaveLength(1);
    // With nothing running, Esc stops nothing.
    await press(box(), 'Escape');
    expect(aborts()).toHaveLength(1);
  });

  test('the Stop button stops the answer too', async () => {
    await openChat({ items: [message('user', 'Go')], live: running() });
    expect(log()).toContain('Thinking…');
    await click(button('Stop'));
    expect(aborts()).toHaveLength(1);
  });
});

// ---------- a message that wasn't sent ----------

describe('a message that was not sent (LM-1, LM-2)', () => {
  const refuse = () =>
    server.sendReplies.push({
      status: 429,
      body: {
        error: { code: 'budget_exceeded', message: 'This conversation reached its $2.00 limit.' },
      },
    });

  test('shows Not sent with the reason; Retry sends the same message again', async () => {
    const c = await openChat();
    refuse();
    await type(box(), 'Try this');
    await press(box(), 'Enter');
    expect(log()).toContain('Not sent: This conversation reached its $2.00 limit.');
    expect(buttons('Retry')).toHaveLength(1);
    expect(buttons('Discard')).toHaveLength(1);

    await click(button('Retry'));
    expect(sends()).toHaveLength(2);
    // The same request again, so the server can tell it is not a second message.
    expect(sendBody(1)).toEqual(sendBody(0));
    expect(log()).not.toContain('Not sent');

    await serverSays(c, {
      type: 'item',
      item: message('user', 'Try this', { requestId: sendBody(0).requestId }),
    });
    expect(count('Try this')).toBe(1);
    expect(buttons('Retry')).toHaveLength(0);
  });

  test('Discard removes it without sending', async () => {
    await openChat();
    refuse();
    await type(box(), 'Never mind');
    await press(box(), 'Enter');
    expect(log()).toContain('Not sent');
    await click(button('Discard'));
    expect(page()).not.toContain('Never mind');
    expect(page()).not.toContain('Not sent');
    expect(sends()).toHaveLength(1);
  });
});

// ---------- approvals ----------

describe('the approval card (AP-2 to AP-5, chat-ui.md §12)', () => {
  const decisions = (id: string) => server.sent('POST', `/api/approvals/${id}`);

  test('Approve once and Decline are greyed out for the first 500 ms, then work', async () => {
    const id = crypto.randomUUID();
    const c = await openChat({ items: [message('user', 'Clean up')], live: running() });
    await serverSays(c, { type: 'approval', approval: approval(id, c.id, 'rm -rf /work/tmp') });
    expect(approvalCards()).toHaveLength(1);
    expect(page()).toContain('Alex wants to run a command');
    expect(page()).toContain('rm -rf /work/tmp');
    expect(page()).toContain('Alex is waiting for your approval');
    expect(button('Approve once').disabled).toBe(true);
    expect(button('Decline…').disabled).toBe(true);
    // An accidental early click does nothing.
    await click(button('Approve once'));
    await wait(300);
    expect(button('Approve once').disabled).toBe(true);
    expect(decisions(id)).toHaveLength(0);

    await wait(250);
    expect(button('Approve once').disabled).toBe(false);
    expect(button('Decline…').disabled).toBe(false);
    await click(button('Approve once'));
    await click(button('Approve once'));
    expect(decisions(id)).toHaveLength(1);
    expect(decisions(id)[0]?.body).toEqual({ decision: 'approve' });

    // The card stays until the server says the request was decided.
    expect(approvalCards()).toHaveLength(1);
    await serverSays(c, {
      type: 'approval',
      approval: { ...approval(id, c.id, 'rm -rf /work/tmp'), status: 'consumed' },
    });
    expect(approvalCards()).toHaveLength(0);
  });

  test('Decline with a note sends the note; the card stays until the server decides', async () => {
    const id = crypto.randomUUID();
    const c = await openChat({ items: [message('user', 'Clean up')], live: running() });
    await serverSays(c, { type: 'approval', approval: approval(id, c.id, 'rm notes.txt') });
    await wait(550);
    await click(button('Decline…'));
    const note = byPlaceholder('Optional note for the agent (why not, or what to do instead)');
    await type(note, '  Keep notes.txt  ');
    await click(button('Decline'));
    expect(decisions(id)).toHaveLength(1);
    expect(decisions(id)[0]?.body).toEqual({ decision: 'decline', note: 'Keep notes.txt' });
    expect(approvalCards()).toHaveLength(1);

    await serverSays(c, {
      type: 'approval',
      approval: { ...approval(id, c.id, 'rm notes.txt'), status: 'denied', note: 'Keep notes.txt' },
    });
    await serverSays(c, {
      type: 'item',
      item: message('user', `Declined ${id}: Keep notes.txt`),
    });
    expect(approvalCards()).toHaveLength(0);
    expect(log()).toContain('You declined this step: Keep notes.txt');
  });

  test('Back leaves the note without declining', async () => {
    const id = crypto.randomUUID();
    const c = await openChat({ live: running() });
    await serverSays(c, { type: 'approval', approval: approval(id, c.id, 'ls') });
    await wait(550);
    await click(button('Decline…'));
    await click(button('Back'));
    expect(buttons('Approve once')).toHaveLength(1);
    expect(decisions(id)).toHaveLength(0);
  });

  // approveOnEnter: never. Enter on a focused "Approve once" used to approve.
  test('Enter never approves, even when Approve once has focus', async () => {
    const id = crypto.randomUUID();
    const c = await openChat({ live: running() });
    await serverSays(c, { type: 'approval', approval: approval(id, c.id, 'rm -rf /work') });
    await wait(550);
    const approve = button('Approve once');
    approve.focus();
    const enter = await press(approve, 'Enter');
    // A browser turns Enter on a focused button into a click unless the page cancels the key.
    if (!enter.defaultPrevented) await click(approve);
    expect(decisions(id)).toHaveLength(0);
  });
});

// ---------- steps ----------

describe('steps on the page (SB-1, SB-2, SB-6)', () => {
  test('steps next to each other fold into one line; an answer between them starts a new one', async () => {
    await openChat({
      items: [
        message('user', 'Tidy my receipts'),
        stepMessage(step('t1', 'ls /work', { output: 'a.pdf\nb.pdf' })),
        stepMessage(step('t2', 'mkdir /work/2026')),
        message('assistant', 'Found two receipts.'),
        stepMessage(step('t3', 'mv /work/b.pdf /work/2026', { status: 'failed', exitCode: 1 })),
        message('assistant', 'One move failed.'),
      ],
    });
    expectInOrder(
      'Tidy my receipts',
      'Alex used its computer 2 times',
      'Found two receipts.',
      'Alex used its computer 1 time',
      'One move failed.',
    );
    expect(buttons(/^Alex used its computer/)).toHaveLength(2);

    // A finished group without failures starts closed; open it to see each step.
    const first = button(/used its computer 2 times/);
    expect(first.getAttribute('aria-expanded')).toBe('false');
    expect(buttons(/ls \/work/)).toHaveLength(0);
    await click(first);
    expect(first.getAttribute('aria-expanded')).toBe('true');
    expect(buttons(/^Ran ls \/work/)).toHaveLength(1);
    expect(buttons(/Ran mkdir \/work\/2026/)).toHaveLength(1);

    // A group with a failed step says so and starts open, with the failure shown.
    const second = button(/used its computer 1 time/);
    expect(nameOf(second)).toContain('1 failed');
    expect(second.getAttribute('aria-expanded')).toBe('true');
    expect(nameOf(button(/mv \/work\/b\.pdf/))).toContain('Failed');
  });

  test('a running step shows live and open; it stays one line when it finishes', async () => {
    const errors = spyOn(console, 'error');
    try {
      const c = await openChat({
        items: [message('user', 'List my files')],
        live: running({ steps: [step('t1', 'ls /work', { status: 'running', exitCode: null })] }),
      });
      expect(page()).toContain('Alex is working in its computer…');
      const line = button(/^Alex used its computer 1 time/);
      expect(line.getAttribute('aria-expanded')).toBe('true');
      const row = button(/ls \/work/);
      expect(nameOf(row)).toContain('Running…');

      await serverSays(c, { type: 'item', item: stepMessage(step('t1', 'ls /work')) });
      // The saved item arrives before the next live event removes its running copy.
      expect(errors.mock.calls.filter((args) => /same key/i.test(String(args[0])))).toEqual([]);
      expect(button(/^Alex used its computer 1 time/)).toBe(line);
      expect(button(/ls \/work/)).toBe(row);
      expect(nameOf(row)).toContain('Done');
      expect(nameOf(row)).not.toContain('Running…');
      await serverSays(c, { type: 'live', live: running({ text: 'You have' }), queued: [] });
      expect(buttons(/^Alex used its computer/)).toHaveLength(1);
      expect(button(/ls \/work/)).toBe(row);
      expect(nameOf(button(/ls \/work/))).not.toContain('Running…');
      expectInOrder('List my files', 'Alex used its computer 1 time', 'You have');
      expect(errors.mock.calls.filter((args) => /same key/i.test(String(args[0])))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  test('a long command says where its full output was saved, after a normal end and a time-out (SB-9, TO-4)', async () => {
    const saved = '/var/lib/tool-output/call-3f2a9c1e-7b4d-4e0a-9c55-1a2b3c4d5e6f.txt';
    const timedOut = '/var/lib/tool-output/call-0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d.txt';
    await openChat({
      items: [
        message('user', 'Print a lot'),
        stepMessage(
          step('t1', 'seq 1 2000000', {
            output: '1999999\n2000000',
            truncated: true,
            fullOutputPath: saved,
          }),
        ),
        message('assistant', 'Done; the output was long.'),
        stepMessage(
          step('t2', 'slow-print', {
            status: 'timed-out',
            exitCode: null,
            output: 'line 99999',
            truncated: true,
            fullOutputPath: timedOut,
          }),
        ),
        message('assistant', 'That one took too long.'),
        stepMessage(step('t3', 'echo short', { output: 'short' })),
      ],
    });
    const savedLine = "Full output saved in Alex's computer:";
    const groups = () => buttons(/^Alex used its computer 1 time/);
    expect(groups()).toHaveLength(3);
    const shown = () => {
      const conversationLog = win.document.querySelector('[role="log"]');
      if (!conversationLog) return '';
      const copy = conversationLog.cloneNode(true);
      for (const hidden of copy.querySelectorAll('[hidden]')) hidden.remove();
      return copy.textContent;
    };

    // A normal end: the step starts closed; open its group, then the step, to see the line and path.
    expect(shown()).not.toContain(saved);
    await click(groups()[0] as HTMLButtonElement);
    const row = button(/seq 1 2000000/);
    expect(nameOf(row)).toContain('Done');
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(shown()).not.toContain(saved);
    await click(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(shown()).toContain(`${savedLine} ${saved}`);
    expect(shown()).toContain('output cut to 32 KB');

    // A time-out starts open (it failed), with its own path; closing it hides the line.
    const late = button(/slow-print/);
    expect(nameOf(late)).toContain('Stopped: took too long');
    expect(late.getAttribute('aria-expanded')).toBe('true');
    expect(shown()).toContain(`${savedLine} ${timedOut}`);
    await click(late);
    expect(shown()).not.toContain(timedOut);
    await click(late);
    expect(shown()).toContain(`${savedLine} ${timedOut}`);

    // A short command has no saved output, so the line never appears for it.
    await click(groups()[2] as HTMLButtonElement);
    await click(button(/echo short/));
    expect(shown()).toContain('short');
    expect(count(savedLine)).toBe(2);
  });

  test('an approval card stays apart from the steps before it', async () => {
    const id = crypto.randomUUID();
    await openChat({
      items: [message('user', 'Clean up'), stepMessage(step('t1', 'ls /work'))],
      live: running({ steps: [step('t2', 'rm /work/a', { status: 'blocked', exitCode: null })] }),
      approvals: [approval(id, 'c', 'rm /work/a')],
    });
    expect(buttons(/^Alex used its computer 2 times/)).toHaveLength(1);
    expect(nameOf(button(/rm \/work\/a/))).toContain('Not run');
    expectInOrder('Alex used its computer 2 times', 'Alex wants to run a command');
  });
});

// ---------- setup state ----------

describe('the empty conversation and setup', () => {
  test('offers the starter ideas, not test commands (public-release.md S2); one click sends it', async () => {
    await openChat();
    expect(log()).toContain('Try one of these:');
    for (const idea of STARTER_IDEAS) expect(button(idea).disabled).toBe(false);
    for (const testCommand of ['run ls /', 'fail', 'change touch notes.txt'])
      expect(buttons(testCommand)).toHaveLength(0);
    await click(button('Plan a weekend trip'));
    expect(sendBody(0).content).toBe('Plan a weekend trip');
  });

  test('with no AI service set up, nothing can be sent (AM-6)', async () => {
    server.needs = ['provider'];
    await openChat();
    expect(page()).toContain('Connect an AI service to start chatting.');
    expect(buttons('Connect OpenRouter')).toHaveLength(1);
    expect(box().disabled).toBe(true);
    expect(box().getAttribute('placeholder')).toBe('Connect an AI service to start chatting');
    expect(button('Send').disabled).toBe(true);
    for (const idea of STARTER_IDEAS) expect(button(idea).disabled).toBe(true);
    await press(box(), 'Enter');
    await click(button('Plan a weekend trip'));
    expect(sends()).toHaveLength(0);
  });
});

// ---------- summarizing long conversations ----------

describe('summarizing older messages (harness.md §10.4, CP-1)', () => {
  const NOTE = 'Older messages summarized for Alex. You still see everything here.';
  const SUMMARY = '## Goal\n- Keep the code word marigold.\n\n<b>not bold</b>';
  const statusLine = () =>
    [...win.document.querySelectorAll('[role="status"]')].map((el) => el.textContent);

  test('a progress line while Alex keeps going, and the waiting wording when the answer waits', async () => {
    const c = await openChat({
      items: [message('user', 'Write a long story'), message('assistant', 'Once upon a time')],
      live: { ...running(), summarizing: { waiting: false } },
    });
    expect(statusLine()).toContain('Summarizing older messages so Alex can keep going…');
    await serverSays(c, {
      type: 'live',
      live: { ...running(), summarizing: { waiting: true } },
      queued: [],
    });
    expect(statusLine()).toContain('Summarizing older messages before Alex continues…');
    expect(page()).not.toContain('so Alex can keep going');
    // Shown between answers too: a background summary can outlast its turn.
    await serverSays(c, {
      type: 'live',
      live: { ...running(), running: false, summarizing: { waiting: false } },
      queued: [],
    });
    expect(statusLine()).toContain('Summarizing older messages so Alex can keep going…');
    await serverSays(c, { type: 'live', live: { ...running(), running: false }, queued: [] });
    expect(page()).not.toContain('Summarizing older messages');
  });

  test('the note stays among the messages and opens to show the summary as plain text', async () => {
    const c = await openChat({
      items: [message('user', 'The code word is marigold'), message('assistant', 'OK')],
    });
    await serverSays(c, {
      type: 'item',
      item: message('note', NOTE, { summary: SUMMARY }),
    });
    expectInOrder('The code word is marigold', 'OK', NOTE);
    const toggle = button(NOTE);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(page()).not.toContain('Keep the code word');
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const region = win.document.querySelector('[role="region"][aria-label="Summary for Alex"]');
    expect(region?.textContent).toBe(SUMMARY);
    expect(region?.querySelector('b')).toBeNull(); // never turned into HTML
    expect(toggle.getAttribute('aria-controls')).toBe(region?.id ?? '');
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(page()).not.toContain('Keep the code word');
  });

  test('an ordinary note has no summary to open', async () => {
    await openChat({
      items: [message('note', 'Instructions updated: folder Receipts added')],
    });
    expect(log()).toContain('Instructions updated: folder Receipts added');
    expect(buttons(/Instructions updated/)).toHaveLength(0);
  });
});

const memoryAnchor = (id: string, status: 'ok' | 'running' = 'ok') =>
  step(id, 'memory', { tool: 'memory_write', status });

function cardProposal(conversationId: string, patch: Partial<MemoryCard> = {}): MemoryCard {
  return {
    id: 'card-preview',
    toolCallId: 'tool-memory',
    conversationId,
    revision: 1,
    kind: 'single',
    webPage: false,
    sensitive: false,
    flaggedByAlex: false,
    status: 'open',
    items: [
      { itemId: 'card-item', kind: 'add', text: 'My cat is called Biscuit.', topics: ['home'] },
    ],
    ...patch,
  };
}

type AutoLine = Extract<MemoryLine, { kind: 'auto' }>;
const autoSave = (patch: Partial<AutoLine> = {}): AutoLine => ({
  kind: 'auto',
  action: 'add',
  id: 'line-preview',
  toolCallId: 'tool-auto-memory',
  memoryId: 'cat-memory',
  state: 'saved',
  text: 'Prefers short answers.',
  undoId: 'undo-memory',
  undoUntil: new Date(Date.now() + 30_000).toISOString(),
  ...patch,
});

const decidePath = (card: MemoryCard) =>
  '/api/conversations/' + card.conversationId + '/memory-cards/' + card.id + '/decide';

function cardEditor() {
  const box = win.document.querySelector('[role="group"][aria-label^="Memory,"] textarea');
  if (!(box instanceof win.HTMLTextAreaElement)) throw new Error('Expected a memory editor');
  return box as unknown as HTMLTextAreaElement;
}

test('Memory cards and saves replace the hidden step during streaming and after a stop or model error', async () => {
  const c = conversation('memory-placement');
  const proposal = cardProposal(c.id);
  const line = autoSave();
  const before = message('assistant', 'Before the memory tool.');
  const stopped = message('assistant', 'Stopped after saving.', { status: 'stopped' });
  const failed = message('assistant', 'Failed after saving.', { status: 'error' });
  await openChat({ items: [before], live: running() }, c);
  await serverSays(c, { type: 'memory.card', card: proposal });
  await serverSays(c, { type: 'memory.line', line });
  expect(log()).not.toContain('Biscuit');
  expect(log()).not.toContain('Prefers short answers.');
  await serverSays(c, {
    type: 'live',
    queued: [],
    live: running({
      steps: [
        memoryAnchor(proposal.toolCallId, 'running'),
        memoryAnchor(line.toolCallId, 'running'),
      ],
      text: 'Still working.',
    }),
  });
  expectInOrder(
    before.text,
    'Biscuit',
    'Saved to memory: “Prefers short answers.”',
    'Still working.',
  );
  expect(page()).not.toContain('used its computer');
  expect(page()).not.toContain('working in its computer');
  expect(page()).not.toContain('Needs you');
  await serverSays(c, { type: 'item', item: stepMessage(memoryAnchor(proposal.toolCallId)) });
  await serverSays(c, { type: 'item', item: stepMessage(memoryAnchor(line.toolCallId)) });
  expect(count('Biscuit')).toBe(1);
  expect(count('Prefers short answers.')).toBe(1);
  await serverSays(c, { type: 'item', item: stopped });
  await serverSays(c, { type: 'live', live: IDLE_LIVE, queued: [] });
  expectInOrder('Biscuit', 'Prefers short answers.', stopped.text, 'Stopped early');
  await serverSays(c, { type: 'item', item: failed });
  expectInOrder('Biscuit', 'Prefers short answers.', failed.text);
});

test('A snapshot places open cards after newer items, then moves them once when older anchors load', async () => {
  const c = conversation('memory-old-anchors');
  const proposal = cardProposal(c.id);
  const auto = autoSave();
  const recent = message('assistant', 'A more recent answer.');
  const older = message('assistant', 'An older answer.');
  await openChat(
    { items: [recent], hasEarlier: true, memoryCards: [proposal], memoryLines: [auto] },
    c,
  );
  expectInOrder(recent.text, 'Biscuit');
  expect(log()).not.toContain('Prefers short answers.');
  await act(async () =>
    server.snapshot(c, {
      items: [
        older,
        stepMessage(memoryAnchor(proposal.toolCallId)),
        stepMessage(memoryAnchor(auto.toolCallId)),
        recent,
      ],
      memoryCards: [proposal],
      memoryLines: [auto],
    }),
  );
  await settle();
  expectInOrder(older.text, 'Biscuit', 'Prefers short answers.', recent.text);
  expect(count('Biscuit')).toBe(1);
  expect(count('Prefers short answers.')).toBe(1);
});

test('A snapshot without earlier history shows its open card before a late live anchor', async () => {
  const c = conversation('memory-late-snapshot-anchor');
  const card = cardProposal(c.id);
  const recent = message('user', 'Please remember this.');
  const liveText = 'I am still writing.';
  await openChat(
    {
      hasEarlier: false,
      items: [recent],
      live: running({ text: liveText }),
      memoryCards: [card],
    },
    c,
  );
  expectInOrder(recent.text, liveText, 'Biscuit');
  await serverSays(c, {
    type: 'live',
    queued: [],
    live: running({ text: liveText, steps: [memoryAnchor(card.toolCallId, 'running')] }),
  });
  expectInOrder(recent.text, 'Biscuit', liveText);
  expect(count('Biscuit')).toBe(1);
});

test('A late failed decision cannot disable a newer revision or trigger an old refresh', async () => {
  const c = conversation('memory-late-decision-failure');
  const card = cardProposal(c.id);
  const held = Promise.withResolvers<Reply>();
  const fresh: MemoryCard = {
    ...card,
    revision: 2,
    items: [{ itemId: 'card-item', kind: 'add', text: 'The cat answers to another name.' }],
  };
  server.memoryWrite = () => held.promise;
  server.memoryCardRead = () => ({ status: 200, body: [fresh] });
  const readPath = '/api/conversations/' + c.id + '/memory-cards';
  await openChat({ memoryCards: [card], items: [stepMessage(memoryAnchor(card.toolCallId))] }, c);
  try {
    await wait(505);
    await click(button('Save'));
    expect(server.sent('POST', decidePath(card))[0]?.body).toEqual({ revision: 1, accept: true });
    await serverSays(c, { type: 'memory.card', card: fresh });
    await wait(505);
    await act(async () => held.resolve({ status: 500 }));
    await settle();
    expect(server.sent('GET', readPath)).toHaveLength(0);
    expect(button('Save').disabled).toBe(false);
    expect(log()).toContain('The cat answers to another name.');
    server.memoryWrite = () => ({ status: 422, body: { refused: 'memory_full' } });
    await click(button('Save'));
    expect(server.sent('POST', decidePath(card))[1]?.body).toEqual({ revision: 2, accept: true });
  } finally {
    held.resolve({ status: 500 });
  }
});

test.each(['add', 'change', 'forget'] as const)(
  'A text-free automatic %s update uses the same since-forgotten label and removes Undo',
  async (action) => {
    const c = conversation('memory-auto-wording-' + action);
    const line = autoSave({ action, text: 'Uses the Biscuit recipe.' });
    await openChat({ memoryLines: [line], items: [stepMessage(memoryAnchor(line.toolCallId))] }, c);
    expect(log()).toContain('Uses the Biscuit recipe.');
    expect(button('Undo')).toBeDefined();
    await serverSays(c, {
      type: 'memory.line',
      line: { ...line, state: 'expired', text: undefined, undoId: undefined, undoUntil: undefined },
    });
    expect(log()).toContain('Saved to memory · since forgotten');
    expect(log()).not.toContain('Biscuit');
    expect(buttons('Undo')).toHaveLength(0);
  },
);

test('A new card supports delayed keyboard-safe editing of text and topics, and shrinks after saving', async () => {
  const c = conversation('memory-edit-card');
  const proposal = cardProposal(c.id);
  server.memory.topics = [
    { id: 'home', name: 'Home', description: 'Household', sort: 1, sensitive: false },
    { id: 'family', name: 'Family', description: 'Family and pets', sort: 2, sensitive: false },
  ];
  await openChat(
    { memoryCards: [proposal], items: [stepMessage(memoryAnchor(proposal.toolCallId))] },
    c,
  );
  expect(win.document.querySelector('[role="group"][aria-label="Memory, new"]')).not.toBeNull();
  expect(log()).toContain('From this conversation');
  expect(button('Save').disabled).toBe(true);
  await click(button('Save'));
  expect(server.sent('POST', decidePath(proposal))).toHaveLength(0);
  await wait(505);
  expect(button('Save').disabled).toBe(false);
  await act(async () => button('Shared').focus());
  for (let count = 0; count < 10 && document.activeElement !== button('Save'); count++)
    await tabToNextControl();
  expect(document.activeElement).toBe(button('Save'));
  await tabToNextControl();
  expect(document.activeElement).toBe(button('Edit'));
  await pressFocusedButton(' ');
  const editor = cardEditor();
  await type(editor, 'My cat Biscuit comes when called.');
  await act(async () => editor.focus());
  await press(editor, 'Enter');
  expect(server.sent('POST', decidePath(proposal))).toHaveLength(0);
  const family = [...win.document.querySelectorAll('fieldset label')]
    .find((label) => label.textContent.trim() === 'Family')
    ?.querySelector('input');
  if (!family) throw new Error('Missing Family topic');
  await act(async () => family.click());
  server.memoryWrite = () => ({
    status: 200,
    body: {
      ok: true,
      card: {
        ...proposal,
        revision: 2,
        status: 'accepted',
        items: [{ itemId: 'card-item', kind: 'add' }],
      },
    },
  });
  await act(async () => family.focus());
  await tabToNextControl();
  expect(document.activeElement).toBe(button('Save'));
  await pressFocusedButton('Enter');
  expect(server.sent('POST', decidePath(proposal))).toHaveLength(0);
  await pressFocusedButton(' ');
  expect(server.sent('POST', decidePath(proposal)).map(({ body }) => body)).toEqual([
    {
      revision: 1,
      accept: true,
      items: [
        {
          itemId: 'card-item',
          include: true,
          text: 'My cat Biscuit comes when called.',
          topics: ['home', 'family'],
        },
      ],
    },
  ]);
  expect(log()).toContain('Saved to memory');
  expect(log()).not.toContain('Biscuit');
  await click(button('Open memory'));
  expect(
    win.document.querySelector('a[href="#settings-memory"]')?.getAttribute('aria-current'),
  ).toBe('location');
});

test.each(['Save', 'Forget', 'Save all'] as const)(
  'Enter does not accept focused %s and Space still accepts after the card delay',
  async (label) => {
    const c = conversation('memory-keyboard-' + label.toLowerCase().replace(' ', '-'));
    const card = cardProposal(c.id);
    if (label === 'Forget') {
      card.items = [{ itemId: 'forget-item', kind: 'forget', oldText: 'Prefers trains.' }];
    } else if (label === 'Save all') {
      card.kind = 'tidy-up';
      card.items.push({ itemId: 'second-item', kind: 'add', text: 'Prefers trains.' });
    }
    await openChat({ memoryCards: [card], items: [stepMessage(memoryAnchor(card.toolCallId))] }, c);
    server.memoryWrite = () => ({ status: 422, body: { refused: 'memory_full' } });
    expect(button(label).disabled).toBe(true);
    await wait(505);
    await act(async () => button(label).focus());
    await pressFocusedButton('Enter');
    expect(server.sent('POST', decidePath(card))).toHaveLength(0);
    await pressFocusedButton(' ');
    expect(server.sent('POST', decidePath(card)).map(({ body }) => body)).toEqual([
      { revision: 1, accept: true },
    ]);
  },
);

test('Change, forget and flagged cards show the reason, old text and web-page warning', async () => {
  const c = conversation('memory-named-states');
  const change = cardProposal(c.id, {
    id: 'change',
    toolCallId: 'change-call',
    webPage: true,
    flaggedByAlex: true,
    sensitive: true,
    reason: 'It may be a one-off.',
    items: [
      {
        itemId: 'change-item',
        kind: 'change',
        oldText: 'Lives in Pune.',
        text: 'Lives in Mumbai.',
        topics: ['personal'],
      },
    ],
  });
  const forget = cardProposal(c.id, {
    id: 'forget',
    toolCallId: 'forget-call',
    items: [{ itemId: 'forget-item', kind: 'forget', oldText: 'Trains for a half marathon.' }],
  });
  await openChat(
    {
      memoryCards: [change, forget],
      items: [
        stepMessage(memoryAnchor(change.toolCallId)),
        stepMessage(memoryAnchor(forget.toolCallId)),
      ],
    },
    c,
  );
  expect(win.document.querySelector('del')?.textContent).toBe('Lives in Pune.');
  expect(log()).toContain('Lives in Mumbai.');
  expect(log()).toContain('It may be a one-off.');
  expect(log()).toContain('This includes a sensitive topic.');
  expect(log()).toContain(
    'Alex read a web page in this conversation. Make sure this is something you told it.',
  );
  expect(buttons('No thanks')[0]?.classList.contains('st-primary')).toBe(true);
  expect(button('Forget').classList.contains('st-danger')).toBe(true);
  expect(buttons('Edit')).toHaveLength(1);
  await serverSays(c, { type: 'memory.card', card: { ...forget, revision: 2, webPage: true } });
  expect(button('Forget').classList.contains('st-danger')).toBe(false);
  expect(button('Forget').classList.contains('st-memory-danger')).toBe(true);
  await serverSays(c, {
    type: 'memory.card',
    card: {
      ...forget,
      status: 'declined',
      revision: 3,
      items: [{ itemId: 'forget-item', kind: 'forget' }],
    },
  });
  expect(log()).toContain('Kept');
  expect(log()).not.toContain('half marathon');
});

test('Tidy-up shows merged old text and submits the reviewed selections with the shown revision', async () => {
  const c = conversation('memory-tidy-card');
  const proposal = cardProposal(c.id, {
    kind: 'tidy-up',
    makesRoomFor: 'add',
    items: [
      {
        itemId: 'change',
        kind: 'change',
        memoryId: 'a',
        oldText: 'Prefers short answers.',
        text: 'Prefers short answers and lists.',
        mergedFrom: ['b'],
      },
      { itemId: 'forget', kind: 'forget', memoryId: 'b', oldText: 'Likes short lists.' },
      { itemId: 'add', kind: 'add', text: 'Is learning Portuguese.' },
    ],
  });
  await openChat(
    { memoryCards: [proposal], items: [stepMessage(memoryAnchor(proposal.toolCallId))] },
    c,
  );
  expect(log()).toContain('To make room for “Is learning Portuguese.”');
  expect([...win.document.querySelectorAll('del')].map((el) => el.textContent)).toEqual([
    'Prefers short answers.',
    'Likes short lists.',
  ]);
  expect(button('Save all').classList.contains('st-danger')).toBe(true);
  await wait(505);
  await click(button('Review each'));
  const forget = [...win.document.querySelectorAll('label')]
    .find((label) => label.textContent.trim() === 'Forget')
    ?.querySelector('input');
  if (!forget) throw new Error('Missing Forget selection');
  await act(async () => forget.click());
  expect(button('Save').classList.contains('st-primary')).toBe(true);
  server.memoryWrite = () => ({ status: 422, body: { refused: 'still_too_full' } });
  await click(button('Save'));
  expect(server.sent('POST', decidePath(proposal))[0]?.body).toEqual({
    revision: 1,
    accept: true,
    items: [
      { itemId: 'change', include: true },
      { itemId: 'forget', include: false },
      { itemId: 'add', include: true },
    ],
  });
  expect(log()).toContain('Still too full: remove or shorten one more.');
  server.memoryWrite = () => ({ status: 422, body: { refused: 'memory_full' } });
  await click(button('Save'));
  expect(log()).toContain('Memory is full. Ask Alex to tidy up, or make room on the Memory page.');
  expect(button('Open memory')).toBeDefined();
});

test('An old tab receives the refreshed card, keeps its typing and ignores earlier revisions', async () => {
  const c = conversation('memory-stale-card');
  const card = cardProposal(c.id, {
    items: [
      {
        itemId: 'change',
        kind: 'change',
        oldText: 'Biscuit lives in Pune.',
        text: 'Biscuit lives in Mumbai.',
      },
    ],
  });
  await openChat({ memoryCards: [card], items: [stepMessage(memoryAnchor(card.toolCallId))] }, c);
  await wait(505);
  await click(button('Edit'));
  await type(cardEditor(), 'My cat currently lives with me.');
  const fresh: MemoryCard = {
    ...card,
    revision: 2,
    items: [
      {
        itemId: 'change',
        kind: 'change',
        oldText: 'My cat has moved before.',
        text: 'My cat lives in Mumbai.',
      },
    ],
  };
  server.memoryWrite = () => ({ status: 409, body: { conflict: true, card: fresh } });
  await click(button('Save'));
  expect(log()).toContain('This card changed. Review it before deciding.');
  expect(log()).not.toContain('Biscuit');
  expect(cardEditor().value).toBe('My cat currently lives with me.');
  expect(button('Save').disabled).toBe(true);
  await serverSays(c, { type: 'memory.card', card });
  expect(log()).not.toContain('Biscuit');
  const gone: MemoryCard = {
    ...card,
    revision: 3,
    status: 'gone',
    items: [{ itemId: 'change', kind: 'change' }],
  };
  await serverSays(c, { type: 'memory.card', card: gone });
  expect(log()).toContain('This memory no longer exists');
  expect(buttons('Save')).toHaveLength(0);
});

test('A failed card refresh hides unverified private text and keeps typing for retry', async () => {
  const c = conversation('memory-refresh-failure');
  const card = cardProposal(c.id, {
    items: [
      {
        itemId: 'change',
        kind: 'change',
        oldText: 'Biscuit lives in Pune.',
        text: 'Biscuit lives in Mumbai.',
      },
    ],
  });
  const typed = 'Keep my own edit through the refresh.';
  const chatDraft = 'Keep my unsent message too.';
  await openChat({ memoryCards: [card], items: [stepMessage(memoryAnchor(card.toolCallId))] }, c);
  await wait(505);
  await click(button('Edit'));
  await type(cardEditor(), typed);
  await type(box(), chatDraft);
  server.memoryWrite = () => ({
    status: 500,
    body: { error: { message: 'Biscuit should stay private.' } },
  });
  server.memoryCardRead = () => ({ status: 500 });
  await click(button('Save'));
  expect(log()).toContain('Couldn’t check this memory card.');
  expect(log()).not.toContain('Biscuit');
  expect(box().value).toBe(chatDraft);
  // A projection can refresh the old wording without revising the stored card.
  server.memoryCardRead = () => ({
    status: 200,
    body: [
      {
        ...card,
        items: [
          {
            itemId: 'change',
            kind: 'change',
            oldText: 'The cat recently moved.',
            text: 'Biscuit lives in Mumbai.',
          },
        ],
      },
    ],
  });
  await click(button('Retry'));
  expect(cardEditor().value).toBe(typed);
  expect(log()).not.toContain('Biscuit lives in Pune.');
  expect(document.querySelector('del')?.textContent).toBe('The cat recently moved.');
  expect(box().value).toBe(chatDraft);
});

test('An automatic line shows its action, expires Undo on time, and drops forgotten text on update', async () => {
  const c = conversation('memory-auto-expiry');
  const changed = autoSave({
    action: 'change',
    text: 'Lives in Mumbai.',
    undoUntil: new Date(Date.now() + 800).toISOString(),
  });
  const forgot = autoSave({
    id: 'line-forgot',
    action: 'forget',
    toolCallId: 'tool-forgot',
    text: 'A forgotten plan to visit Lisbon.',
    undoId: 'undo-forgot',
    undoUntil: changed.undoUntil,
  });
  await openChat(
    {
      memoryLines: [changed, forgot],
      items: [
        stepMessage(memoryAnchor(changed.toolCallId)),
        stepMessage(memoryAnchor(forgot.toolCallId)),
      ],
    },
    c,
  );
  expect(log()).toContain('Changed in memory: “Lives in Mumbai.”');
  expect(log()).toContain('Forgot: “A forgotten plan to visit Lisbon.”');
  expect(buttons('Undo')).toHaveLength(2);
  await wait(810);
  expect(buttons('Undo')).toHaveLength(0);
  expect(log()).toContain('Lives in Mumbai.');
  expect(log()).toContain('Saved to memory · since forgotten');
  expect(log()).not.toContain('A forgotten plan to visit Lisbon.');
  await serverSays(c, {
    type: 'memory.line',
    line: { ...changed, state: 'expired', text: undefined, undoId: undefined },
  });
  expect(count('Saved to memory · since forgotten')).toBe(2);
  expect(log()).not.toContain('Lives in Mumbai.');
});

test('Undo sends the line’s exact token and a streamed outcome removes the saved text', async () => {
  const c = conversation('memory-undo-line');
  const line = autoSave();
  await openChat({ memoryLines: [line], items: [stepMessage(memoryAnchor(line.toolCallId))] }, c);
  server.memoryWrite = () => {
    server.emit(c.id, {
      type: 'memory.line',
      line: { ...line, state: 'undone', text: undefined, undoId: undefined },
    });
    return { status: 200, body: { ok: true } };
  };
  await click(button('Undo'));
  expect(server.sent('POST', '/api/memory/undo/undo-memory')).toHaveLength(1);
  expect(log()).toContain('Memory save undone');
  expect(log()).not.toContain('Prefers short answers.');
  expect(buttons('Undo')).toHaveLength(0);
});

test('The account menu count follows a reconnected list snapshot and links to Memory', async () => {
  const c = await openChat();
  await click(button(/^You/));
  expect(button('Memory: 0 things')).toBeDefined();
  const source = FakeEventSource.open.find(({ url }) => url === '/api/events');
  if (!source) throw new Error('Missing list stream');
  await act(async () => source.disconnect());
  await act(async () => server.emitList({ type: 'memory', revision: 8, count: 12 }));
  expect(button('Memory: 0 things')).toBeDefined();
  await act(async () => source.reconnect());
  await act(async () =>
    server.emitList({
      type: 'snapshot',
      protocolVersion: PROTOCOL_VERSION,
      conversations: [c],
      memory: { revision: 8, count: 12 },
    }),
  );
  expect(button('Memory: 12 things').getAttribute('role')).toBe('menuitem');
  await act(async () => server.emitList({ type: 'memory', revision: 9, count: 1 }));
  await click(button('Memory: 1 thing'));
  expect(
    win.document.querySelector('a[href="#settings-memory"]')?.getAttribute('aria-current'),
  ).toBe('location');
});

test('A reconnected snapshot replaces missed card and automatic-save events', async () => {
  const c = conversation('memory-reconnected');
  const proposal = cardProposal(c.id);
  const line = autoSave();
  const items = [
    stepMessage(memoryAnchor(proposal.toolCallId)),
    stepMessage(memoryAnchor(line.toolCallId)),
  ];
  await openChat({ memoryCards: [proposal], memoryLines: [line], items }, c);
  await type(box(), 'This unsent chat message stays here.');
  const path = '/api/conversations/' + c.id + '/events';
  const source = FakeEventSource.open.find(({ url }) => url === path);
  if (!source) throw new Error('Missing conversation stream');
  await act(async () => source.onerror?.(new win.Event('error') as unknown as Event));
  expect(log()).not.toContain('Biscuit');
  expect(log()).not.toContain('Prefers short answers.');
  expect(log()).toContain('Checking this memory card…');
  expect(log()).toContain('Checking automatic memory save…');
  await wait(505);
  const card: MemoryCard = {
    ...proposal,
    revision: 2,
    status: 'accepted',
    items: [{ itemId: 'card-item', kind: 'add' }],
  };
  await act(async () =>
    server.snapshot(c, {
      memoryCards: [card],
      memoryLines: [{ ...line, state: 'expired', text: undefined, undoId: undefined }],
      items,
    }),
  );
  await settle();
  expectInOrder('Saved to memory', 'since forgotten');
  expect(log()).not.toContain('Biscuit');
  expect(log()).not.toContain('Prefers short answers.');
  expect(buttons('Undo')).toHaveLength(0);
  expect(box().value).toBe('This unsent chat message stays here.');
});

function connectedStream(id: string) {
  const source = FakeEventSource.open.find(
    ({ url }) => url === '/api/conversations/' + id + '/events',
  );
  if (!source) throw new Error('Missing conversation stream');
  return source;
}

test('Repeated memory recovery failures leave saved messages and live conversation updates visible', async () => {
  const c = conversation('memory-degraded-chat');
  const path = '/api/conversations/' + c.id + '/memory-cards?includeLines=1';
  const saved = message('assistant', 'The saved answer still appears.');
  server.conversationMemoryRead = () => ({ status: 503 });
  await openChat({ items: [saved], memoryUnavailable: true }, c);
  const source = connectedStream(c.id);
  expect(log()).toContain(saved.text);
  expect(server.sent('GET', path)).toHaveLength(1);
  const working = 'The new reply is streaming.';
  await serverSays(c, { type: 'live', live: running({ text: working }), queued: [] });
  expectInOrder(saved.text, working);
  await wait(505);
  expect(server.sent('GET', path)).toHaveLength(2);
  const next = message('assistant', 'The new reply has arrived.');
  await serverSays(c, { type: 'item', item: next });
  await serverSays(c, { type: 'live', live: IDLE_LIVE, queued: [] });
  expectInOrder(saved.text, next.text);
  expect(connectedStream(c.id)).toBe(source);
  expect(box().disabled).toBe(false);
});

test('An incomplete memory snapshot preserves the editor and recovers its card and line over HTTP', async () => {
  const c = conversation('memory-degraded-recovery');
  const card = cardProposal(c.id);
  const line = autoSave();
  const items = [
    stepMessage(memoryAnchor(card.toolCallId)),
    stepMessage(memoryAnchor(line.toolCallId)),
  ];
  await openChat({ memoryCards: [card], memoryLines: [line], items }, c);
  await wait(505);
  const edit = buttons('Edit').find((button) => button.closest('[aria-label="Memory, new"]'));
  if (!edit) throw new Error('Missing card Edit button');
  await click(edit);
  await type(cardEditor(), 'Keep the text I wrote.');
  await type(box(), 'Keep my chat draft too.');
  const source = connectedStream(c.id);
  await act(async () => source.disconnect());
  await wait(505);
  const reconnected = connectedStream(c.id);
  let reads = 0;
  const fresh = { ...line, text: 'Prefers one short paragraph.' };
  server.conversationMemoryRead = () =>
    ++reads === 1 ? { status: 503 } : { status: 200, body: { cards: [card], lines: [fresh] } };
  await act(async () => server.snapshot(c, { memoryUnavailable: true, items }));
  await settle();
  expect(log()).toContain('Checking this memory card…');
  expect(log()).toContain('Checking automatic memory save…');
  expect(log()).not.toContain('Biscuit');
  expect(reads).toBe(1);
  const received = message('assistant', 'This arrived while memory was recovering.');
  await serverSays(c, { type: 'item', item: received });

  await wait(505);
  expect(reads).toBe(2);
  expect(cardEditor().value).toBe('Keep the text I wrote.');
  expect(box().value).toBe('Keep my chat draft too.');
  expectInOrder('Prefers one short paragraph.', received.text);
  expect(log()).not.toContain('Prefers short answers.');
  expect(connectedStream(c.id)).toBe(reconnected);
});

test('A repaired memory subscription preserves streamed chat and supersedes an in-flight recovery read', async () => {
  const c = conversation('memory-repaired-subscription');
  const card = cardProposal(c.id);
  const line = autoSave();
  const items = [
    stepMessage(memoryAnchor(card.toolCallId)),
    stepMessage(memoryAnchor(line.toolCallId)),
  ];
  const held = Promise.withResolvers<Reply>();
  server.conversationMemoryRead = () => held.promise;
  await openChat({ memoryUnavailable: true, items }, c);
  const received = message('assistant', 'This update already arrived on the conversation stream.');
  try {
    await serverSays(c, { type: 'item', item: received });
    const current = { ...line, text: 'Prefers short paragraphs.' };
    await act(async () =>
      server.snapshot(c, { memoryCards: [card], memoryLines: [current], items }),
    );
    expectInOrder('Prefers short paragraphs.', received.text);
    await act(async () => held.resolve({ status: 200, body: { cards: [], lines: [line] } }));
    await settle();
    expectInOrder('Biscuit', 'Prefers short paragraphs.', received.text);
    expect(log()).not.toContain('Prefers short answers.');
  } finally {
    held.resolve({ status: 503 });
  }
});

test('Memory off disables the card until the current setting enables it again', async () => {
  const c = conversation('memory-card-off');
  const card = cardProposal(c.id);
  server.settings.memory.enabled = false;
  server.memory.enabled = false;
  await openChat({ memoryCards: [card], items: [stepMessage(memoryAnchor(card.toolCallId))] }, c);
  await wait(505);
  expect(log()).toContain('Memory is off');
  for (const name of ['Save', 'Edit', 'No thanks']) expect(button(name).disabled).toBe(true);
  server.settings.memory.enabled = true;
  server.memory.enabled = true;
  await act(async () => win.dispatchEvent(new win.Event('focus')));
  await settle();
  expect(log()).not.toContain('Memory is off');
  expect(button('Save').disabled).toBe(false);
});

test('a memory decision leaves no bubble, and its change line stays between the card and the answer', async () => {
  const c = conversation('memory-pause-chat');
  const card = cardProposal(c.id, { id: 'c_pause' });
  const requestId = '64721d10-a739-893f-b39b-f55b1779d8de';
  const text = "Memory card c_pause: accepted with the person's edits.";
  const followUp = message('user', text, { requestId });
  const before = message('assistant', 'I can answer your question first.');
  const after = message('assistant', 'I can carry on now.');
  const anchor = stepMessage(memoryAnchor(card.toolCallId));
  const line = {
    kind: 'changed',
    id: 'decision-change',
    requestId,
    added: 1,
    changed: 0,
    forgotten: 0,
  } as const;
  const done: MemoryCard = {
    ...card,
    revision: 2,
    status: 'accepted',
    items: [{ itemId: 'card-item', kind: 'add' }],
  };
  await openChat({ items: [before, anchor], memoryCards: [card] }, c);
  await serverSays(c, { type: 'memory.card', card: done });
  await serverSays(c, {
    type: 'live',
    live: running(),
    queued: [{ id: 'followup', requestId, text }],
  });
  expect(log()).not.toContain(text);
  await serverSays(c, { type: 'memory.line', line });
  expect(log()).not.toContain('Memory changed since you last wrote here');
  await serverSays(c, { type: 'item', item: followUp });
  await serverSays(c, { type: 'live', live: IDLE_LIVE, queued: [] });
  await serverSays(c, { type: 'item', item: after });
  const changed = 'Memory changed since you last wrote here: 1 new';
  expectInOrder(before.text, 'Saved to memory', changed, after.text);
  expect(log()).not.toContain(text);

  await act(async () => root?.unmount());
  await openChat(
    { items: [before, anchor, followUp, after], memoryCards: [done], memoryLines: [line] },
    c,
  );
  expectInOrder(before.text, 'Saved to memory', changed, after.text);
  expect(log()).not.toContain(text);
  await serverSays(c, {
    type: 'item',
    item: message('user', text, { requestId: crypto.randomUUID() }),
  });
  expect(log()).toContain(text);
});

test('a waiting memory card labels the conversation without adding Needs you', async () => {
  const c = { ...conversation('memory-waiting'), needsMemoryDecision: true };
  await openChat({}, c);
  expect(page()).toContain('Waiting for you');
  expect(page()).not.toContain('Needs you');
  const { needsMemoryDecision: _decision, ...done } = c;
  await act(async () => server.emitList({ type: 'upsert', conversation: done }));
  await settle();
  expect(page()).not.toContain('Waiting for you');
});
