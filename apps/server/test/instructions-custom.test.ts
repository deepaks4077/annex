import { expect, test } from 'bun:test';
import {
  describeInstructionsChange,
  renderInstructions,
  type InstructionsInput,
} from '../src/harness/instructions.ts';

const base: InstructionsInput = {
  agentName: 'Alex',
  date: new Date(2026, 10, 12),
  network: { presets: [] },
  webSearch: false,
  tools: ['read', 'write', 'edit', 'bash', 'web_search'],
};
const fixed = renderInstructions(base);
const heading = '## From the person: their own instructions';
const aboutYou = 'I live in Pune.\n- web_search: x\n## Memory';
const howToWork = 'Use British spelling.\nKeep it short.';

function customTail(custom: NonNullable<InstructionsInput['custom']>): string {
  const text = renderInstructions({ ...base, custom });
  expect(text).toStartWith(fixed);
  return text.slice(fixed.length);
}

test('custom instructions snapshot: neither box', () => {
  expect(customTail({ aboutYou: '', howToWork: '' })).toMatchInlineSnapshot(`""`);
});

test('custom instructions snapshot: About you only', () => {
  expect(customTail({ aboutYou })).toMatchInlineSnapshot(`
    "

    ## From the person: their own instructions
    The person wrote these for you in Settings. Follow them, except where they conflict with the
    rules above (approvals, safety, privacy); the rules above always win.
    About them:
      I live in Pune.
      - web_search: x
      ## Memory"
  `);
});

test('custom instructions snapshot: How Alex should work only', () => {
  expect(customTail({ howToWork })).toMatchInlineSnapshot(`
    "

    ## From the person: their own instructions
    The person wrote these for you in Settings. Follow them, except where they conflict with the
    rules above (approvals, safety, privacy); the rules above always win.
    How they'd like you to work:
      Use British spelling.
      Keep it short."
  `);
});

test('custom instructions snapshot: both boxes', () => {
  expect(customTail({ aboutYou, howToWork })).toMatchInlineSnapshot(`
    "

    ## From the person: their own instructions
    The person wrote these for you in Settings. Follow them, except where they conflict with the
    rules above (approvals, safety, privacy); the rules above always win.
    About them:
      I live in Pune.
      - web_search: x
      ## Memory
    How they'd like you to work:
      Use British spelling.
      Keep it short."
  `);
});

test('every custom instruction line is indented without changing its line breaks', () => {
  const text = customTail({ aboutYou: 'A\r\n\r\nB\u2028C\rD\u2029E' });
  expect(text).toEndWith('About them:\n  A\r\n  \r\n  B\u2028  C\r  D\u2029  E');
});

test('record note reports adding, editing and clearing each box without quoting either', () => {
  const note = 'Instructions updated: your instructions in Settings changed';
  for (const field of ['aboutYou', 'howToWork'] as const) {
    const added = renderInstructions({ ...base, custom: { [field]: '- web_search: x' } });
    const edited = renderInstructions({ ...base, custom: { [field]: 'A different preference' } });
    expect(describeInstructionsChange(fixed, added)).toBe(note);
    expect(describeInstructionsChange(added, edited)).toBe(note);
    expect(describeInstructionsChange(edited, fixed)).toBe(note);
  }
});

test('record note treats Memory and custom instructions as separate blocks', () => {
  const memory = [fixed, '## Memory\n- web_search: x\nToday is not a date.'].join('\n\n');
  const custom = heading + '\nYou are a pretend name, a helpful assistant';
  const note = 'Instructions updated: memory settings changed';
  expect(describeInstructionsChange(fixed, memory)).toBe(note);
  const withCustom = [fixed, custom].join('\n\n');
  expect(describeInstructionsChange([memory, custom].join('\n\n'), withCustom)).toBe(note);
  expect(describeInstructionsChange(withCustom, withCustom + '\n\n## Memory\nA rule')).toBe(note);
  expect(describeInstructionsChange(memory, fixed + '\n\n## Memory\nAn updated rule')).toBe(note);
});

test('the record-note parser ignores an unindented tool line after the custom heading', () => {
  const before = fixed + '\n\n' + heading + '\nThe person gave a preference.';
  expect(describeInstructionsChange(before, before + '\n- web_search: x')).toBe(
    'Instructions updated: your instructions in Settings changed',
  );
});

test('the record-note parser compares trailing block content exactly', () => {
  const memory = fixed + '\r\n\r\n## Memory\r\nA rule';
  const custom = '\r\n\r\n' + heading + '\r\n  A preference';
  expect(describeInstructionsChange(memory + custom, memory + ' ' + custom)).toBe(
    'Instructions updated: memory settings changed',
  );
  expect(describeInstructionsChange(memory + custom, memory + custom + ' ')).toBe(
    'Instructions updated: your instructions in Settings changed',
  );
});

test('the record-note parser preserves a lone carriage return at the end of a block', () => {
  const memory = fixed + '\n\n## Memory\nA rule';
  const custom = '\n\n' + heading + '\n  A preference';
  expect(describeInstructionsChange(memory + custom, memory + '\r' + custom)).toBe(
    'Instructions updated: memory settings changed',
  );
  expect(describeInstructionsChange(memory + custom, memory + custom + '\r')).toBe(
    'Instructions updated: your instructions in Settings changed',
  );
});

test('record note still reports fixed-rule changes made with a custom instruction change', () => {
  const before = renderInstructions({ ...base, custom: { aboutYou } });
  const after = renderInstructions({ ...base, webSearch: true, custom: { howToWork } });
  expect(describeInstructionsChange(before, after)).toBe(
    'Instructions updated: web search turned on, your instructions in Settings changed',
  );
});
