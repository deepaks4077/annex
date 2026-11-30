import type { MemoryLine } from '@alexagent/protocol';
import { expect, expectTypeOf, test } from 'bun:test';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import ts from 'typescript';
import type {
  LineCounts,
  MemoryPort,
  RequestBlocks,
  RunSnapshot,
  SeenSet,
} from '../src/harness/memory-port.ts';
import { tempDir } from './helpers.ts';

type TypeIdentity<Shape> = <T>() => T extends Shape ? 1 : 2;
// Check keys explicitly because removing an optional field can leave the types assignable.
type Equal<Actual, Expected> = [TypeIdentity<keyof Actual>, TypeIdentity<Actual>] extends [
  TypeIdentity<keyof Expected>,
  TypeIdentity<Expected>,
]
  ? true
  : false;

test('a minimal stand-in implements MemoryPort and can be called synchronously', () => {
  const standIn = {
    requestBlocks: () => ({ frozen: { items: [] }, seen: 'off' }),
    recordSeen: () => undefined,
    markWebPage: () => undefined,
  } satisfies MemoryPort;
  const port: MemoryPort = standIn;
  type AsyncStandIn = Omit<typeof standIn, 'requestBlocks'> & {
    requestBlocks(): Promise<RequestBlocks>;
  };
  type AsyncWriter<Method extends 'recordSeen' | 'markWebPage'> = Omit<MemoryPort, Method> &
    Record<Method, () => Promise<undefined>>;

  // @ts-expect-error A stand-in must implement markWebPage too.
  expectTypeOf<Omit<typeof standIn, 'markWebPage'>>().toExtend<MemoryPort>();
  // @ts-expect-error requestBlocks must return the blocks synchronously.
  expectTypeOf<AsyncStandIn>().toExtend<MemoryPort>();
  // @ts-expect-error The hook needs recordSeen to finish before the request is sent.
  expectTypeOf<AsyncWriter<'recordSeen'>>().toExtend<MemoryPort>();
  // @ts-expect-error The bridge needs markWebPage to finish before it starts the fetch.
  expectTypeOf<AsyncWriter<'markWebPage'>>().toExtend<MemoryPort>();

  const blocks = port.requestBlocks('conversation', {});
  expect(blocks).toEqual({ frozen: { items: [] }, seen: 'off' });
  expect(port.recordSeen('conversation', 'request', blocks.seen)).toBeUndefined();
  expect(port.markWebPage('conversation', '2026-11-30T00:00:00.000Z')).toBeUndefined();
});

test('MemoryPort methods match the documented parameters and return types', () => {
  type RequestParams = [conversationId: string, at: { requestId?: string; frozen?: RunSnapshot }];
  type SeenParams = [
    conversationId: string,
    requestId: string,
    seen: SeenSet,
    line?: LineCounts | undefined,
  ];
  type WebPageParams = [conversationId: string, at: string];

  expectTypeOf<
    Equal<Parameters<MemoryPort['requestBlocks']>, RequestParams>
  >().toEqualTypeOf<true>();
  expectTypeOf<ReturnType<MemoryPort['requestBlocks']>>().toEqualTypeOf<RequestBlocks>();
  expectTypeOf<Equal<Parameters<MemoryPort['recordSeen']>, SeenParams>>().toEqualTypeOf<true>();
  expectTypeOf<ReturnType<MemoryPort['recordSeen']>>().toEqualTypeOf<undefined>();
  expectTypeOf<Equal<Parameters<MemoryPort['markWebPage']>, WebPageParams>>().toEqualTypeOf<true>();
  expectTypeOf<ReturnType<MemoryPort['markWebPage']>>().toEqualTypeOf<undefined>();
});

test('requestBlocks takes both optional inputs, including frozen', () => {
  type Input = Parameters<MemoryPort['requestBlocks']>[1];
  expectTypeOf<Equal<Input, { requestId?: string; frozen?: RunSnapshot }>>().toEqualTypeOf<true>();
  expectTypeOf<Equal<Input, { requestId?: string }>>().toEqualTypeOf<false>();
});

