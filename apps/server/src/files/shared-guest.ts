import type { SandboxHandle } from '../tools/sandbox/contract.ts';

export const SHARED_DIR = '/home/alex/shared';
export const INCOMING_DIR = '/work/.in';
export const HIDDEN_PREFIX = '.annex-in-';
export const NO_SPACE = 73;
export const DOWNLOAD_MISSING = 44;
export const DOWNLOAD_TOO_BIG = 45;
const COPY_TIMEOUT_MS = 30 * 60_000;
const SYSTEM_PATH = '/usr/bin:/bin';
// Binary exec has no cwd or env options. The guest's env sets both before the command starts.
const ISOLATED = ['/usr/bin/env', '-i', '-C', '/', `PATH=${SYSTEM_PATH}`] as const;

// Work from the verified directory itself, so a replacement of its name doesn't redirect a command.
const ENTER_SHARED = `
cd -P /home/alex/shared && [ "$(pwd -P)" = /home/alex/shared ] || exit 1
`;

export const COPY_IN =
  ENTER_SHARED +
  `
blocks=$(df -Pk . | awk 'NR == 2 {print $4}')
[ -n "$blocks" ] || exit 1
[ "$blocks" -ge "$3" ] || exit 73
[ ! -e "./$2" ] && [ ! -L "./$2" ] || exit 1
cp -a -T -- "$1" "./$2" || exit 1
stat -c '%d:%i' -- "./$2"
`;

export const MOVE_IN =
  ENTER_SHARED +
  `
[ "$(stat -c '%d:%i' -- "./$1")" = "$3" ] || exit 1
mv -T -n -- "./$1" "./$2"
if [ ! -e "./$1" ] && [ ! -L "./$1" ]; then
  [ "$(stat -c '%d:%i' -- "./$2")" = "$3" ] || exit 1
  printf 'moved'
elif [ -e "./$2" ] || [ -L "./$2" ]; then
  printf 'taken'
else
  exit 1
fi
`;

export const REMOVE_IN =
  ENTER_SHARED +
  `
rm -rf -- "./$1" || exit 1
if [ -n "$3" ] && [ "$(stat -c '%d:%i' -- "./$2" 2>/dev/null)" = "$3" ]; then
  rm -rf -- "./$2" || exit 1
fi
`;

const LIST_SHARED =
  ENTER_SHARED +
  `
find . -mindepth 1 -maxdepth 1 \\( -type d -o \\( -type f -links 1 \\) \\) \\
  ! -name '.annex-in-*' -printf '%y\\t%s\\t%T@\\t%f\\0'
`;

export function listArgv(): string[] {
  return [...ISOLATED, '/bin/sh', '-c', LIST_SHARED, 'annex-share-list'];
}

export async function runCopyCommand(
  handle: SandboxHandle,
  script: string,
  operation: string,
  ...args: string[]
): Promise<{ code: number | null; stdout: string }> {
  let stdout = '';
  let code: number | null = null;
  for await (const event of handle.exec({
    argv: ['/bin/sh', '-c', script, operation, ...args],
    cwd: '/',
    timeoutMs: COPY_TIMEOUT_MS,
    env: { PATH: SYSTEM_PATH },
  })) {
    if (event.type === 'stdout') stdout += event.data;
    if (event.type === 'exit') code = event.code;
  }
  return { code, stdout: stdout.trim() };
}

// Use byte-exact names and directory descriptors. No file or folder is opened through a link.
export const DOWNLOAD_SHARED = String.raw`
import base64, os, stat, sys, tarfile

name = base64.b64decode(sys.argv[1])
kind = sys.argv[2]
max_bytes, max_entries = map(int, sys.argv[3:5])
directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
try:
    root = os.open(b'/home/alex/shared', directory_flags)
    if name in (b'.', b'..') or b'/' in name:
        sys.exit(44)
    flags = directory_flags if kind == 'folder' else os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(name, flags, dir_fd=root)
    info = os.fstat(fd)
except OSError:
    sys.exit(44)

if kind == 'file':
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        sys.exit(44)
    if info.st_size > max_bytes:
        sys.exit(45)
    with os.fdopen(fd, 'rb') as source:
        while (chunk := source.read(65536)):
            sys.stdout.buffer.write(chunk)
    sys.exit(0)

# Check the size and member counts before sending any bytes. Check them again while
# making the TAR so a change between passes cannot bypass a limit.
def walk(directory, relative):
    with os.scandir(directory) as children:
        for child in children:
            path = relative + b'/' + os.fsencode(child.name)
            fd = None
            try:
                if child.is_dir(follow_symlinks=False):
                    fd = os.open(child.name, directory_flags, dir_fd=directory)
                elif child.is_file(follow_symlinks=False):
                    fd = os.open(child.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
                if fd is None:
                    yield path, None, None
                    continue
                st = os.fstat(fd)
                if stat.S_ISDIR(st.st_mode) or stat.S_ISREG(st.st_mode) and st.st_nlink == 1:
                    yield path, fd, st
                    if stat.S_ISDIR(st.st_mode):
                        yield from walk(fd, path)
                else:
                    yield path, None, None
            except FileNotFoundError:
                continue
            finally:
                if fd is not None:
                    os.close(fd)

def members():
    yield name, fd, info
    yield from walk(fd, name)

def bounded_members():
    entries, size = 0, 1024
    for path, item, st in members():
        entries += 1
        size += 512
        if len(path) > 100:
            size += 512 + ((len(path) + 512) // 512) * 512
        if st is not None and stat.S_ISREG(st.st_mode):
            size += ((st.st_size + 511) // 512) * 512
        if entries > max_entries or size > max_bytes:
            sys.exit(45)
        yield path, item, st

for _ in bounded_members():
    pass
with tarfile.open(fileobj=sys.stdout.buffer, mode='w|', format=tarfile.GNU_FORMAT, bufsize=65536) as archive:
    for path, item, st in bounded_members():
        if st is None:
            continue
        entry = tarfile.TarInfo(os.fsdecode(path))
        entry.mode = stat.S_IMODE(st.st_mode)
        entry.mtime = int(st.st_mtime)
        if stat.S_ISDIR(st.st_mode):
            entry.type = tarfile.DIRTYPE
            archive.addfile(entry)
        else:
            entry.size = st.st_size
            with os.fdopen(os.dup(item), 'rb') as source:
                archive.addfile(entry, source)
`;

export function downloadArgv(
  rawNameBase64: string,
  kind: 'file' | 'folder',
  maxBytes: number,
  maxEntries: number,
): string[] {
  return [
    ...ISOLATED,
    // The pinned python:3.12-slim image installs Python under /usr/local.
    '/usr/local/bin/python3',
    '-I',
    '-S',
    '-c',
    DOWNLOAD_SHARED,
    rawNameBase64,
    kind,
    String(maxBytes),
    String(maxEntries),
  ];
}
