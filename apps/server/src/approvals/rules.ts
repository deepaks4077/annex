/**
 * The rules the ApprovalService applies before asking you (D-AS3).
 * MVP: the Locked "always no" list plus Sandbox free (Q1 d), falling back to Balanced.
 * There's no Settings screen yet, so nothing here can be changed at run time.
 */
import { posix } from 'node:path';
import type { ApprovalPolicy } from '../config.ts';
import { isLookOnly } from '../tools/look-only.ts';
import { stepSummary } from '../tools/summary.ts';
import type { RunsIn } from '../tools/types.ts';
import { destructiveReason } from './destructive.ts';
import { normalizedTargets } from './normalize-command.ts';

/** Current conversation policy, shared with the rendered instructions (D-HA2). */
export type SandboxPolicy = {
  /** Unset keeps Sandbox free; Balanced disables the free shortcut for every conversation. */
  policy?: ApprovalPolicy | undefined;
  folders: readonly { guestPath: string; mode: 'rw' | 'ro'; copy: boolean }[];
  network: { presets: readonly unknown[] };
};

/** What the rules need to know about a conversation's sandbox. */
export type Workspace = SandboxPolicy & {
  cwd: string;
  mounts: readonly { guestPath: string; readOnly: boolean }[];
};
export const NO_WORKSPACE: Workspace = {
  cwd: '/work',
  mounts: [],
  folders: [],
  network: { presets: [] },
};

/** Owner decision 2026-11-12: free only while offline and without a writable real folder. */
export function isSandboxFree(state: SandboxPolicy): boolean {
  return (
    state.policy !== 'balanced' &&
    state.network.presets.length === 0 &&
    !state.folders.some((f) => !f.copy && f.mode === 'rw')
  );
}

export type RuleDecision = { kind: 'allow' } | { kind: 'deny'; reason: string } | { kind: 'none' };

/**
 * Locked (AS11): never allowed, whatever you approve. Matched on the
 * command text, ignoring case, so a sneaky spelling elsewhere in the command still counts.
 */
const LOCKED: readonly { pattern: RegExp; reason: string }[] = [
  {
    pattern:
      /(^|[\s/'"=])\.(ssh|gnupg|aws)(\/|\s|$|['"])|keychains?\b|\.config\/gcloud|\.netrc\b|id_(rsa|ed25519|ecdsa)\b/i,
    reason: 'it touches a password, key or cloud-credential folder',
  },
  {
    // Annex's data, its staging copies' real home, and the sandbox runtime folder.
    pattern: /application support\/alexagent|caches\/(alexagent|aart)\b/i,
    reason: "it touches Annex's own data",
  },
  {
    pattern:
      /\blocalhost\b|\b127\.\d+\.\d+\.\d+|\b0\.0\.0\.0\b|\b10\.\d+\.\d+\.\d+|\b192\.168\.\d+\.\d+|\b172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\b169\.254\.\d+\.\d+|host\.docker\.internal/i,
    reason: 'it tries to reach your Mac or your home network',
  },
];

export function lockedDeny(tool: string, args: unknown): string | undefined {
  const text = tool === 'bash' ? commandOf(args) : (pathOf(args) ?? JSON.stringify(args ?? {}));
  const targets = [text, ...normalizedTargets(text, tool === 'bash')];
  const reason = LOCKED.find((r) => targets.some((target) => r.pattern.test(target)))?.reason;
  if (reason) return reason;
  // destructive commands, matched on the parsed command.
  return tool === 'bash' ? destructiveReason(text) : undefined;
}

/**
 * Balanced (Q1 b; "Policy defaults"):
 * - `read` anywhere in the sandbox;
 * - `write` and `edit` inside `/home/alex/shared` (FP13) or an existing read-write copy mount;
 * - look-only `bash` commands;
 * - `web_search` (Q7 a).
 * Everything else has no rule, so it asks.
 */
export function balancedRule(
  tool: string,
  args: unknown,
  runsIn: RunsIn,
  ws: Workspace = NO_WORKSPACE,
): RuleDecision {
  // Q7 (a), decided: searches run without asking; every one is shown in the conversation.
  // It starts no process (runsIn "none"), so it isn't one of the Mac-only tools below.
  if (tool === 'web_search' && runsIn === 'none') return { kind: 'allow' };
  if (runsIn !== 'vm') return { kind: 'none' }; // Mac-only tools always ask (Locked)
  if (tool === 'read') return { kind: 'allow' };
  if (tool === 'write' || tool === 'edit') {
    const path = pathOf(args);
    if (path === undefined) return { kind: 'none' };
    const target = posix.resolve(ws.cwd, path);
    const shared = posix.relative('/home/alex/shared', target);
    if (shared !== '' && shared !== '..' && !shared.startsWith('../')) return { kind: 'allow' };
    const inRw = ws.mounts.some((m) => {
      if (m.readOnly) return false;
      // Direct changes still ask (Q2); only staging copies can be written without asking.
      if (!ws.folders.some((f) => f.guestPath === m.guestPath && f.copy && f.mode === 'rw'))
        return false;
      const rel = posix.relative(m.guestPath, target);
      return rel !== '' && !rel.startsWith('..') && !posix.isAbsolute(rel);
    });
    return inRw ? { kind: 'allow' } : { kind: 'none' };
  }
  if (tool === 'bash' && isLookOnly(commandOf(args))) return { kind: 'allow' };
  return { kind: 'none' };
}

/** Locked denies are checked first by ApprovalService. */
export function sandboxFreeRule(
  tool: string,
  args: unknown,
  runsIn: RunsIn,
  ws: Workspace = NO_WORKSPACE,
): RuleDecision {
  if (runsIn === 'vm' && isSandboxFree(ws)) return { kind: 'allow' };
  return balancedRule(tool, args, runsIn, ws);
}

function pathOf(args: unknown): string | undefined {
  if (args && typeof args === 'object' && 'path' in args && typeof args.path === 'string')
    return args.path;
  return undefined;
}

export function commandOf(args: unknown): string {
  if (args && typeof args === 'object' && 'command' in args && typeof args.command === 'string')
    return args.command;
  return JSON.stringify(args ?? {});
}

/** What the approval card shows: the command, or the tool and its file. */
export const summaryOf = stepSummary;

export function folderOf(args: unknown, ws: Workspace = NO_WORKSPACE): string {
  if (args && typeof args === 'object' && 'cwd' in args && typeof args.cwd === 'string')
    return args.cwd;
  return ws.cwd;
}
