import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';

test('screen-reader labels have a clipped 1px box pinned inside their containing block', async () => {
  const win = new Window();
  try {
    const style = win.document.createElement('style');
    style.textContent = await Bun.file(new URL('../src/base.css', import.meta.url)).text();
    win.document.head.appendChild(style);
    // A label at the end of the page must not use its static position below the viewport.
    win.document.body.innerHTML = `
      <main style="height: 100vh; display: flex; align-items: flex-end">
        <button><span class="visually-hidden">Done</span></button>
      </main>`;
    const label = win.document.querySelector('span');
    if (!label) throw new Error('no screen-reader label');
    const css = win.getComputedStyle(label);
    expect(css.position).toBe('absolute');
    // happy-dom has no layout engine and does not expand inset into top/right/bottom/left.
    expect(css.inset).toBe('0');
    expect(css.width).toBe('1px');
    expect(css.height).toBe('1px');
    expect(css.overflow).toBe('hidden');
    expect(css.display).not.toBe('none');
    expect(css.visibility).not.toBe('hidden');
    expect(label.hasAttribute('hidden')).toBe(false);
    expect(label.hasAttribute('aria-hidden')).toBe(false);
    expect(label.textContent).toBe('Done');
  } finally {
    await win.happyDOM.close();
  }
});
