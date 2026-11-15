/** "Agent (D19)": the one function that maps conversation states to agent activity. */
import { expect, test } from 'bun:test';
import { agentActivity } from '../src/conversations/activity.ts';

test('agentActivity passes one conversation through, and picks the most active of several', () => {
  expect(agentActivity([{ working: true, awaitingUser: false }])).toBe('active');
  expect(agentActivity([{ working: false, awaitingUser: true }])).toBe('awaiting-user');
  expect(agentActivity([{ working: false, awaitingUser: false }])).toBe('idle');
  expect(agentActivity([{ working: false, awaitingUser: false, finished: true }])).toBe('finished');
  expect(
    agentActivity([
      { working: false, awaitingUser: false, finished: true },
      { working: false, awaitingUser: true },
      { working: true, awaitingUser: false },
    ]),
  ).toBe('active');
  expect(
    agentActivity([
      { working: false, awaitingUser: false },
      { working: false, awaitingUser: true },
    ]),
  ).toBe('awaiting-user');
});
