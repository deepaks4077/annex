import { createContext, useContext, useState, type ComponentProps } from 'react';
import { normalizeMathDelimiters } from '@alexagent/protocol';
import { createMathPlugin } from '@streamdown/math';
import {
  Streamdown,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  type Components,
  type StreamdownProps,
} from 'streamdown';
import 'katex/dist/katex.min.css';

const math = createMathPlugin({ singleDollarTextMath: false, errorColor: 'var(--md-muted)' });
const harden = defaultRehypePlugins.harden;
const sanitize = defaultRehypePlugins.sanitize;
if (!Array.isArray(harden)) throw new Error('Expected Streamdown harden plugin tuple');
if (!sanitize) throw new Error('Expected Streamdown sanitize plugin');
// Replaces the entire default list: raw HTML is deliberately absent. Math is appended
// AFTER sanitizing by Streamdown's math plugin, with KaTeX's default trust:false/maxExpand:1000.
const rehypePlugins: NonNullable<StreamdownProps['rehypePlugins']> = [
  sanitize,
  [
    harden[0],
    {
      allowedProtocols: ['http', 'https', 'mailto'],
      allowedLinkPrefixes: ['*'],
      allowedImagePrefixes: [],
      allowDataImages: false,
      blockedImageClass: 'md-image',
    },
  ],
];
// Bound layout work before KaTeX; its default maxExpand also refuses recursive macros.
function limitMath() {
  type Node = {
    type: string;
    tagName?: string;
    value?: string;
    properties?: Record<string, unknown>;
    children?: Node[];
  };
  function visit(node: Node) {
    const classes = node.properties?.className;
    if (node.tagName === 'code' && Array.isArray(classes)) {
      if (classes.includes('language-math')) {
        const source = node.children?.map((n) => n.value ?? '').join('') ?? '';
        if (source.length > 8192) {
          node.tagName = 'span';
          node.properties = { className: ['md-math-source'] };
          node.children = [{ type: 'text', value: source }];
        }
      }
    }
    node.children?.forEach(visit);
  }
  return (tree: unknown) => visit(tree as Node);
}
rehypePlugins.push(limitMath);
const plugins = { math };

function answerSyntax() {
  type Node = { type: string; lang?: string; children?: Node[] };
  function visit(node: Node) {
    // Streamdown escapes HTML into text when raw is absent. Remove HTML nodes first
    // to preserve our skipHtml behavior rather than displaying escaped tags.
    if (node.children) node.children = node.children.filter((child) => child.type !== 'html');
    if (node.type === 'code' && node.lang === 'math') node.lang = 'text';
    node.children?.forEach(visit);
  }
  return (tree: unknown) => visit(tree as Node);
}
const remarkPlugins = [...Object.values(defaultRemarkPlugins), answerSyntax];

type TableNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: { className?: unknown };
  children?: TableNode[];
};
function cellText(node: TableNode | undefined): string {
  return node?.value ?? node?.children?.map(cellText).join('') ?? '';
}
const elements = (node: TableNode | undefined, tag?: string) =>
  (node?.children ?? []).filter((c) => c.type === 'element' && (!tag || c.tagName === tag));
/** A number, amount or percentage: "7", "$2.00", "-1,200.5", "56.7%", "12 USD". */
const NUMBER = /^[+−-]?[$€£¥]?\s*\d[\d,.\s]*(?:%|[a-z]{3})?$/i;

/**
 * The header and body cells of columns whose filled body cells are all numbers, so the
 * whole column (header included) can be right-aligned. Only adds a styling class: the
 * sanitized tree is still rendered as React text and elements.
 */
function numericCells(table: TableNode | undefined): ReadonlySet<TableNode> {
  const sections = elements(table);
  const rowsOf = (tag: string) =>
    sections.filter((s) => s.tagName === tag).flatMap((s) => elements(s, 'tr'));
  const head = rowsOf('thead').map((row) => elements(row));
  const body = rowsOf('tbody').map((row) => elements(row));
  const cells = new Set<TableNode>();
  const columns = Math.max(0, ...body.map((row) => row.length));
  for (let column = 0; column < columns; column++) {
    const filled = body.map((row) => row[column]).filter((cell) => cellText(cell).trim());
    if (!filled.length || !filled.every((cell) => NUMBER.test(cellText(cell).trim()))) continue;
    for (const row of [...head, ...body]) {
      const cell = row[column];
      if (cell) cells.add(cell);
    }
  }
  return cells;
}
/** A paragraph that is one formula and nothing else ($$…$$ written on one line). */
function onlyMath(paragraph: TableNode | undefined): boolean {
  const parts = (paragraph?.children ?? []).filter((c) => c.type !== 'text' || c.value?.trim());
  const classes = parts.length === 1 ? parts[0]?.properties?.className : undefined;
  return Array.isArray(classes) && classes.includes('katex');
}
const NumericCells = createContext<ReadonlySet<unknown>>(new Set());
function Cell({
  tag: Tag,
  node,
  ...props
}: ComponentProps<'td'> & { tag: 'td' | 'th'; node?: unknown }) {
  const numeric = useContext(NumericCells).has(node);
  return <Tag {...props} className={numeric ? 'md-number' : undefined} />;
}

const components: Components = {
  a: ({ href, children }) => (
    <a href={href} title={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
  img: ({ alt }) => <span className="md-image">[image: {alt || 'untitled'}]</span>,
  // Harden replaces disallowed images before React components run. Keep our placeholder,
  // and pass through KaTeX's generated spans (including its DOM style props).
  span: ({ node: _node, className, children, ...props }) => (
    <span {...props} className={className}>
      {className === 'md-image' && typeof children === 'string'
        ? children.replace(/^\[Image blocked: (.*)\]$/, '[image: $1]')
        : children}
    </span>
  ),
  table: ({ node, children }) => (
    <div className="md-table" tabIndex={0} role="region" aria-label="Table">
      <NumericCells.Provider value={numericCells(node)}>
        <table>{children}</table>
      </NumericCells.Provider>
    </div>
  ),
  th: (props) => <Cell tag="th" {...props} />,
  td: (props) => <Cell tag="td" {...props} />,
  // A formula on its own line is centred like display maths.
  p: ({ node, children }) => (
    <p className={onlyMath(node) ? 'md-math-line' : undefined}>{children}</p>
  ),
  pre: ({ children }) => <pre>{children}</pre>,
  code: ({ children, className }) => <code className={className}>{children}</code>,
  strong: ({ children }) => <strong>{children}</strong>,
};

export function Markdown({
  text,
  live = false,
  modelName,
}: {
  text: string;
  live?: boolean;
  modelName?: string;
}) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }
  return (
    <div className="md">
      <Streamdown
        components={components}
        skipHtml
        rehypePlugins={rehypePlugins}
        remarkPlugins={remarkPlugins}
        plugins={plugins}
        mode={live ? 'streaming' : 'static'}
        isAnimating={live}
        controls={false}
        linkSafety={{ enabled: false }}
      >
        {normalizeMathDelimiters(text)}
      </Streamdown>
      <button className="md-copy" type="button" onClick={() => void copy()} disabled={live}>
        {copyState === 'copied' ? 'Copied' : 'Copy'}
      </button>
      {!live && modelName && <span className="md-model">{modelName}</span>}
      <span className="visually-hidden" role="status">
        {copyState === 'failed'
          ? 'Could not copy. Try again.'
          : copyState === 'copied'
            ? 'Answer copied'
            : ''}
      </span>
    </div>
  );
}
