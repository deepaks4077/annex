// @ts-check
import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const piImports = {
  group: ['@earendil-works/*'],
  message: 'Only apps/server/src/harness may import Pi.',
};
// Use a slash escape that also works inside an esquery regex selector.
const gateSpecifier = '^(?:[^?#]*\\x2f)?gate(?:\\.[cm]?[jt]sx?)?(?:[?#].*)?$';
const ticketImports = {
  regex: gateSpecifier,
  importNames: ['issueTicket', 'allowEverything'],
  message: 'Only approvals and tests may import ticket issuers.',
};
const webImports = {
  group: ['@alexagent/server', '@earendil-works/*'],
  message: 'The UI imports only @alexagent/protocol.',
};
const testFiles = ['**/{test,tests,__tests__}/**', '**/*.{test,spec}.{ts,tsx}'];
const ticketAssertion = {
  selector:
    ":matches(TSAsExpression, TSTypeAssertion) > TSTypeReference:matches([typeName.name='AllowedCall'], [typeName.right.name='AllowedCall'])",
  message: 'Only approvals may create an AllowedCall.',
};
const ticketDynamicImport = {
  selector: `ImportExpression:matches([source.value=/${gateSpecifier}/], [source.type='TemplateLiteral'][source.expressions.length=0][source.quasis.0.value.cooked=/${gateSpecifier}/])`,
  message: 'Only approvals and tests may dynamically import a gate module.',
};
const processSyntax = [
  {
    selector: 'ImportDeclaration[source.value=/^(node:)?child_process$/]',
    message: 'Only tools/sandbox may start processes.',
  },
  {
    selector: "MemberExpression[object.name='Bun'][property.name=/^(spawn|spawnSync|\\$)$/]",
    message: 'Only tools/sandbox may start processes.',
  },
];
const processExemptions = [
  'apps/server/src/approvals/**',
  'apps/server/src/tools/sandbox/**',
  'apps/server/src/cli/open.ts',
];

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
    files: ['**/*.{ts,tsx}'],
    rules: { 'no-restricted-syntax': ['error', ticketAssertion] },
  },
  {
    files: ['**/*.{ts,tsx}'],
    ignores: [...testFiles, 'apps/server/src/approvals/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [ticketImports] }],
      'no-restricted-syntax': ['error', ticketAssertion, ticketDynamicImport],
    },
  },
  {
    files: ['apps/server/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['apps/server/**/*.{ts,tsx}'],
    ignores: ['apps/server/src/harness/**', 'apps/server/test/**'],
    rules: {
      // Flat config replaces the complete rule, so server and web product code list both guards.
      'no-restricted-imports': ['error', { patterns: [piImports] }],
    },
  },
  {
    files: ['apps/server/**/*.{ts,tsx}'],
    ignores: [...testFiles, 'apps/server/src/harness/**', 'apps/server/src/approvals/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [piImports, ticketImports] }],
    },
  },
  {
    files: ['apps/server/src/approvals/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': ['error', ...processSyntax],
    },
  },
  {
    // code rule: sandbox code starts processes.
    files: ['apps/server/src/**/*.{ts,tsx}'],
    ignores: processExemptions,
    rules: {
      'no-restricted-syntax': ['error', ...processSyntax, ticketAssertion],
    },
  },
  {
    files: ['apps/server/src/**/*.{ts,tsx}'],
    ignores: [...processExemptions, ...testFiles],
    rules: {
      'no-restricted-syntax': ['error', ...processSyntax, ticketAssertion, ticketDynamicImport],
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // D4: the browser app only knows the protocol package.
      'no-restricted-imports': ['error', { patterns: [webImports] }],
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    ignores: testFiles,
    rules: {
      'no-restricted-imports': ['error', { patterns: [webImports, ticketImports] }],
    },
  },
);
