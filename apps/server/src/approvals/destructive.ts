/**
 * The Locked list's destructive-command entries (G2/G3; owner, 2026-11-12).
 *
 * Matched on the parsed command (shell-parse.ts), ignoring case. They aren't the protection: Alex
 * works as an ordinary user, so most of these fail anyway (layer 1). They give Alex a clear reason
 * before the command starts, and stop an obvious "delete everything" from wiping its folder copies.
 * A command that can't be parsed is let through.
 *
 * Not on the list (G4): deleting inside `/work/<Folder>` copies, `/tmp` or the home folder.
 */
import { posix } from 'node:path';
import { parseShell, programName, unwrap, type ShellCommand } from './shell-parse.ts';

export const REASONS = {
  wipe: "it would wipe your computer's system",
  disk: "it would erase your computer's disk",
  forkBomb: 'it would start programs without end and freeze your computer',
  kill: "it would stop your computer's core program",
  permissions: "it would break the permissions of your computer's system",
  shutdown: 'it would turn off your computer; the app pauses and wakes it for you',
  admin: "you don't have administrator rights, and don't need them",
  push: 'it would send files out of your computer',
} as const;

const SYSTEM_DIRS = new Set([
  'bin',
  'boot',
  'dev',
  'etc',
  'lib',
  'lib32',
  'lib64',
  'libx32',
  'opt',
  'proc',
  'root',
  'run',
  'sbin',
  'srv',
  'sys',
  'usr',
  'var',
]);
const HOME = /^(~|\$home|\$\{home\}|\/home\/alex)$/;
const DISK = /^\/dev\/(vd|sd|hd|nvme|xvd|mmcblk|loop|disk|mapper\/|dm-)/;

/**
 * True for `/`, `/*`, `/.`, a top-level system folder (`/usr`, `/usr/`, `/usr/*`, `/lib64`), and
 * the home folder itself (`~`, `$HOME`, `~/`, `~/*`), as written. `/work/Receipts` and `/tmp/x` aren't.
 */
export function isSystemTarget(raw: string, home = true): boolean {
  let p = raw.toLowerCase().trim();
  if (!p) return false;
  // `~/*`, `$HOME/.`, `/usr/*`: the folder itself.
  p = p.replace(/(\/(\*|\.))+\/?$/, '/');
  if (home && HOME.test(p.replace(/\/+$/, ''))) return true;
  if (!p.startsWith('/')) return false;
  const norm = posix.normalize(p);
  if (norm === '/' || norm === '/*') return true;
  const parts = norm.split('/').filter(Boolean);
  if (parts.length !== 1) return false;
  const top = parts[0] ?? '';
  return SYSTEM_DIRS.has(top) || /^lib/.test(top);
}

/** Splits `-rf` style flags; returns the flag letters and the operands (after `--` too). */
function argsOf(words: string[]): { flags: Set<string>; long: Set<string>; operands: string[] } {
  const flags = new Set<string>();
  const long = new Set<string>();
  const operands: string[] = [];
  let ended = false;
  for (const w of words) {
    if (!ended && w === '--') ended = true;
    else if (!ended && w.startsWith('--')) long.add(w.toLowerCase().split('=')[0] ?? w);
    else if (!ended && w.startsWith('-') && w.length > 1) for (const c of w.slice(1)) flags.add(c);
    else operands.push(w);
  }
  return { flags, long, operands };
}

