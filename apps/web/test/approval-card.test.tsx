import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Approval } from '@alexagent/protocol';
import { ApprovalCard } from '../src/candidates/studio/ApprovalCard.tsx';

const approval: Approval = {
  id: 'approval',
  conversationId: 'conversation',
  tool: 'bash',
  command: '<img src=x onerror=alert(1)> **rm** -rf /work/tmp\nsecond line',
  folder: '/work/<b>Receipts</b>',
  status: 'pending',
  createdAt: '2026-11-12T00:00:00Z',
};

test('a new approval card renders with every button disabled (chat-ui.md §12, 500 ms)', () => {
  const html = renderToStaticMarkup(<ApprovalCard approval={approval} agentName="Robin" />);
  const buttons = html.match(/<button[^>]*>/g) ?? [];
  expect(buttons.length).toBeGreaterThanOrEqual(2);
  for (const button of buttons) expect(button).toContain('disabled');
  expect(html).toContain('Approve once');
  expect(html).toContain('Decline…');
});

test('the command and folder are shown exactly, as text, with the agent name', () => {
  const html = renderToStaticMarkup(<ApprovalCard approval={approval} agentName="Robin" />);
  expect(html).toContain('Robin wants to run a command');
  expect(html).toContain('Robin&#x27;s computer');
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; **rm** -rf /work/tmp\nsecond line');
  expect(html).toContain('/work/&lt;b&gt;Receipts&lt;/b&gt;');
  expect(html).not.toContain('<img');
  expect(html).not.toContain('<strong>');
});
