import { expect, test } from 'bun:test';
import {
  APPROVAL_BUTTON_DELAY_MS,
  delayApprovalButtons,
} from '../src/candidates/studio/approval-delay.ts';

test('approval controls cannot activate during the first 500 ms and enable afterwards', async () => {
  let enabled = false;
  const start = performance.now();
  const cancel = delayApprovalButtons(() => {
    expect(performance.now() - start).toBeGreaterThanOrEqual(APPROVAL_BUTTON_DELAY_MS - 1);
    enabled = true;
  });
  expect(enabled).toBe(false);
  await Bun.sleep(100);
  expect(enabled).toBe(false);
  await Bun.sleep(APPROVAL_BUTTON_DELAY_MS);
  expect(enabled).toBe(true);
  cancel();
});

test('removing an approval cancels activation of its controls', async () => {
  let enabled = false;
  const cancel = delayApprovalButtons(() => (enabled = true));
  cancel();
  await Bun.sleep(APPROVAL_BUTTON_DELAY_MS + 20);
  expect(enabled).toBe(false);
});