test('SeenSet accepts only a version map or off', () => {
  expectTypeOf<SeenSet>().toEqualTypeOf<Record<string, number> | 'off'>();
  expectTypeOf<{ m_1: number }>().toExtend<SeenSet>();
  expectTypeOf<'off'>().toExtend<SeenSet>();
  // @ts-expect-error No other string marks the memory state.
  expectTypeOf<'on'>().toExtend<SeenSet>();
  // @ts-expect-error Versions are numeric.
  expectTypeOf<{ m_1: string }>().toExtend<SeenSet>();
});

test('RunSnapshot and RequestBlocks match the documented fields', () => {
  type SnapshotItem = { id: string; version: number };
  expectTypeOf<RunSnapshot['items'][number]>().toEqualTypeOf<SnapshotItem>();
  expectTypeOf<RunSnapshot>().toEqualTypeOf<{ requestId?: string; items: SnapshotItem[] }>();
  expectTypeOf<RequestBlocks>().toEqualTypeOf<{
    snapshot?: string;
    changes?: string;
    frozen: RunSnapshot;
    seen: SeenSet;
    line?: LineCounts;
  }>();
  expectTypeOf<{ frozen: RunSnapshot; seen: 'off' }>().toExtend<RequestBlocks>();
  // @ts-expect-error The next request needs the frozen snapshot.
  expectTypeOf<{ seen: 'off' }>().toExtend<RequestBlocks>();
  // @ts-expect-error The hook needs the seen set to record.
  expectTypeOf<{ frozen: RunSnapshot }>().toExtend<RequestBlocks>();
});

test('LineCounts matches the three count fields of the protocol changed line', () => {
  type ChangedLine = Extract<MemoryLine, { kind: 'changed' }>;
  expectTypeOf<LineCounts>().toEqualTypeOf<Omit<ChangedLine, 'kind' | 'id' | 'requestId'>>();
  expectTypeOf<LineCounts>().toEqualTypeOf<{ added: number; changed: number; forgotten: number }>();
});

type ImportKind = 'type' | 'import' | 'require';
type Loader = 'import' | 'require' | 'import.meta.require' | 'module.require';
type ModuleLoad =
  | { kind: ImportKind; specifier: string; hasCreateRequire: boolean }
  | { kind: 'violation'; reason: string };

function loaderOf(callee: ts.Expression): Loader | undefined {
  while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
  if (callee.kind === ts.SyntaxKind.ImportKeyword) return 'import';
  if (ts.isIdentifier(callee) && callee.text === 'require') return 'require';
  if (ts.isPropertyAccessExpression(callee)) {
    if (callee.name.text !== 'require') return;
  } else if (
    !ts.isElementAccessExpression(callee) ||
    !ts.isStringLiteralLike(callee.argumentExpression) ||
    callee.argumentExpression.text !== 'require'
  ) {
    return;
  }
  const target = callee.expression;
  if (ts.isIdentifier(target) && target.text === 'module') return 'module.require';
  if (ts.isMetaProperty(target) && target.keywordToken === ts.SyntaxKind.ImportKeyword) {
    return 'import.meta.require';
  }
}

function exposesCreateRequire(name: string): boolean {
  // The module's default export and Module also expose createRequire.
  return name === 'createRequire' || name === 'default' || name === 'Module';
}

function includesCreateRequire(specifiers: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[]) {
  return specifiers.some(({ name, propertyName }) =>
    exposesCreateRequire((propertyName ?? name).text),
  );
}

function onlyTypeSpecifiers(specifiers: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[]) {
  return specifiers.length > 0 && specifiers.every((specifier) => specifier.isTypeOnly);
}

