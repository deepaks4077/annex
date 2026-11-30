import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../src/shared/Markdown.tsx';

test('Paper table cells identify numbers and money without inventing a bold total row', () => {
  const html = renderToStaticMarkup(
    <Markdown text={'| Fruit | Price |\n|---|---|\n| Apples | $2.00 |\n| Pears | $3.50 |'} />,
  );
  // The Price column (header and both amounts) is numeric; the Fruit column is not.
  expect(html.match(/class="md-number"/g)).toHaveLength(3);
  expect(html).toContain('<th class="md-number">Price</th>');
  expect(html).toContain('<td>Apples</td>');
  expect(html).not.toContain('<strong>');
  // One word in a column of numbers keeps the whole column left-aligned.
  const mixed = renderToStaticMarkup(
    <Markdown text={'| Item | Qty |\n|---|---|\n| A | 7 |\n| B | some |\n| C | |'} />,
  );
  expect(mixed).not.toContain('md-number');
  // An empty cell doesn't stop a column from counting as numbers.
  const gaps = renderToStaticMarkup(
    <Markdown text={'| Item | Qty |\n|---|---|\n| A | 7 |\n| B | |\n| C | 56.7% |'} />,
  );
  expect(gaps.match(/class="md-number"/g)).toHaveLength(4);
  const boldTotal = renderToStaticMarkup(
    <Markdown text={'| Total | Price |\n|---|---|\n| **All** | **$5.50** |'} />,
  );
  expect(boldTotal).toContain('class="md-number"><strong>$5.50</strong>');
});

test('a formula alone on its line is centred; one inside a sentence is not', () => {
  const alone = renderToStaticMarkup(
    <Markdown text={'Share:\n\n$$\\frac{1}{2} = 0.5$$\n\nDone.'} />,
  );
  expect(alone.match(/<p class="md-math-line">/g)).toHaveLength(1);
  expect(alone).toContain('<p>Share:</p>');
  const inSentence = renderToStaticMarkup(<Markdown text={'It costs $$x+1$$ in total.'} />);
  expect(inSentence).toContain('katex');
  expect(inSentence).not.toContain('md-math-line');
});

// Send giving way to Stop while running: studio-chat.test.tsx ("while an answer is being written").

test('only the arriving answer fades in, so the saved answer that replaces it does not blink', async () => {
  const css = await Bun.file(
    new URL('../src/candidates/studio/studio.css', import.meta.url),
  ).text();
  const animated = [
    ...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{[^{}]*animation:\s*st-fade/g),
  ].map((m) => (m[1] ?? '').trim());
  expect(animated).toEqual(['.ui-studio .st-agent.is-live']);
});

function luminance(hex: string) {
  const channels = (hex.slice(1).match(/../g) ?? []).map((value) => {
    const channel = parseInt(value, 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  if (channels.length !== 3) throw new Error(`Invalid colour: ${hex}`);
  return (channels[0] ?? 0) * 0.2126 + (channels[1] ?? 0) * 0.7152 + (channels[2] ?? 0) * 0.0722;
}

function tokenBlocks(css: string) {
  const block = (selector: string) => {
    const body = css.split(`${selector} {`)[1]?.split('}')[0];
    if (!body) throw new Error(`Missing token block: ${selector}`);
    const tokens: Record<string, string> = {};
    for (const match of body.matchAll(/--([\w-]+):\s*(#[a-f\d]{6})/g))
      if (match[1] && match[2]) tokens[match[1]] = match[2];
    return tokens;
  };
  return {
    light: block('.ui-studio'),
    systemDark: block(".ui-studio[data-theme='system']"),
    dark: block(".ui-studio[data-theme='dark']"),
  };
}

function contrast(foreground: string | undefined, background: string | undefined) {
  const first = luminance(foreground ?? '');
  const second = luminance(background ?? '');
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

const studioCss = () =>
  Bun.file(new URL('../src/candidates/studio/studio.css', import.meta.url)).text();

test('dark tokens are the same whether chosen by the switch or by the system', async () => {
  const { systemDark, dark } = tokenBlocks(await studioCss());
  expect(Object.keys(dark).length).toBeGreaterThan(10);
  expect(systemDark).toEqual(dark);
});

test('Inset text, small labels and filled buttons meet WCAG AA in both themes', async () => {
  const { light, dark } = tokenBlocks(await studioCss());
  for (const tokens of [light, dark]) {
    // Body text, secondary text and small grey labels on every surface they sit on.
    for (const foreground of ['text', 'text-2', 'muted', 'faint'])
      for (const background of ['card', 'win', 'hover-card', 'hover', 'active', 'bubble', 'code'])
        expect(contrast(tokens[foreground], tokens[background])).toBeGreaterThanOrEqual(4.5);
    // Coloured text: "needs you" (ember), done (green) and errors (red), on the page and their tints.
    for (const [foreground, tint] of [
      ['ember-text', 'ember-soft'],
      ['ok-text', 'ok-soft'],
      ['danger-text', 'danger-soft'],
    ] as const)
      for (const background of ['card', 'win', tint])
        expect(contrast(tokens[foreground], tokens[background])).toBeGreaterThanOrEqual(4.5);
    // Filled buttons: ink (Send, Approve once) and red (an armed Delete) carry text; the ember
    // Stop button only shows a square, so it needs 3:1 like other non-text shapes.
    expect(contrast(tokens['on-ink'], tokens.text)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens['on-ember'], tokens.ember)).toBeGreaterThanOrEqual(3);
    expect(contrast(tokens['on-danger'], tokens.danger)).toBeGreaterThanOrEqual(4.5);
    // The focus ring stands out from the sheet and the window (WCAG 1.4.11, 3:1).
    for (const background of ['card', 'win'])
      expect(contrast(tokens.ring, tokens[background])).toBeGreaterThanOrEqual(3);
  }
});

test('filled danger buttons use a token for their text, never a fixed white', async () => {
  expect(await studioCss()).not.toMatch(/color:\s*#fff\b/);
});
