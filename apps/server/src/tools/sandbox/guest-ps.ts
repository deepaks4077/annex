/**
 * Lists the guest's processes without `ps`, which Debian slim doesn't ship (procps isn't
 * installed). Reads `/proc` with shell builtins plus `tr`, so it works on any Linux
 * image. Prints a header, then `PID PPID ARGS` per process, like `ps -o pid,ppid,args`.
 * It leaves out itself and its own helper processes. Kernel threads have empty ARGS.
 */
const SCRIPT = [
  'echo "PID PPID ARGS"',
  'for d in /proc/[0-9]*; do',
  '  p=${d#/proc/}',
  '  [ "$p" = "$$" ] && continue',
  '  read -r st < "$d/stat" 2>/dev/null || continue',
  '  rest=${st##*) }',
  '  set -- $rest',
  '  [ "$2" = "$$" ] && continue',
  '  a=$(tr "\\0" " " < "$d/cmdline" 2>/dev/null)',
  '  echo "$p $2 $a"',
  'done',
].join('\n');

export const GUEST_PS_ARGV = ['sh', '-c', SCRIPT];
