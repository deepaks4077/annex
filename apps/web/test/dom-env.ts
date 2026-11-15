/**
 * A happy-dom window for the click-through tests. react-dom decides whether it has a DOM when it
 * loads, so import react-dom/client dynamically after this module (static imports load first). Call `restoreGlobals()` in afterAll so other test
 * files see no DOM.
 */
import { Window } from 'happy-dom';

export const win = new Window({ url: 'http://127.0.0.1:4414/' });

const values: Record<string, unknown> = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  HTMLInputElement: win.HTMLInputElement,
  Node: win.Node,
  Event: win.Event,
  KeyboardEvent: win.KeyboardEvent,
  MouseEvent: win.MouseEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  localStorage: win.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [name, value] of Object.entries(values)) {
  saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

export async function restoreGlobals(): Promise<void> {
  for (const [name, before] of saved) {
    if (before) Object.defineProperty(globalThis, name, before);
    else Reflect.deleteProperty(globalThis, name);
  }
  await win.happyDOM.close();
}
