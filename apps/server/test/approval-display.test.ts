import { expect, test } from 'bun:test';
import { approvalTextForYou, projectLive } from '../src/harness/projection.ts';

const id = 'c9f58619-1111-2222-3333-444444444444';
test('internal approval references become the card, including streamed text', () => {
  expect(approvalTextForYou(`Please approve request ${id}.`)).toBe(
    'Please approve the approval card.',
  );
  expect(approvalTextForYou('Could you approve it (request 2c80ae9f)?')).toBe(
    'Could you approve it (the approval card)?',
  );
  expect(approvalTextForYou('Could you approve it (request **2c80ae9f**)?')).toBe(
    'Could you approve it (the approval card)?',
  );
  expect(approvalTextForYou(`Please approve request \`${id}\`.`)).toBe(
    'Please approve the approval card.',
  );
  expect(approvalTextForYou('Please approve request c9f58619-111')).toBe(
    'Please approve the approval card',
  );
  expect(approvalTextForYou(`Approval ID: \`${id}\` needs you.`)).toBe(
    'the approval card needs you.',
  );
  const { live } = projectLive({
    'pi.live': { run: {}, generation: { message: { content: `Please approve request ${id}` } } },
  });
  expect(live.text).toBe('Please approve the approval card');
});
test('ordinary IDs and code output stay intact', () => {
  expect(approvalTextForYou(`The row ID is ${id}.`)).toBe(`The row ID is ${id}.`);
});