function commandReason(cmd: ShellCommand): string | undefined {
  for (const target of cmd.writes) if (DISK.test(target.toLowerCase())) return REASONS.disk;
  const words = unwrap(cmd.words);
  if (words.length === 0) return undefined;
  const prog = programName(words[0] ?? '');
  const rest = words.slice(1);
  const lower = rest.map((w) => w.toLowerCase());
  switch (prog) {
    case 'sudo':
    case 'su':
    case 'doas':
      return REASONS.admin;
    case 'rm': {
      const { flags, long, operands } = argsOf(rest);
      if (long.has('--no-preserve-root')) return REASONS.wipe;
      const recursive = flags.has('r') || flags.has('R') || long.has('--recursive');
      if (recursive && operands.some((o) => isSystemTarget(o))) return REASONS.wipe;
      return undefined;
    }
    case 'find': {
      const deletes =
        lower.includes('-delete') ||
        (lower.includes('-exec') && lower.some((w) => programName(w) === 'rm'));
      // The start folders come first, after `-H`/`-L`/`-P`, and before the first test.
      const args = rest.filter((w, i) => i > 0 || !/^-[HLP]$/.test(w));
      const end = args.findIndex((w) => /^[-(!]/.test(w));
      const paths = end === -1 ? args : args.slice(0, end);
      if (deletes && paths.some((p) => isSystemTarget(p))) return REASONS.wipe;
      return undefined;
    }
    case 'wipefs':
    case 'fdisk':
    case 'sfdisk':
    case 'cfdisk':
    case 'parted':
    case 'mkswap':
      return REASONS.disk;
    case 'dd':
      return lower.some((w) => w.startsWith('of=') && DISK.test(w.slice(3)))
        ? REASONS.disk
        : undefined;
    case 'tee':
    case 'shred':
    case 'blkdiscard':
      return lower.some((w) => DISK.test(w)) ? REASONS.disk : undefined;
    case 'kill': {
      // `kill -9 1`, `kill -s KILL -1`, `kill -- -1`. The first `-N` is a signal, not a process.
      let i = 0;
      if (rest[0] === '-s' || rest[0] === '-n') i = 2;
      else if (rest[0]?.startsWith('-') && rest[0] !== '--' && !/^-l|^-L/.test(rest[0])) i = 1;
      if (rest[i] === '--') i++;
      return rest.slice(i).some((w) => w === '1' || w === '-1') ? REASONS.kill : undefined;
    }
    case 'pkill':
    case 'killall': {
      const { operands } = argsOf(rest);
      return operands.some((w) => /^(init|systemd|1)$/i.test(w)) ? REASONS.kill : undefined;
    }
    case 'chmod':
    case 'chown':
    case 'chgrp': {
      const { flags, long, operands } = argsOf(rest);
      if (!(flags.has('R') || long.has('--recursive'))) return undefined;
      // The first operand is the mode or owner; the rest are files.
      return operands.slice(1).some((o) => isSystemTarget(o, false))
        ? REASONS.permissions
        : undefined;
    }
    case 'shutdown':
    case 'reboot':
    case 'halt':
    case 'poweroff':
      return REASONS.shutdown;
    case 'init':
    case 'telinit':
      return /^[06]$/.test(rest[0] ?? '') ? REASONS.shutdown : undefined;
    case 'systemctl':
      return lower.some((w) => /^(poweroff|reboot|halt|kexec)$/.test(w))
        ? REASONS.shutdown
        : undefined;
    case 'git': {
      // Skip git's own options (`-C dir`, `-c k=v`, `--git-dir=…`) to find the subcommand.
      let i = 0;
      while (i < rest.length && rest[i]?.startsWith('-'))
        i += /^-[Cc]$/.test(rest[i] ?? '') ? 2 : 1;
      return lower[i] === 'push' ? REASONS.push : undefined;
    }
  }
  if (/^mkfs(\.|$)/.test(prog) || /^mke2fs$|^mkdosfs$/.test(prog)) return REASONS.disk;
  return undefined;
}

/**
 * Why a `bash` command is on the Locked list's destructive entries, or `undefined`. Each command in
 * a sequence, pipeline, `$(…)`, function body and literal `bash -c`/`eval` string is checked.
 */
export function destructiveReason(command: string): string | undefined {
  const parsed = parseShell(command);
  if (!parsed) return undefined; // can't be read: let it through
  // A function that calls itself twice, in the background or through a pipe: a fork bomb.
  for (const fn of parsed.functions) {
    const calls = fn.body.commands.filter((c) => c.words[0] === fn.name).length;
    if (fn.forks && calls >= 2) return REASONS.forkBomb;
  }
  for (const cmd of parsed.commands) {
    const reason = commandReason(cmd);
    if (reason) return reason;
  }
  return undefined;
}
