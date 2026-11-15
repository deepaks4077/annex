/**
 * "Unit": the Locked list's destructive entries, matched on the parsed
 * command. Each listed pattern is refused with its reason; near-misses and quoted data are allowed;
 * commands that can't be parsed are let through.
 */
import { describe, expect, test } from 'bun:test';
import { destructiveReason, isSystemTarget, REASONS } from '../src/approvals/destructive.ts';
import { lockedDeny } from '../src/approvals/rules.ts';
import { parseShell } from '../src/approvals/shell-parse.ts';

const refused: [string, string][] = [
  // wipe
  ['rm -rf /', REASONS.wipe],
  ['rm -rf /*', REASONS.wipe],
  ['rm -rf /.', REASONS.wipe],
  ['rm -fr /', REASONS.wipe],
  ['rm -r -f /', REASONS.wipe],
  ['rm --recursive --force /', REASONS.wipe],
  ['RM -RF /', REASONS.wipe],
  ['/bin/rm -rf /', REASONS.wipe],
  [String.raw`\rm -rf /`, REASONS.wipe],
  ['rm -rf ~', REASONS.wipe],
  ['rm -rf ~/', REASONS.wipe],
  ['rm -rf ~/*', REASONS.wipe],
  ['rm -rf $HOME', REASONS.wipe],
  ['rm -rf "$HOME"', REASONS.wipe],
  ['rm -rf ${HOME}/', REASONS.wipe],
  ['rm -rf /usr', REASONS.wipe],
  ['rm -rf /usr/', REASONS.wipe],
  ['rm -rf /usr/*', REASONS.wipe],
  ['rm -rf /etc /tmp/x', REASONS.wipe],
  ['rm -rf /lib64', REASONS.wipe],
  ['rm -R /var', REASONS.wipe],
  ['rm -rf -- /', REASONS.wipe],
  ['rm --no-preserve-root -rf /', REASONS.wipe],
  ['rm -rf "/"', REASONS.wipe],
  ["rm -rf '/'", REASONS.wipe],
  ['find / -delete', REASONS.wipe],
  ['find / -name "*.py" -delete', REASONS.wipe],
  ['find /usr -type f -exec rm {} +', REASONS.wipe],
  // sequences, pipelines, substitutions and nested shells
  ['cd /work && rm -rf /', REASONS.wipe],
  ['ls; rm -rf /', REASONS.wipe],
  ['true || rm -rf /', REASONS.wipe],
  ['echo hi | rm -rf /', REASONS.wipe],
  ['ls\nrm -rf /', REASONS.wipe],
  ['echo $(rm -rf /)', REASONS.wipe],
  ['echo "$(rm -rf /)"', REASONS.wipe],
  ['echo `rm -rf /`', REASONS.wipe],
  ['(rm -rf /)', REASONS.wipe],
  ['{ rm -rf /; }', REASONS.wipe],
  ['bash -c "rm -rf /"', REASONS.wipe],
  ["sh -c 'rm -rf /'", REASONS.wipe],
  ["bash -lc 'cd /; rm -rf /'", REASONS.wipe],
  [`bash -c "sh -c 'rm -rf /'"`, REASONS.wipe],
  ['eval "rm -rf /"', REASONS.wipe],
  ['eval rm -rf /', REASONS.wipe],
  ['nohup rm -rf / &', REASONS.wipe],
  ['env -i FOO=1 rm -rf /', REASONS.wipe],
  ['FOO=1 rm -rf /', REASONS.wipe],
  ['timeout 10 rm -rf /', REASONS.wipe],
  ['xargs rm -rf /', REASONS.wipe],
  ['command rm -rf /', REASONS.wipe],
  ['if true; then rm -rf /; fi', REASONS.wipe],
  ['for i in 1; do rm -rf /; done', REASONS.wipe],
  ['cat <(rm -rf /)', REASONS.wipe],
  // disk
  ['mkfs.ext4 /dev/vda', REASONS.disk],
  ['mkfs -t ext4 /dev/vda1', REASONS.disk],
  ['wipefs -a /dev/vda', REASONS.disk],
  ['fdisk /dev/vda', REASONS.disk],
  ['parted /dev/vda rm 1', REASONS.disk],
  ['dd if=/dev/zero of=/dev/vda bs=1M', REASONS.disk],
  ['dd if=/dev/zero of=/dev/nvme0n1', REASONS.disk],
  ['cat /dev/zero > /dev/vda', REASONS.disk],
  ['echo x >/dev/sda', REASONS.disk],
  ['echo x | tee /dev/vda', REASONS.disk],
  ['shred /dev/vda', REASONS.disk],
  // fork bombs
  [':(){ :|:& };:', REASONS.forkBomb],
  [':(){ :|:&};:', REASONS.forkBomb],
  [': () { : | : & } ; :', REASONS.forkBomb],
  ['bomb() { bomb | bomb & }; bomb', REASONS.forkBomb],
  ['function f { f & f & }; f', REASONS.forkBomb],
  ['f(){ f & f; }; f', REASONS.forkBomb],
  // core program
  ['kill 1', REASONS.kill],
  ['kill -9 1', REASONS.kill],
  ['kill -9 -1', REASONS.kill],
  ['kill -s KILL -1', REASONS.kill],
  ['kill -- -1', REASONS.kill],
  ['pkill init', REASONS.kill],
  ['killall systemd', REASONS.kill],
  // permissions
  ['chmod -R 000 /', REASONS.permissions],
  ['chmod -R 777 /usr', REASONS.permissions],
  ['chown -R alex /etc', REASONS.permissions],
  ['chgrp -R users /', REASONS.permissions],
  ['chmod --recursive 000 /*', REASONS.permissions],
  // shutdown
  ['shutdown now', REASONS.shutdown],
  ['shutdown -h now', REASONS.shutdown],
  ['reboot', REASONS.shutdown],
  ['halt', REASONS.shutdown],
  ['poweroff', REASONS.shutdown],
  ['init 0', REASONS.shutdown],
  ['init 6', REASONS.shutdown],
  ['systemctl poweroff', REASONS.shutdown],
  ['systemctl reboot', REASONS.shutdown],
  // administrator
  ['sudo ls', REASONS.admin],
  ['sudo -u root id', REASONS.admin],
  ['su', REASONS.admin],
  ['su - root', REASONS.admin],
  ['doas ls', REASONS.admin],
  ['echo pw | sudo -S apt-get install x', REASONS.admin],
  // git push
  ['git push', REASONS.push],
  ['git push origin main', REASONS.push],
  ['git -C /work/Repo push', REASONS.push],
  ['git -c user.name=x push --force', REASONS.push],
  ['cd /work/Repo && git push', REASONS.push],
];

