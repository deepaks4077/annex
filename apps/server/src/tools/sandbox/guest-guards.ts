/**
 * Guards inside the agent's computer (G1 and G6; owner, 2026-11-12).
 *
 * - **An ordinary user (G1).** The agent's commands run as `alex`, never as root. System folders are
 *   root-owned, so they are read-only to it; it writes in `/work/*`, `/home/alex`, `/tmp` and
 *   `/var/tmp`. `alex` has the Mac user's uid: virtiofs shows the folder copies with the Mac
 * owner's uid, so that's what makes `/work` writable (verified 2026-11-12; option 1).
 *   No new image is needed: the user is made at boot by root with the image's own `useradd`, so
 *   sandboxes made before this change get it too.
 * - **Limits.** Each step runs in its own cgroup v2 group under `/sys/fs/cgroup/alex`, which
 *   caps `alex` at 256 processes and leaves memory for root. Open files: 4,096 per process.
 *   `--no-new-privs` means no set-uid program (`su`) can make it root again.
 * - **Clean-up after each step (G6).** When the step's command ends, the wrapper (still root) kills
 *   everything left in the step's group (`cgroup.kill`, which also catches `setsid`/`nohup`), so no
 *   program survives into the next step. If the step was cut off from the Mac side, the runtime runs
 *   the same clean-up as a separate command.
 * - **Health check.** A cheap probe as root: Python starts, how many processes `alex` has, and
 *   the free disk space.
 *
 * Guest kernel (smolvm 1.34.1 agent): Linux 6.18 with cgroup v2 and `cgroup.kill` (5.14+); the
 * scripts fall back to `prlimit --nproc` and killing by uid if a kernel lacks them.
 */
import { TOOL_OUTPUT_CONFIG } from './config.ts';

export const AGENT_USER = 'alex';
export const AGENT_HOME = '/home/alex';
/** agreed (owner, 2026-11-12). */
export const PROCESS_CAP = 256;
/** [assumption]. */
export const OPEN_FILES_CAP = 4096;
/** Memory kept back from `alex` for root's clean-up and the health probe. */
const ROOT_RESERVE_KB = 128 * 1024;
const CG = '/sys/fs/cgroup/alex';
const AS_AGENT = `setpriv --reuid=${AGENT_USER} --regid=${AGENT_USER} --clear-groups --no-new-privs --`;

/** The uid `alex` gets: the Mac user's own (never root). */
export const agentUid = (hostUid = process.getuid?.()) =>
  hostUid === undefined || hostUid === 0 ? 1000 : hostUid;

/**
 * Root, at every boot and before the first command in each app run (idempotent): `/tmp`, `/work`,
 * the user, its home, and the cgroup with the caps. `$1` is the uid. Prints the cleanup mode.
 */
export const GUEST_SETUP = [
  "grep -q ' /tmp tmpfs ' /proc/mounts || mount -t tmpfs -o mode=1777 tmpfs /tmp",
  'mkdir -p /work /var/tmp && chmod 1777 /var/tmp',
  `mkdir -p ${TOOL_OUTPUT_CONFIG.dir} && chown root:root ${TOOL_OUTPUT_CONFIG.dir} && chmod 0755 ${TOOL_OUTPUT_CONFIG.dir} || exit 1`,
  `find ${TOOL_OUTPUT_CONFIG.dir} -maxdepth 1 -type f -name '.call-*' -delete || exit 1`,
  `getent group ${AGENT_USER} >/dev/null || groupadd -g 1000 ${AGENT_USER} 2>/dev/null || groupadd ${AGENT_USER} || exit 1`,
  `if ! id -u ${AGENT_USER} >/dev/null 2>&1; then useradd -o -u "$1" -g ${AGENT_USER} -M -d ${AGENT_HOME} -s /bin/bash ${AGENT_USER} || exit 1;`,
  `elif [ "$(id -u ${AGENT_USER})" != "$1" ]; then usermod -o -u "$1" ${AGENT_USER} || exit 1; fi`,
  `mkdir -p ${AGENT_HOME} && chown ${AGENT_USER}:${AGENT_USER} ${AGENT_HOME} && chmod 755 ${AGENT_HOME}`,
  // Drop root before checking the path. A full disk must still let Alex run a cleanup command.
  `${AS_AGENT} sh -c 'if [ ! -e "$1" ] && [ ! -L "$1" ]; then mkdir -p -- "$1"; fi' sh ${AGENT_HOME}/shared || true`,
  `if [ -f /sys/fs/cgroup/cgroup.controllers ] && { [ -d ${CG} ] || mkdir ${CG} 2>/dev/null; }; then`,
  "  echo '+pids +memory' > /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null",
  `  echo '+pids +memory' > ${CG}/cgroup.subtree_control 2>/dev/null`,
  `  echo ${String(PROCESS_CAP)} > ${CG}/pids.max 2>/dev/null`,
  '  while read -r k v _; do [ "$k" = MemTotal: ] && m=$v; done < /proc/meminfo',
  `  [ -n "$m" ] && echo $(( (m - ${String(ROOT_RESERVE_KB)}) * 1024 )) > ${CG}/memory.max 2>/dev/null`,
  'fi',
  `if [ -w ${CG}/cgroup.kill ]; then echo cgroup; else echo uid; fi`,
].join('\n');

