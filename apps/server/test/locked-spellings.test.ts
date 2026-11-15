import { expect, test } from 'bun:test';
import { lockedDeny } from '../src/approvals/rules.ts';

const data = [
  String.raw`~/Library/Application\ Support/AlexAgent`,
  `'~/Library/Application Support/AlexAgent'`,
  `"$HOME/Library/Application Support/AlexAgent"`,
  String.raw`${'${HOME}'}/Library/Application\ Support/AlexAgent`,
  `/Users/somebody/Library/"Application Support"/AlexAgent`,
  String.raw`/Users/somebody/Library/Application\ Support/AlexAgent`,
  `"/USERS/Somebody/LIBRARY/APPLICATION SUPPORT/ALEXAGENT"`,
  `~/Library/Application*/AlexAgent`,
  `"~/Library/Application Support/Alex?gent"`,
  `"/Users/*/Library/Application Support/[Aa]lexAgent"`,
  `~/Library/Caches/aart`,
  `"$HOME/Library/Caches/AlexAgent"`,
  `~/Library/Caches/aa?t`,
  String.raw`$'~/Library/Application\x20Support/AlexAgent'`,
  String.raw`$'~/Library/Application\040Support/AlexAgent'`,
  String.raw`'ls ~/Library/Application\ Support/AlexAgent'`,
];
const credentials = [
  `~/.ssh`,
  `"$HOME/.ssh"`,
  "'${HOME}/.gnupg'",
  String.raw`/Users/somebody/.s\sh/id_rsa`,
  `/Users/somebody/".aw"'s'/credentials`,
  `/Users/somebody/.config/"gcloud"`,
  `"$HOME/Library/Keychains"`,
  `~/.netrc`,
  `cat id_ed25519`,
  `~/.s[s]h`,
  `~/.gnup?`,
  `~/.a[w]s`,
  `~/.config/gcl*`,
  `~/Library/Keych*`,
  `/Users/*/.SSH/config`,
  `~/Library/../.ssh`,
];

test.each(data)('Locked data path spelling: %s', (path) => {
  expect(lockedDeny('bash', { command: `ls -la ${path}` })).toContain("Annex's own data");
});
test.each(credentials)('Locked credential spelling: %s', (path) => {
  expect(lockedDeny('bash', { command: `cat ${path}` })).toContain('password, key');
});
test.each([
  'ls /work',
  'ls /work/*.md',
  'cat lighthouse_keeper_story.md',
  'ls /work/ApplicationSupport/AlexAgent',
  'ls /work/Caches/another-app',
  'cat /work/ssh-notes.txt',
  'ls /work/.ssh-notes',
  'echo "hello world"',
  String.raw`cat /work/hello\ world.txt`,
  'curl https://example.com',
  'git status',
])('harmless commands still pass Locked rules: %s', (command) => {
  expect(lockedDeny('bash', { command })).toBeUndefined();
});
test.each(['read', 'write', 'edit'])('file tool %s uses the same canonical checks', (tool) => {
  expect(lockedDeny(tool, { path: '/Users/Name/.SSH/config' })).toContain('password, key');
  expect(
    lockedDeny(tool, { path: '/Users/Name/Library/Application Support/AlexAgent/app.sqlite' }),
  ).toContain('own data');
});
