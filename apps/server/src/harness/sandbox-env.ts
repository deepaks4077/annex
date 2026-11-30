/**
 * SandboxExecutionEnv (D-HA6): the execution environment Pi's built-in `read`, `write`,
 * `edit` and `bash` run on. Every file and command call goes through the ToolRunner's step, and from
 * there through the agent's SandboxHandle, so the tools only ever touch the sandbox.
 *
 * It implements the nine methods those tools use (read from Pi 1.5.2's dist/tools/*.js): `absolutePath`,
 * `joinPath`, `canonicalPath`, `exists`, `fileInfo`, `readTextFile`, `openBinaryReader`, `writeFile` and
 * `exec`. Everything else fails with `not_supported`.
 *
 * `exists`, `fileInfo` and `canonicalPath` run small commands inside the guest (`test`, `stat`,
 * `realpath`), so links are resolved inside the VM, never on the Mac (invariant 13).
 *
 * Full output: when Pi passes both `spill` and `window` (today only `bash`), the
 * env asks the sandbox to keep the full output past what Alex is shown (`window`), and turns the exit
 * event's `fullOutputPath` into Pi's `spillPath`. Where and how it's kept is the sandbox's business.
 */
import type { Context } from '@earendil-works/chord/context';
import {
  ExecutionError,
  FileError,
  LineScanner,
  type BinaryReader,
  type ExecutionEnv,
  type FileInfo,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
} from '@earendil-works/pi-durable/env';
import { posix } from 'node:path';
import type { SandboxStep } from '../tools/runner.ts';
import { SandboxError, type ExecEvent } from '../tools/sandbox/contract.ts';

type ExecExitEvent = Extract<ExecEvent, { type: 'exit' }>;

/** The largest file `read` and `edit` load (handle.readFile reads whole files) [assumption]. */
export const MAX_READ_BYTES = 20 * 1024 * 1024;
/** Time limit for the small helper commands (`test`, `stat`, `realpath`, `mkdir`). */
const HELPER_TIMEOUT_MS = 30_000;

const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
const err = <E>(error: E): Result<never, E> => ({ ok: false, error });
const notSupported = (what: string) =>
  Promise.resolve(err(new FileError('not_supported', `${what} isn't available in the sandbox`)));