const DROP = `prlimit --nofile=${String(OPEN_FILES_CAP)}:${String(OPEN_FILES_CAP)} -- ${AS_AGENT}`;

/** Kills the step group `$1` or, in serialized uid mode, every process of uid `$2`. */
const KILL_STEP = [
  'kill_step() {',
  '  if [ "$3" = uid ]; then',
  '    for d in /proc/[0-9]*; do [ "$(stat -c %u "$d" 2>/dev/null)" = "$2" ] && kill -9 "${d#/proc/}" 2>/dev/null; done',
  '  elif [ -d "$1" ]; then',
  '    echo 1 > "$1/cgroup.kill" 2>/dev/null',
  '    i=0; while [ -s "$1/cgroup.procs" ] && [ $i -lt 100 ]; do sleep 0.02; i=$((i+1)); done',
  '    rmdir "$1" 2>/dev/null',
  '  fi',
  '  true',
  '}',
].join('\n');

/**
 * Root: runs `$4…` as `alex` in step group `$1` (uid `$2`), then cleans up, and exits with the
 * command's code. In uid mode (`$3`), the process cap is `prlimit --nproc`.
 */
export const STEP_WRAPPER = [
  KILL_STEP,
  `g=${CG}/$1; u=$2; mode=$3; shift 3`,
  'if [ "$mode" = uid ]; then',
  `  prlimit --nproc=${String(PROCESS_CAP)}:${String(PROCESS_CAP)} -- ${DROP} "$@"`,
  'else',
  '  mkdir "$g" || exit 125',
  `  sh -c 'echo $$ > "$1/cgroup.procs" || exit 125; shift; exec "$@"' sh "$g" ${DROP} "$@"`,
  'fi',
  'rc=$?',
  'kill_step "$g" "$u" "$mode"',
  'exit $rc',
].join('\n');

/** Root: the same clean-up, for a step cut off from the Mac side. */
export const STEP_CLEANUP = [KILL_STEP, `kill_step ${CG}/"$1" "$2" "$3"`].join('\n');

/** Root: the health probe. `$1` is the uid. Prints `key=value` lines. */
export const HEALTH_PROBE = [
  'python3 -c 1 >/dev/null 2>&1 && echo python=ok || echo python=fail',
  `if [ -f ${CG}/pids.current ]; then read -r n < ${CG}/pids.current; else n=0; for d in /proc/[0-9]*; do [ "$(stat -c %u "$d" 2>/dev/null)" = "$1" ] && n=$((n+1)); done; fi`,
  'echo processes=$n',
  'df -Pk / | { read -r _; read -r _ _ _ free _; echo free_kb=$free; }',
].join('\n');

export interface HealthReport {
  ok: boolean;
  /** Why it isn't healthy, in plain words, when `ok` is false. */
  problem?: string;
  processes?: number;
  freeBytes?: number;
}

/** Less free disk than this inside the VM counts as unhealthy (writes would fail). */
export const MIN_GUEST_FREE_BYTES = 16 * 1024 * 1024;

export function parseHealth(code: number | null, stdout: string): HealthReport {
  if (code !== 0) return { ok: false, problem: "the computer didn't answer" };
  const kv = new Map(
    stdout
      .split('\n')
      .map((l) => /^(\w+)=(.*)$/.exec(l.trim()))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => [m[1] ?? '', m[2] ?? '']),
  );
  const processes = Number(kv.get('processes'));
  const freeKb = Number(kv.get('free_kb'));
  const report: HealthReport = {
    ok: true,
    ...(Number.isFinite(processes) ? { processes } : {}),
    ...(Number.isFinite(freeKb) ? { freeBytes: freeKb * 1024 } : {}),
  };
  if (kv.get('python') !== 'ok') return { ...report, ok: false, problem: "Python doesn't start" };
  if (report.freeBytes !== undefined && report.freeBytes < MIN_GUEST_FREE_BYTES)
    return { ...report, ok: false, problem: 'its disk is full' };
  return report;
}

/** What the agent's commands get when the caller passes no environment. */
export const AGENT_GUEST_PATH = `${AGENT_HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