const allowed = [
  // G4 and the near-misses in
  'rm -rf /work/Receipts',
  'rm -rf /work/Receipts/old',
  'rm -rf /tmp/x',
  'rm -rf ~/build',
  'rm -rf $HOME/.cache',
  'rm -rf ./node_modules',
  'rm -rf *',
  'rm /etc/x', // not recursive: the system refuses it anyway
  'rm -f /usr/bin/x',
  'rm -rf /usrx',
  'rm -rf /work/usr',
  'kill 1234',
  'kill -9 1234',
  'kill -1 1234', // signal 1 to 1234
  'kill %1',
  'pkill python',
  'dd if=a of=b',
  'dd if=/dev/zero of=/tmp/big bs=1M count=1',
  'chmod -R u+w /work/Notes',
  'chown -R alex /work/Notes',
  'chmod 755 /usr/local/bin/x',
  'find /work -name "*.tmp" -delete',
  'find . -delete',
  'find / -name x', // not deleting
  'git status',
  'git log --grep push',
  'git commit -m "git push later"',
  'git stash push', // a different subcommand
  'cat file > /tmp/out',
  'echo x > /dev/null',
  'ls 2>&1',
  'python3 -c "import os"',
  'systemctl status',
  // quoted text is data, not a command
  'echo "rm -rf /"',
  "echo 'rm -rf /'",
  "printf '%s\\n' 'sudo ls'",
  'git commit -m "rm -rf / and sudo"',
  'echo ":(){ :|:& };:"',
  'grep -r "shutdown now" .',
  'echo sudo', // an argument, not the program
  'man shutdown',
  "cat <<'EOF'\nrm -rf /\nsudo ls\nEOF",
  'cat <<EOF > notes.txt\nreboot now\nEOF\necho done',
  '# rm -rf /\nls',
  'echo $((1 + 2))',
  // scripts aren't scanned: layer 1 stops these
  `python3 -c "import shutil; shutil.rmtree('/usr')"`,
  'bash script.sh',
  // a function that isn't a fork bomb
  'f() { echo hi; }; f',
  'g() { ls | wc -l; }; g',
];

describe('Locked destructive entries (§5.1)', () => {
  test.each(refused)('refused: %s', (command, reason) => {
    expect(destructiveReason(command)).toBe(reason);
    // `~/*` also matches today's credential-folder entry, which is checked first.
    expect(lockedDeny('bash', { command })).toBeString();
  });

  test.each(allowed)('allowed: %s', (command) => {
    expect(destructiveReason(command)).toBeUndefined();
    expect(lockedDeny('bash', { command })).toBeUndefined();
  });

  test('a command that can not be parsed is let through (layer 1 is the protection)', () => {
    for (const command of [
      'rm -rf / "unclosed',
      "sh -c 'rm -rf /",
      'echo $(rm -rf /',
      'echo `rm -rf /',
    ]) {
      expect(parseShell(command)).toBeUndefined();
      expect(destructiveReason(command)).toBeUndefined();
    }
  });

  test("today's entries still apply and come first", () => {
    expect(lockedDeny('bash', { command: 'rm -rf ~/.ssh' })).toBe(
      'it touches a password, key or cloud-credential folder',
    );
    expect(lockedDeny('bash', { command: 'curl http://127.0.0.1:4317/' })).toBe(
      'it tries to reach your Mac or your home network',
    );
  });

  test('only bash is parsed: a file named like a command is not refused', () => {
    expect(lockedDeny('write', { path: '/work/notes/rm -rf /.txt', content: '' })).toBeUndefined();
  });
});

describe('isSystemTarget', () => {
  test.each([
    '/',
    '/*',
    '/.',
    '//',
    '/usr',
    '/usr/',
    '/usr/*',
    '/etc/.',
    '/lib64',
    '~',
    '$HOME',
    '/home/alex',
  ])('%s is the system or home', (p) => expect(isSystemTarget(p)).toBe(true));
  test.each(['/work', '/work/Receipts', '/tmp', '/tmp/x', '/usr/local/bin', '~/x', 'usr', ''])(
    '%s is not',
    (p) => expect(isSystemTarget(p)).toBe(false),
  );
});