function moduleLoads(file: string): ModuleLoad[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const loads: ModuleLoad[] = [];

  function addLoad(node: ts.Node | undefined, kind: ImportKind, hasCreateRequire: boolean) {
    if (!node || !ts.isStringLiteralLike(node)) return;
    loads.push({ kind, specifier: node.text, hasCreateRequire });
  }

  function addCall(loader: Loader, specifier: ts.Expression | undefined) {
    if (specifier && ts.isStringLiteralLike(specifier)) {
      addLoad(specifier, loader === 'import' ? 'import' : 'require', true);
    } else {
      loads.push({ kind: 'violation', reason: `nonliteral ${loader}()` });
    }
  }

  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const typeOnly =
        clause?.phaseModifier === ts.SyntaxKind.TypeKeyword ||
        (clause?.name === undefined &&
          bindings !== undefined &&
          ts.isNamedImports(bindings) &&
          onlyTypeSpecifiers(bindings.elements));
      const hasCreateRequire =
        clause?.name !== undefined ||
        (bindings !== undefined &&
          (ts.isNamespaceImport(bindings) || includesCreateRequire(bindings.elements)));
      addLoad(node.moduleSpecifier, typeOnly ? 'type' : 'import', hasCreateRequire);
    } else if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      const typeOnly =
        node.isTypeOnly ||
        (clause !== undefined && ts.isNamedExports(clause) && onlyTypeSpecifiers(clause.elements));
      const hasCreateRequire =
        !clause || ts.isNamespaceExport(clause) || includesCreateRequire(clause.elements);
      addLoad(node.moduleSpecifier, typeOnly ? 'type' : 'import', hasCreateRequire);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const specifier = node.moduleReference.expression;
      if (node.isTypeOnly) addLoad(specifier, 'type', true);
      else addCall('require', specifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const name = node.qualifier;
      const hasCreateRequire = !name || !ts.isIdentifier(name) || exposesCreateRequire(name.text);
      addLoad(node.argument.literal, 'type', hasCreateRequire);
    } else if (ts.isCallExpression(node)) {
      const loader = loaderOf(node.expression);
      if (loader) addCall(loader, node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return loads;
}

function resolveImport(
  file: string,
  specifier: string,
  kind: ImportKind,
  typeOptions: (file: string) => ts.CompilerOptions,
): string | undefined {
  // Strip query/hash suffixes and preserve the leading # in package import aliases.
  const moduleId = specifier.replace(/(?<=.)[?#].*$/, '');
  if (kind === 'type') {
    const { resolvedModule } = ts.resolveModuleName(
      moduleId,
      file,
      typeOptions(file),
      ts.sys,
      undefined,
      undefined,
      ts.ModuleKind.ESNext,
    );
    if (resolvedModule) return realpathSync(resolvedModule.resolvedFileName);
  }
  try {
    const resolved =
      kind === 'require'
        ? createRequire(file).resolve(moduleId)
        : Bun.resolveSync(moduleId, dirname(file));
    return isAbsolute(resolved) ? realpathSync(resolved) : resolved;
  } catch {
    // Unresolved paths do not contribute an edge. TypeScript checks ordinary imports separately.
  }
}

const sourceGlob = new Bun.Glob('**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}');

function boundaryViolations(repoRoot: string): string[] {
  const repo = realpathSync(repoRoot);
  const src = join(repo, 'apps/server/src');
  const roots = [join(src, 'harness'), join(src, 'tools')];
  const memoryDir = join(src, 'memory');
  const memoryTypes = join(memoryDir, 'types.ts');
  const optionsByConfig = new Map<string, ts.CompilerOptions>();
  const visitedThroughTypes = new Set<string>();
  const visitedThroughValues = new Set<string>();
  const violations: string[] = [];

  function typeOptions(file: string): ts.CompilerOptions {
    const config = ts.findConfigFile(dirname(file), (path) => ts.sys.fileExists(path));
    if (!config) return { moduleResolution: ts.ModuleResolutionKind.Bundler };
    const cached = optionsByConfig.get(config);
    if (cached) return cached;
    const parsed = ts.getParsedCommandLineOfConfigFile(config, undefined, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(diagnostic) {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      },
    });
    if (!parsed) throw new Error(`Could not read compiler options from ${config}`);
    optionsByConfig.set(config, parsed.options);
    return parsed.options;
  }

  function visit(file: string, chain: string[], erased: boolean) {
    // A relay reached only for its types can also be reached at runtime through another path.
    const visited = erased ? visitedThroughTypes : visitedThroughValues;
    if (visited.has(file)) return;
    visited.add(file);
    const nextChain = [...chain, relative(repo, file)];

    for (const load of moduleLoads(file)) {
      if (load.kind === 'violation') {
        violations.push(`${nextChain.join(' -> ')}: ${load.reason}`);
        continue;
      }
      const resolved = resolveImport(file, load.specifier, load.kind, typeOptions);
      if (load.hasCreateRequire && (resolved === 'module' || resolved === 'node:module')) {
        violations.push(`${nextChain.join(' -> ')}: createRequire from ${load.specifier}`);
        continue;
      }
      if (!resolved?.startsWith(repo + sep)) continue;
      const repoPath = relative(repo, resolved);
      if (repoPath.split(sep).includes('node_modules')) continue;
      const erasedPath = erased || load.kind === 'type';
      if (resolved.startsWith(memoryDir + sep) && !(erasedPath && resolved === memoryTypes)) {
        violations.push(`${[...nextChain, repoPath].join(' -> ')} (${load.specifier})`);
        continue;
      }
      if (sourceGlob.match(repoPath)) visit(resolved, nextChain, erasedPath);
    }
  }

  for (const root of roots) {
    for (const file of sourceGlob.scanSync({ cwd: root, absolute: true, dot: true })) {
      visit(file, [], false);
    }
  }
  return violations;
}

test('harness and tools cannot reach Memory implementation files', () => {
  expect(boundaryViolations(join(import.meta.dirname, '../../..'))).toEqual([]);
});

function boundaryFixture(files: Record<string, string>): string {
  const repo = tempDir('memory-boundary-');
  for (const root of ['harness', 'tools']) {
    mkdirSync(join(repo, 'apps/server/src', root), { recursive: true });
  }
  for (const [name, contents] of Object.entries(files)) {
    const file = join(repo, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  return repo;
}

test('the boundary follows local imports, re-exports, and literal loads through aliases', () => {
  const repo = boundaryFixture({
    'apps/server/package.json': JSON.stringify({
      imports: {
        '#finish': { import: './src/runtime/empty.ts', require: './src/runtime/finish.ts' },
      },
    }),
    'apps/server/tsconfig.json': JSON.stringify({
      compilerOptions: { paths: { '@fixture/memory': ['./src/memory/stub.ts'] } },
    }),
    'apps/server/src/harness/entry.ts': "import '../runtime/forward.ts';",
    'apps/server/src/runtime/forward.ts': "export * from './relay.ts';",
    'apps/server/src/runtime/relay.ts': "export const load = () => import('./load.ts');",
    'apps/server/src/runtime/load.ts': "require('#finish');",
    'apps/server/src/runtime/empty.ts': 'export {};',
    'apps/server/src/runtime/finish.ts': "export * from '@fixture/memory';",
    'apps/server/src/memory/stub.ts': 'export const stub = true;',
  });
  expect(boundaryViolations(repo)).toEqual([
    'apps/server/src/harness/entry.ts -> apps/server/src/runtime/forward.ts -> ' +
      'apps/server/src/runtime/relay.ts -> apps/server/src/runtime/load.ts -> apps/server/src/runtime/finish.ts -> ' +
      'apps/server/src/memory/stub.ts (@fixture/memory)',
  ]);
});

test('the boundary rejects nonliteral loads in harness and tools', () => {
  const repo = boundaryFixture({
    'apps/server/src/harness/entry.ts': 'const target = "node:fs"; import(target);',
    'apps/server/src/tools/nested/entry.ts': 'const target = "node:path"; require(target);',
  });
  expect(boundaryViolations(repo)).toEqual([
    'apps/server/src/harness/entry.ts: nonliteral import()',
    'apps/server/src/tools/nested/entry.ts: nonliteral require()',
  ]);
});

test('the boundary rejects a computed import in a reachable sibling', () => {
  const repo = boundaryFixture({
    'apps/server/src/harness/entry.ts': "import '../runtime/relay.ts';",
    'apps/server/src/runtime/relay.ts': "const target = '../memory/stub.ts'; import(target);",
    'apps/server/src/memory/stub.ts': 'export const stub = true;',
  });
  expect(boundaryViolations(repo)).toEqual([
    'apps/server/src/harness/entry.ts -> apps/server/src/runtime/relay.ts: nonliteral import()',
  ]);
});

test('the boundary checks import.meta.require and module.require', () => {
  const repo = boundaryFixture({
    'apps/server/src/harness/entry.ts': `
      const target = '../memory/stub.ts';
      import.meta.require('node:fs');
      import.meta.require(target);
      import.meta.require('../memory/stub.ts');
    `,
    'apps/server/src/tools/entry.ts': `
      const target = '../memory/stub.ts';
      module.require(target);
      module.require('../memory/stub.ts');
    `,
    'apps/server/src/memory/stub.ts': 'export const stub = true;',
  });
  expect(boundaryViolations(repo)).toEqual([
    'apps/server/src/harness/entry.ts: nonliteral import.meta.require()',
    'apps/server/src/harness/entry.ts -> apps/server/src/memory/stub.ts (../memory/stub.ts)',
    'apps/server/src/tools/entry.ts: nonliteral module.require()',
    'apps/server/src/tools/entry.ts -> apps/server/src/memory/stub.ts (../memory/stub.ts)',
  ]);
});

test('the boundary refuses createRequire from module and node:module', () => {
  const repo = boundaryFixture({
    'apps/server/package.json': JSON.stringify({ imports: { '#loader': 'node:module' } }),
    'apps/server/src/harness/entry.ts': "import '../runtime/relay.ts';",
    'apps/server/src/runtime/relay.ts': `
      import { createRequire as makeRequire } from 'node:module';
      const load = makeRequire(import.meta.url);
      load('../memory/stub.ts');
    `,
    'apps/server/src/tools/entry.ts': `
      export { createRequire as createLoader } from '#loader';
      const { createRequire } = require('module');
      const load = createRequire(import.meta.url);
      load('../memory/stub.ts');
    `,
    'apps/server/src/memory/stub.ts': 'export const stub = true;',
  });
  expect(boundaryViolations(repo)).toEqual([
    'apps/server/src/harness/entry.ts -> apps/server/src/runtime/relay.ts: createRequire from node:module',
    'apps/server/src/tools/entry.ts: createRequire from #loader',
    'apps/server/src/tools/entry.ts: createRequire from module',
  ]);
});

test('the boundary permits erased imports and re-exports from memory/types.ts', () => {
  const repo = boundaryFixture({
    'apps/server/src/harness/entry.ts': `
      import type { MemoryToolPort } from '../memory/types.ts';
      import { type MemoryToolPort as Port } from '../memory/types.ts';
    `,
    'apps/server/src/tools/entry.ts': `
      export type { MemoryToolPort } from '../memory/types.ts';
      export { type MemoryToolPort as Port } from '../memory/types.ts';
    `,
    'apps/server/src/memory/types.ts': 'export type MemoryToolPort = { propose(): void };',
  });
  expect(boundaryViolations(repo)).toEqual([]);
});

test('the boundary rejects type imports from other Memory files and value imports from types.ts', () => {
  const repo = boundaryFixture({
    'apps/server/package.json': JSON.stringify({
      imports: { '#stub': { types: './src/memory/stub.ts', import: './src/runtime/empty.ts' } },
    }),
    'apps/server/src/harness/entry.ts': "import type { Stub } from '#stub';",
    'apps/server/src/runtime/empty.ts': 'export {};',
    'apps/server/src/memory/stub.ts': 'export type Stub = { stub: true };',
    'apps/server/src/tools/entry.ts':
      "import { kind, type MemoryToolPort } from '../memory/types.ts';",
    'apps/server/src/memory/types.ts': `
      export const kind = 'memory';
      export type MemoryToolPort = { propose(): void };
    `,
  });
  expect(boundaryViolations(repo)).toEqual([
    'apps/server/src/harness/entry.ts -> apps/server/src/memory/stub.ts (#stub)',
    'apps/server/src/tools/entry.ts -> apps/server/src/memory/types.ts (../memory/types.ts)',
  ]);
});

test('the boundary follows relayed type re-exports to their source', () => {
  const repo = boundaryFixture({
    'apps/server/src/harness/entry.ts': "export type { Stub } from '../runtime/relay.ts';",
    'apps/server/src/runtime/relay.ts': "export type { Stub } from '../memory/stub.ts';",
    'apps/server/src/memory/stub.ts': 'export type Stub = { stub: true };',
  });
  expect(boundaryViolations(repo)).toEqual([
    'apps/server/src/harness/entry.ts -> apps/server/src/runtime/relay.ts -> ' +
      'apps/server/src/memory/stub.ts (../memory/stub.ts)',
  ]);
});

test('a value import may reach memory/types.ts through a type-only re-export', () => {
  const repo = boundaryFixture({
    'apps/server/src/harness/entry.ts':
      "export type { MemoryToolPort } from '../runtime/relay.ts';",
    'apps/server/src/tools/entry.ts': "import '../runtime/relay.ts';",
    'apps/server/src/runtime/relay.ts': "export type { MemoryToolPort } from '../memory/types.ts';",
    'apps/server/src/memory/types.ts': 'export type MemoryToolPort = { propose(): void };',
  });
  expect(boundaryViolations(repo)).toEqual([]);
});

test('a helper imported for a constant may re-export port types but cannot re-export implementation types', () => {
  const repo = boundaryFixture({
    'apps/server/src/harness/entry.ts': "import { label } from '../runtime/port-relay.ts';",
    'apps/server/src/tools/entry.ts': "import { label } from '../runtime/stub-relay.ts';",
    'apps/server/src/runtime/port-relay.ts': `
      export const label = 'port';
      export type { MemoryToolPort } from '../memory/types.ts';
    `,
    'apps/server/src/runtime/stub-relay.ts': `
      export const label = 'stub';
      export type { Stub } from '../memory/stub.ts';
    `,
    'apps/server/src/memory/types.ts': 'export type MemoryToolPort = { propose(): void };',
    'apps/server/src/memory/stub.ts': 'export type Stub = { stub: true };',
  });
  expect(boundaryViolations(repo)).toEqual([
    'apps/server/src/tools/entry.ts -> apps/server/src/runtime/stub-relay.ts -> ' +
      'apps/server/src/memory/stub.ts (../memory/stub.ts)',
  ]);
});

test('a type-only import also erases later value edges on its path', () => {
  const repo = boundaryFixture({
    'apps/server/src/harness/entry.ts': "import { type PortName } from '../runtime/relay.ts';",
    'apps/server/src/runtime/relay.ts': `
      import { kind } from '../memory/types.ts';
      export type PortName = typeof kind;
    `,
    'apps/server/src/memory/types.ts': "export const kind = 'memory';",
  });
  expect(boundaryViolations(repo)).toEqual([]);
});
