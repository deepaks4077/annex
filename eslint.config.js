// @ts-check
import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '.data/**', 'docs/**', '*.config.js'] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/no-confusing-void-expression': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
    },
  },
  {
    files: ['apps/server/**/*.ts'],
    languageOptions: { globals: globals.node },
    rules: {
      // invariant 9: only harness/ talks to Pi Durable.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@earendil-works/*'],
              message: 'Only apps/server/src/harness may import Pi.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/server/src/harness/**/*.ts', 'apps/server/test/**/*.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    // code rule: only the sandbox and checkpoint code start processes.
    files: ['apps/server/src/**/*.ts'],
    ignores: [
      'apps/server/src/tools/sandbox/**',
      'apps/server/src/tools/checkpoints/**',
      'apps/server/src/cli/open.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportDeclaration[source.value=/^(node:)?child_process$/]',
          message: 'Only tools/sandbox and tools/checkpoints may start processes.',
        },
        {
          selector: "MemberExpression[object.name='Bun'][property.name=/^(spawn|spawnSync|\\$)$/]",
          message: 'Only tools/sandbox and tools/checkpoints may start processes.',
        },
      ],
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // D4: the browser app only knows the protocol package.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@alexagent/server', '@earendil-works/*'],
              message: 'The UI imports only @alexagent/protocol.',
            },
          ],
        },
      ],
    },
  },
);
