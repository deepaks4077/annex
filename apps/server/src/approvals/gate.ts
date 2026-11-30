/**
 * The permission check every tool call passes before it runs (`PermissionGate`, D-HA2).
 *
 * The app uses the ApprovalService (approvals/service.ts). `allowEverything` is kept only for tests
 * that exercise the ToolRunner without approvals. `AllowedCall` tickets are created only in approvals/.
 */
import type { RunsIn } from '../tools/types.ts';

declare const allowedBrand: unique symbol;
/** Proof that a call passed the permission check. Only code in approvals/ creates one (D-TR1). */
export type AllowedCall = {
  readonly conversationId: string;
  readonly toolCallId: string;
  readonly tool: string;
  readonly args: unknown;
  /** Set when the call was allowed by your approval (which it has now used up). */
  readonly approvalId?: string;
  /** Set when ApprovalService handed the person's OK for this call to Memory. */
  readonly handedTo?: 'memory';
  readonly [allowedBrand]: true;
};

export type PermissionRequest = {
  conversationId: string;
  toolCallId: string;
  tool: string;
  args: unknown;
  runsIn: RunsIn;
};

export type PermissionDecision =
  { kind: 'allow'; ticket: AllowedCall } | { kind: 'block'; message: string };

/**
 * Must be safe to ask again for the same call: after a crash while the check is waiting, Pi asks again
 * (D-HA2). See D-HA2 for the approval case.
 */
export interface PermissionGate {
  check(request: PermissionRequest): Promise<PermissionDecision>;
}

const handedToMemory = new WeakSet<AllowedCall>();

export const isHandedToMemory = (ticket: AllowedCall): boolean => handedToMemory.has(ticket);

/** Only for code in approvals/. */
export function issueTicket(
  r: PermissionRequest,
  { approvalId, handedTo }: { approvalId?: string; handedTo?: 'memory' } = {},
): AllowedCall {
  const ticket = Object.freeze({
    conversationId: r.conversationId,
    toolCallId: r.toolCallId,
    tool: r.tool,
    args: r.args,
    ...(approvalId ? { approvalId } : {}),
    ...(handedTo ? { handedTo } : {}),
  }) as AllowedCall;
  if (handedTo === 'memory') handedToMemory.add(ticket);
  return ticket;
}

/**
 * Test stand-in: allows everything. Never used by the app since build step 2.
 */
export const allowEverything: PermissionGate = {
  check: (request) => Promise.resolve({ kind: 'allow', ticket: issueTicket(request) }),
};
