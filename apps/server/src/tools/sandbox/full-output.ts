import { TOOL_OUTPUT_CONFIG, TOOL_OUTPUT_TEMP_AGE_MS } from './config.ts';
import type { ExecEvent, ExecRequest } from './contract.ts';
import { MIN_GUEST_FREE_BYTES } from './guest-guards.ts';

export type FullOutputResult = Pick<
  Extract<ExecEvent, { type: 'exit' }>,
  'fullOutputPath' | 'fullOutputError'
>;

const CAP_LINE = `[saved output stopped at ${String(TOOL_OUTPUT_CONFIG.maxFileBytes / 1024 ** 2)} MB]\n`;
const TIMEOUT_LINE = '[command hit its time limit]\n';
const MAX_CLOSING_BYTES = 1 + CAP_LINE.length + TIMEOUT_LINE.length;

export const fullOutputPath = (id: string = crypto.randomUUID()) =>
  `${TOOL_OUTPUT_CONFIG.dir}/call-${id}.txt`;

/** Collects decoded stdout and stderr in the same order as the exec events. */
export class FullOutput {
  private readonly limit: NonNullable<ExecRequest['keepFullOutput']>;
  private buffer?: Buffer;
  private length = 0;
  private receivedBytes = 0;
  private newlines = 0;
  private partialLine = false;
  private truncated = false;

  constructor(limit: NonNullable<ExecRequest['keepFullOutput']>) {
    this.limit = limit;
  }

  get exceeded(): boolean {
    return (
      this.receivedBytes > this.limit.afterBytes ||
      this.newlines + Number(this.partialLine) > this.limit.afterLines
    );
  }

  append(data: string): void {
    if (!data || (this.exceeded && this.truncated)) return;
    const bytes = Buffer.byteLength(data, 'utf8');
    if (!this.exceeded) {
      this.receivedBytes += bytes;
      for (let i = data.indexOf('\n'); i !== -1; i = data.indexOf('\n', i + 1)) {
        this.newlines++;
      }
      this.partialLine = !data.endsWith('\n');
    }
    if (this.truncated) return;
    const cap = TOOL_OUTPUT_CONFIG.maxFileBytes;
    const needed = Math.min(cap, this.length + bytes);
    const capacity = this.buffer ? this.buffer.length - MAX_CLOSING_BYTES : 0;
    if (!this.buffer || capacity < needed) {
      const next = Math.min(cap, Math.max(needed, capacity * 2, 4096));
      const buffer = Buffer.allocUnsafe(next + MAX_CLOSING_BYTES);
      this.buffer?.copy(buffer, 0, 0, this.length);
      this.buffer = buffer;
    }
    // Buffer.write stops before a code point that would cross the byte cap.
    const written = this.buffer.write(data, this.length, needed - this.length, 'utf8');
    this.length += written;
    this.truncated = written < bytes;
  }

  contents(timedOut: boolean): Uint8Array {
    const buffer = this.buffer ?? Buffer.alloc(MAX_CLOSING_BYTES);
    const closing = (this.truncated ? CAP_LINE : '') + (timedOut ? TIMEOUT_LINE : '');
    if (!closing) return buffer.subarray(0, this.length);
    const newline = this.length > 0 && buffer[this.length - 1] !== 10 ? '\n' : '';
    const length = buffer.write(newline + closing, this.length, 'utf8');
    return buffer.subarray(0, this.length + length);
  }
}

const DISK_LOW_EXIT = 42;

// The directory lock keeps two saves from counting the same free space or trimming at once.
export const SAVE_FULL_OUTPUT = [
  'set -eu',
  'umask 077',
  'dir=$1 final=$2 size=$3 floor=$4 cap=$5 age=$6',
  'exec 9<"$dir"',
  'flock -x 9',
  'space=$(df -B1 --output=avail -- "$dir")',
  'free=$(printf "%s\\n" "$space" | tail -n 1)',
  `[ "$((free - size))" -ge "$floor" ] || exit ${String(DISK_LOW_EXIT)}`,
  'tmp=$(mktemp -- "$dir/.call-XXXXXXXXXX")',
  'linked=0',
  'cleanup() {',
  '  rc=$?',
  // The inode comparison also covers interruption between ln and the linked assignment.
  '  if [ "$rc" -ne 0 ] && { [ "$linked" -eq 1 ] || [ "$tmp" -ef "$final" ]; }; then',
  '    rm -f -- "$final"',
  '  fi',
  '  rm -f -- "$tmp"',
  '}',
  'trap cleanup EXIT',
  "trap 'exit 1' HUP INT TERM",
  'cat > "$tmp"',
  // A disconnected stdin must not publish a shorter file.
  '[ "$(stat -c %s -- "$tmp")" -eq "$size" ]',
  'chmod 0644 -- "$tmp"',
  String.raw`files=$(find "$dir" -maxdepth 1 -type f \( \
    -name '.call-*' -newermt "$age seconds ago" -printf 'young %T@ %s %f\n' \
    -o -printf 'old %T@ %s %f\n' \))`,
  'files=$(printf "%s\\n" "$files" | sort -k2,2n)',
  'total=0',
  'while read -r fresh time bytes file; do',
  '  total=$((total + bytes))',
  'done <<EOF',
  '$files',
  'EOF',
  'while read -r fresh time bytes file; do',
  '  [ "$total" -gt "$cap" ] || break',
  '  [ "$dir/$file" = "$tmp" ] && continue',
  '  [ "$fresh" = young ] && continue',
  '  [ "$dir/$file" = "$final" ] && continue',
  '  rm -- "$dir/$file"',
  '  total=$((total - bytes))',
  'done <<EOF',
  '$files',
  'EOF',
  // Publish only after trimming, leaving as little work as possible after the link.
  'ln -T -- "$tmp" "$final"',
  'linked=1',
  'rm -f -- "$tmp"',
  'exit 0',
].join('\n');

export async function saveFullOutput(
  data: Uint8Array,
  cancel: AbortController,
  timeoutMs: number,
  exec: (argv: string[], data: Uint8Array, signal: AbortSignal) => Promise<{ code: number | null }>,
): Promise<FullOutputResult> {
  const path = fullOutputPath();
  const args = [
    'sh',
    '-c',
    SAVE_FULL_OUTPUT,
    'sh',
    TOOL_OUTPUT_CONFIG.dir,
    path,
    String(data.byteLength),
    String(MIN_GUEST_FREE_BYTES),
    String(TOOL_OUTPUT_CONFIG.maxTotalBytes),
    String(TOOL_OUTPUT_TEMP_AGE_MS / 1000),
  ];
  const timer = setTimeout(() => cancel.abort('timeout'), timeoutMs);
  try {
    const result = await exec(args, data, cancel.signal).catch(() => undefined);
    if (cancel.signal.aborted)
      return { fullOutputError: cancel.signal.reason === 'timeout' ? 'timeout' : 'cancelled' };
    if (result?.code === 0) return { fullOutputPath: path };
    return { fullOutputError: result?.code === DISK_LOW_EXIT ? 'disk_low' : 'failed' };
  } finally {
    clearTimeout(timer);
  }
}
