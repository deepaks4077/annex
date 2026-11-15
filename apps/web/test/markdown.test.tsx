import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { answerPlainText, normalizeMathDelimiters } from '@alexagent/protocol';
import { Markdown } from '../src/shared/Markdown.tsx';

const render = (text: string, live = false) =>
  renderToStaticMarkup(<Markdown text={text} live={live} />);
const ownerMath = String.raw`$$S(n)=\sum_{k=1}^{n}\frac{1}{\sqrt{k}+\sqrt{k+1}+\sqrt{k+2}}$$`;
const ownerTable = '| n | S(n) (approx.) |\n|---|---|\n| 3 | 0.603054 |';

describe('answer formatting', () => {
  test('previews retain intraword underscores and remove emphasis', () => {
    expect(
      answerPlainText('Saved **lighthouse_keeper_story.md** with _care_ and __attention__.'),
    ).toBe('Saved lighthouse_keeper_story.md with care and attention.');
    expect(answerPlainText('`lighthouse_keeper_story.md` and snake_case and _a_.')).toBe(
      'lighthouse_keeper_story.md and snake_case and a.',
    );
  });
  test.each([
    '$5 and $10',
    '$5-$10',
    'costs $3.50, not $4',
    'US$ 20',
    '| Item | Price |\n|---|---|\n| Apples | $5 |\n| Pears | $10 |',
  ])('money stays money: %s', (source) => {
    const html = render(source);
    expect(html).not.toContain('class="katex');
    expect(html).toContain('$');
  });
  test.each([
    'Inline $$x^2$$ here',
    '$$\nx^2\n$$',
    String.raw`Inline \(x^2\) here`,
    String.raw`\[x^2\]`,
    ownerMath,
  ])('maths renders: %s', (source) => {
    expect(render(source)).toContain('class="katex"');
  });
  test('owner table renders with a local scroll box', () => {
    const html = render(ownerTable);
    expect(html).toContain('class="md-table"');
    expect(html).toContain('<th');
    expect(html).toContain('<td');
    expect(html).toContain('0.603054');
  });
  test('broken, huge and recursive maths degrade to source', () => {
    for (const source of [String.raw`$$\frac{a$$`, String.raw`$$\def\a{\a}\a$$`]) {
      const html = render(source);
      expect(html).toContain('katex-error');
      expect(html).not.toContain('class="katex"');
    }
    const huge = 'x+'.repeat(5000);
    expect(render(`$$${huge}$$`)).toContain('md-math-source');
  });
  test('code spans, fenced blocks, indented code and unfinished code stay literal', () => {
    for (const source of [
      'code `\\(x\\) $$y$$`',
      '```math\n\\(x\\) $$y$$\n```',
      '~~~\n\\[x\\]\n~~~',
      '    \\(x\\) $$y$$',
      '> ```\n> \\(x\\)\n> ```',
    ]) {
      expect(normalizeMathDelimiters(source)).toBe(source);
      expect(render(source)).not.toContain('class="katex"');
    }
    expect(normalizeMathDelimiters('`\\(x\\) $$y$$')).toBe('`\\(x\\) $$y$$');
    expect(render('`\\(x\\) $$y$$', true)).not.toContain('class="katex"');
    expect(normalizeMathDelimiters('``a ` \\(x\\)`` and \\(y\\)')).toBe(
      '``a ` \\(x\\)`` and $$y$$',
    );
  });
  test('scripted chunks complete a table and open math, then settle', () => {
    const chunks = ['| n | S(n) |\n|---|---|\n| 3 | 0.', '603054 |\n\n$$\nx^2', '\n$$'];
    let source = '';
    for (const chunk of chunks) {
      source += chunk;
      const html = render(source, true);
      expect(html).toContain('<table>');
      expect(html).not.toContain('|---|');
      expect(html).not.toContain('$$');
    }
    const settled = (html: string) => html.replace(' disabled=""', '').replace(/>\s+</g, '><');
    expect(settled(render(source, true))).toBe(settled(render(source)));
  });
});

describe('UI13 untrusted answers', () => {
  const corpus = [
    '<script>alert(1)</script>',
    '<img src="https://evil.test/pixel" onerror="alert(1)">',
    '<div onclick="alert(1)"><iframe src="https://evil.test"></iframe></div>',
    '<style>body{display:none}</style>',
    '<svg onload="alert(1)"><a href="javascript:alert(1)">x</a></svg>',
    '<form action="https://evil.test"><input autofocus onfocus="alert(1)"></form>',
    '[bad](javascript:alert%281%29)',
    '[bad](data:text/html;base64,PHNjcmlwdD4=)',
    '[bad](vbscript:evil)',
    '[bad](file:///tmp/secret)',
    '[bad](tel:123)',
    String.raw`$$\href{javascript:alert(1)}{click}$$`,
    String.raw`$$\url{https://evil.test}$$`,
    String.raw`$$\htmlClass{evil}{x}$$`,
    String.raw`$$\includegraphics{https://evil.test/pixel}$$`,
  ];
  test.each(corpus)('cannot execute or load: %s', (source) => {
    for (const live of [false, true]) {
      const html = render(source, live);
      expect(html).not.toMatch(/<(script|style|iframe|img|svg|form|input)\b/i);
      expect(html).not.toMatch(
        /\s(?:href|src)="(?:javascript:|data:|file:|tel:|vbscript:|https:\/\/evil)/i,
      );
      expect(html).not.toMatch(/\son(?:error|click|load|focus)=/i);
      expect(html).not.toContain('class="evil"');
    }
  });
  test('images never fetch, including data and relative images', () => {
    for (const url of ['https://evil.test/pixel', 'data:image/png;base64,AAAA', '/api/pixel']) {
      const html = render(`![receipt](${url})`);
      expect(html).not.toContain('<img');
      expect(html).toContain('[image: receipt]');
    }
  });
  test.each(['https://example.com/path', 'http://example.com/path', 'mailto:test@example.com'])(
    'safe link shows its address: %s',
    (url) => {
      const html = render(`[address](${url})`);
      expect(html).toContain(`title="${url}"`);
      expect(html).toContain('target="_blank"');
      expect(html).toContain('rel="noopener noreferrer"');
    },
  );
});

test('preview removes formatting and equations while retaining prices and code text', () => {
  expect(
    answerPlainText(
      '# **Total**\n\n[Receipt](https://example.com) costs $5 and $10. $$x^2$$ \\(y\\) \\[z\\]',
    ),
  ).toBe('Total Receipt costs $5 and $10. [maths] [maths] [maths]');
  expect(answerPlainText(ownerMath + '\n\n' + ownerTable)).toBe(
    '[maths] n S(n) (approx.) 3 0.603054',
  );
  expect(answerPlainText('`$$literal$$` and $$unfinished')).toBe('$$literal$$ and [maths]');
  expect(answerPlainText('- [x] **done**\n> ~~quote~~\n```ts\nconst x = 1;\n```')).toBe(
    'done quote const x = 1;',
  );
});
