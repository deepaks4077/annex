import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { ESLint } from 'eslint';

const productPaths = [
  ['apps/server/src/harness/x.ts', '../approvals/gate'],
  ['apps/server/src/memory/x.ts', '../approvals/gate'],
  ['apps/web/src/x.ts', '../../server/src/approvals/gate'],
  ['packages/protocol/src/x.ts', '../../../apps/server/src/approvals/gate'],
] as const;
const approvalsPath = 'apps/server/src/approvals/x.ts';
const testPath = 'apps/server/test/x.ts';
const webTsxPath = 'apps/web/src/x.tsx';

const eslint = new ESLint({
  cwd: resolve(import.meta.dir, '../../..'),
  // The probes are virtual. Keep all repository rules and give the type-aware parser a project.
  overrideConfig: {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            ...productPaths.map(([path]) => path),
            approvalsPath,
            testPath,
            webTsxPath,
          ],
          defaultProject: 'tsconfig.base.json',
        },
      },
    },
  },
});

async function restricted(filePath: string, source: string) {
  const [result] = await eslint.lintText(source, { filePath });
  if (!result) throw new Error(`ESLint skipped ${filePath}`);
  expect(result.messages.filter(({ fatal }) => fatal)).toEqual([]);
  return result.messages.filter(({ ruleId }) => ruleId?.startsWith('no-restricted-'));
}

test('ticket issuers and assertions are restricted throughout product TypeScript', async () => {
  const extensions = ['', '.ts', '.js', '.mjs', '.tsx'];
  const names = extensions.flatMap((_, i) => [`issue${String(i)}`, `allow${String(i)}`]);
  for (const [path, gate] of productPaths) {
    const imports = extensions.map(
      (extension, i) =>
        `import { issueTicket as issue${String(i)}, allowEverything as allow${String(i)} } from '${gate}${extension}';`,
    );
    const messages = await restricted(
      path,
      [
        ...imports,
        `import type { AllowedCall } from '${gate}.ts';`,
        'export const cast = (value: unknown) => value as AllowedCall;',
        'export const angle = (value: unknown) => <AllowedCall>value;',
        `export { ${names.join(', ')} };`,
      ].join('\n'),
    );
    const forbiddenImports = messages.filter(({ ruleId }) => ruleId === 'no-restricted-imports');
    expect(forbiddenImports.map(({ line }) => line)).toEqual(
      extensions.flatMap((_, i) => [i + 1, i + 1]),
    );
    expect(forbiddenImports.every(({ message }) => message.includes('ticket issuers'))).toBe(true);
    expect(
      messages.filter(({ ruleId }) => ruleId === 'no-restricted-syntax').map(({ line }) => line),
    ).toEqual([7, 8]);
  }
  expect(
    (
      await restricted(
        webTsxPath,
        `
    export { issueTicket } from '../../server/src/approvals/gate.js';
    import type { AllowedCall } from '../../server/src/approvals/gate.ts';
    export const cast = (value: unknown) => value as AllowedCall;
  `,
      )
    ).map(({ ruleId }) => ruleId),
  ).toEqual(['no-restricted-imports', 'no-restricted-syntax']);
});

test('the ticket exceptions preserve Pi, process and browser import restrictions', async () => {
  const ticketCode = (path: string) => `
    import { issueTicket, allowEverything } from '${path}.js';
    import type { AllowedCall } from '${path}.ts';
    export const cast = (value: unknown) => value as AllowedCall;
    export const load = () => import('${path}.js');
    export { issueTicket, allowEverything };
  `;
  expect(await restricted(approvalsPath, ticketCode('./gate'))).toEqual([]);
  expect(
    (await restricted(testPath, ticketCode('../src/approvals/gate'))).map(({ ruleId }) => ruleId),
  ).toEqual(['no-restricted-syntax']);
  const previousRules = await restricted(
    'apps/server/src/memory/x.ts',
    `
    export { Harness } from '@earendil-works/pi-durable';
    import { exec } from 'node:child_process';
    export const processLauncher = exec;
  `,
  );
  expect(previousRules.map(({ ruleId }) => ruleId)).toEqual([
    'no-restricted-imports',
    'no-restricted-syntax',
  ]);
  expect(
    await restricted(
      'apps/server/src/harness/x.ts',
      "export { Harness } from '@earendil-works/pi-durable';",
    ),
  ).toEqual([]);
  expect(
    (await restricted('apps/web/src/x.ts', "export { anything } from '@alexagent/server';")).map(
      ({ ruleId }) => ruleId,
    ),
  ).toEqual(['no-restricted-imports']);
});

test('gate import guards catch noncanonical paths and literal dynamic imports', async () => {
  for (const [path, gate] of productPaths) {
    const folder = gate.slice(0, -'/gate'.length);
    const repeatedSlash = `${folder}//gate.ts`;
    const redundantSegment = `${folder}/x/../gate.ts`;
    const messages = await restricted(
      path,
      [
        `import { issueTicket } from '${repeatedSlash}';`,
        `import { allowEverything } from '${redundantSegment}';`,
        `export const load = () => import('${gate}');`,
        `export const loadOther = () => import('${redundantSegment}');`,
        `export const loadTemplate = () => import(\`${repeatedSlash}\`);`,
        'export { issueTicket, allowEverything };',
      ].join('\n'),
    );
    expect(messages.map(({ ruleId, line }) => [ruleId, line])).toEqual([
      ['no-restricted-imports', 1],
      ['no-restricted-imports', 2],
      ['no-restricted-syntax', 3],
      ['no-restricted-syntax', 4],
      ['no-restricted-syntax', 5],
    ]);
  }
});

test('gate import guards match the filename before query and hash suffixes', async () => {
  for (const [path, gate] of productPaths) {
    const query = `${gate}.ts?probe=1`;
    const hash = `${gate}#x`;
    const unrelated = `${gate}-other.ts?watch=/gate.ts`;
    const messages = await restricted(
      path,
      [
        `import { issueTicket } from '${query}';`,
        `import { allowEverything } from '${hash}';`,
        `export const loadQuery = () => import('${query}');`,
        `export const loadHash = () => import('${hash}');`,
        `export const loadOther = () => import('${unrelated}');`,
        'export { issueTicket, allowEverything };',
      ].join('\n'),
    );
    expect(messages.map(({ ruleId, line }) => [ruleId, line])).toEqual([
      ['no-restricted-imports', 1],
      ['no-restricted-imports', 2],
      ['no-restricted-syntax', 3],
      ['no-restricted-syntax', 4],
    ]);
  }
});