export class SandboxExecutionEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;
  private readonly box: SandboxStep;
  /**
   * What the sandbox reported about the full output of the last command that asked for it, for the
   * `bash` wrapper to read after the call (Pi's result types have no room for a failure).
   */
  fullOutput: { path?: string; error?: ExecExitEvent['fullOutputError'] } | undefined;

  constructor(box: SandboxStep, opts: { agentId: string; cwd: string }) {
    this.box = box;
    this.id = `alexagent-sandbox:${opts.agentId}`;
    this.cwd = opts.cwd;
  }

  /** Runs a helper inside the guest and collects its output. */
  private async run(
    argv: string[],
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    let stdout = '';
    let stderr = '';
    let code: number | null = null;
    for await (const ev of this.box.exec(argv, { timeoutMs: HELPER_TIMEOUT_MS })) {
      if (ev.type === 'stdout') stdout += ev.data;
      else if (ev.type === 'stderr') stderr += ev.data;
      else code = ev.code;
    }
    return { code, stdout, stderr };
  }

  // ----- paths: plain arithmetic on guest paths -----

  absolutePath(path: string, _context: Context): Promise<Result<string, FileError>> {
    return Promise.resolve(ok(posix.resolve(this.cwd, path)));
  }

  joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
    const joined = posix.join(...parts);
    return Promise.resolve(ok(posix.isAbsolute(joined) ? joined : posix.resolve(this.cwd, joined)));
  }

  async canonicalPath(path: string, _context: Context): Promise<Result<string, FileError>> {
    const r = await this.run(['realpath', '-e', '--', path]);
    if (r.code !== 0) return err(new FileError('not_found', `No such file: ${path}`, path));
    return ok(r.stdout.trim());
  }

  async exists(path: string, _context: Context): Promise<Result<boolean, FileError>> {
    return ok((await this.run(['test', '-e', path])).code === 0);
  }

  fileInfo(path: string, _context: Context): Promise<Result<FileInfo, FileError>> {
    return this.statOf(path);
  }

  private async statOf(path: string): Promise<Result<FileInfo, FileError>> {
    const r = await this.run(['stat', '-c', '%F|%s|%Y', '--', path]);
    if (r.code !== 0) return err(new FileError('not_found', `No such file: ${path}`, path));
    const [type = '', size = '0', mtime = '0'] = r.stdout.trim().split('|');
    const kind = type.includes('regular')
      ? 'file'
      : type === 'directory'
        ? 'directory'
        : type === 'symbolic link'
          ? 'symlink'
          : undefined;
    if (!kind) return err(new FileError('invalid', `Not a file or folder: ${path}`, path));
    return ok({
      name: posix.basename(path),
      path,
      kind,
      size: Number(size),
      mtimeMs: Number(mtime) * 1000,
    });
  }

  // ----- files -----

  private async readAll(path: string): Promise<Result<Uint8Array, FileError>> {
    const info = await this.statOf(path);
    if (!info.ok) return info;
    if (info.value.kind === 'directory')
      return err(new FileError('is_directory', `${path} is a folder`, path));
    if (info.value.size > MAX_READ_BYTES)
      return err(
        new FileError(
          'invalid',
          `${path} is larger than ${String(MAX_READ_BYTES / 1024 / 1024)} MB`,
          path,
        ),
      );
    try {
      return ok(await this.box.readFile(path));
    } catch (error) {
      if (error instanceof SandboxError && error.code === 'no_such_file')
        return err(new FileError('not_found', `No such file: ${path}`, path));
      throw error;
    }
  }

  async readTextFile(path: string, _context: Context): Promise<Result<string, FileError>> {
    const data = await this.readAll(path);
    return data.ok ? ok(new TextDecoder().decode(data.value)) : data;
  }

  async openBinaryReader(
    path: string,
    _options: { noFollow?: boolean } | undefined,
    _context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    const info = await this.statOf(path);
    if (!info.ok) return info;
    const data = await this.readAll(path);
    if (!data.ok) return data;
    return ok(memoryReader(data.value, { ...info.value, size: data.value.length }));
  }

  async writeFile(
    path: string,
    content: string | Uint8Array,
    _context: Context,
  ): Promise<Result<void, FileError>> {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    try {
      await this.box.writeFile(path, bytes);
    } catch (error) {
      if (!(error instanceof SandboxError && error.code === 'no_such_file')) throw error;
      // Pi's `write` creates parent folders.
      const made = await this.run(['mkdir', '-p', '--', posix.dirname(path)]);
      if (made.code !== 0)
        return err(
          new FileError('permission_denied', made.stderr.trim() || `Can't write ${path}`, path),
        );
      await this.box.writeFile(path, bytes);
    }
    return ok(undefined);
  }

  // ----- commands -----

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const argv = typeof command === 'string' ? ['sh', '-c', command] : [...command];
    const timeoutMs =
      options?.timeout === undefined ? this.box.defaultTimeoutMs : options.timeout * 1000;
    // Keep the full output past what the caller shows (its window), only when it asks for a spill.
    const window = options?.spill ? options.window : undefined;
    const keepFullOutput = window
      ? { afterBytes: window.maxBytes, afterLines: window.maxLines }
      : undefined;
    let exit: Omit<ExecExitEvent, 'type'> = { code: null };
    for await (const ev of this.box.exec(argv, {
      cwd: options?.cwd ?? this.cwd,
      timeoutMs,
      ...(keepFullOutput ? { keepFullOutput } : {}),
    })) {
      if (ev.type === 'exit') exit = ev;
      else options?.onOutput?.(ev.data, context, { stream: ev.type });
    }
    const spillPath = exit.fullOutputPath;
    if (keepFullOutput)
      this.fullOutput = {
        ...(spillPath ? { path: spillPath } : {}),
        ...(exit.fullOutputError ? { error: exit.fullOutputError } : {}),
      };
    const failed = (code: 'timeout' | 'aborted', message: string) => {
      const error = new ExecutionError(code, message);
      if (spillPath) error.spillPath = spillPath;
      return err(error);
    };
    if (exit.signal === 'timeout') return failed('timeout', 'The command hit its time limit');
    if (exit.signal) return failed('aborted', 'The command was stopped');
    return ok({ exitCode: exit.code ?? 1, ...(spillPath ? { spillPath } : {}) });
  }

  // ----- not used by the built-in tools -----

  openTextLineReader = () => notSupported('Reading lines');
  readTextLines = () => notSupported('Reading lines');
  readBinaryFile = () => notSupported('Reading binary files');
  appendFile = () => notSupported('Appending');
  truncateFile = () => notSupported('Truncating');
  flushFile = () => notSupported('Flushing');
  renameFile = () => notSupported('Renaming');
  listDir = () => notSupported('Listing folders');
  openDirReader = () => notSupported('Listing folders');
  watch = () => notSupported('Watching');
  createDir = () => notSupported('Making folders');
  remove = () => notSupported('Removing');
  createTempDir = () => notSupported('Temporary folders');
  createTempFile = () => notSupported('Temporary files');
  cleanup(): Promise<void> {
    return Promise.resolve();
  }
}

/** A BinaryReader over bytes already read from the sandbox. */
function memoryReader(data: Uint8Array, info: FileInfo): BinaryReader {
  return {
    info: () => Promise.resolve(ok(info)),
    read: (offset, length) =>
      Promise.resolve(ok(data.subarray(offset, Math.min(data.length, offset + length)))),
    scanLines: (options) => {
      try {
        const scanner = new LineScanner(options.startLine, options.endLine);
        scanner.push(data);
        return Promise.resolve(ok(scanner.finish()));
      } catch {
        return Promise.resolve(err(new FileError('invalid', 'Invalid line range')));
      }
    },
    close: () => Promise.resolve(),
  };
}
