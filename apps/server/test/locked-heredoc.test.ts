import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { destructiveReason, REASONS } from '../src/approvals/destructive.ts';
import { lockedDeny } from '../src/approvals/rules.ts';

const blockedCommand = readFileSync(
  new URL('./fixtures/locked-pdf-fonts.txt', import.meta.url),
  'utf8',
);

test('the reported PDF font decoder has no Locked or destructive reason', () => {
  expect(lockedDeny('bash', { command: blockedCommand })).toBeUndefined();
  expect(destructiveReason(blockedCommand)).toBeUndefined();
});

test.each(['python3 -', 'python -', 'node', 'bun run -', 'perl', 'ruby', 'cat', 'tee out.txt'])(
  '%s heredoc input is data',
  (consumer) => {
    const command = `${consumer} <<'EOF'\n.*?\nrm -rf /\nEOF`;
    expect(lockedDeny('bash', { command })).toBeUndefined();
    expect(destructiveReason(command)).toBeUndefined();
  },
);

test.each([
  "python3 - <<'EOF'\nprint('~/.ssh/id_rsa')\nEOF",
  "python3 - <<'EOF'\nprint('~/.aws')\nEOF",
  "python3 - <<'EOF'\nprint('id_rsa')\nEOF",
  "python3 <<< '~/.ssh/id_rsa'",
  'cat ~/.s*/id*',
  'ls .*',
  'tar cf x.tar ~/.[a-z]*',
  "bash <<'EOF'\ncat ~/.ss?/id_rsa\nEOF",
  "sh -s <<'EOF'\nls ~/.s[s]h\nEOF",
  "env X=1 bash <<-'EOF'\n\tls ~/.s[s]h\n\tEOF",
  "bash <<< 'ls ~/.s[s]h'",
  "bash -c 'ls ~/.s[s]h'",
  "eval 'ls ~/.s[s]h'",
  "source <<'EOF'\nls ~/.s[s]h\nEOF",
  'cat < ~/.s[s]h/config',
  '< ~/.s[s]h/config',
  "python3 - <<E'OF'\n.*?\nEOF\nls ~/.s[s]h",
  "python3 - <<EOF\nprint('$(ls ~/.s[s]h)')\nEOF",
  'cat <<EOF\n`ls ~/.s[s]h`\nEOF',
  "python3 - <<'EOF'\n.*?\nEOF\nls ~/.s[s]h",
  "cat <<'EOF' | bash <<'SH'\n.*?\nEOF\nls ~/.s[s]h\nSH",
])('credential protection remains for %s', (command) => {
  expect(lockedDeny('bash', { command })).toContain('password, key');
});

test.each([
  "python3 <<< '.*?'",
  "node <<< '.*?'",
  "cat <<'ONE' <<'TWO'\n.*?\nONE\n.*?\nTWO",
  "python3 - <<'EOF'\nprint('$(ls .*?)')\nEOF",
])('non-shell input do not expand globs: %s', (command) => {
  expect(lockedDeny('bash', { command })).toBeUndefined();
});

test.each([
  "bash <<'EOF'\nrm -rf /\nEOF",
  "sh -s <<< 'rm -rf /'",
  "python3 - <<EOF\nprint('$(rm -rf /)')\nEOF",
  'cat <<EOF\n`rm -rf /`\nEOF',
])('shell input still runs commands: %s', (command) => {
  expect(destructiveReason(command)).toBe(REASONS.wipe);
});
