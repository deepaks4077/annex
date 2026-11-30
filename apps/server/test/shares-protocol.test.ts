import { expect, test } from 'bun:test';
import { Message, SendMessageRequest } from '@alexagent/protocol';

test('send allows empty text with up to ten shares', () => {
  const base = { requestId: crypto.randomUUID(), content: '  ' };
  const shares = Array.from({ length: 10 }, (_, i) => ({ path: `/files/${i}` }));
  expect(SendMessageRequest.parse({ ...base, shares })).toEqual({ ...base, content: '', shares });
  expect(SendMessageRequest.safeParse(base).success).toBe(false);
  expect(SendMessageRequest.safeParse({ ...base, shares: [] }).success).toBe(false);
  expect(SendMessageRequest.safeParse({ ...base, shares: [...shares, shares[0]] }).success).toBe(
    false,
  );
});

test('a saved chip carries a name and kind and drops other properties', () => {
  expect(
    Message.parse({
      id: 'item',
      role: 'user',
      text: '',
      createdAt: 1,
      status: 'done',
      shares: [{ name: 'Receipts', kind: 'folder', path: '/files/Receipts' }],
    }).shares,
  ).toEqual([{ name: 'Receipts', kind: 'folder' }]);
});
