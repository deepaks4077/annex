import react from '@vitejs/plugin-react';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { defineConfig } from 'vite';

const api = 'http://127.0.0.1:4317';
// Resolve through the approved math dependency, not an undeclared direct dependency.
// The default export uses parse5; the browser export uses template.innerHTML, which
// reports CSP violations for KaTeX's inline styles before React can set DOM props.

let commit = '';
try {
  commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
} catch {
  // Source archives may have no Git metadata.
}

export default defineConfig({
  define: { __ALEXAGENT_COMMIT__: JSON.stringify(commit) },
  plugins: [
    react(),
    {
      name: 'assert-csp-safe-math-parser',
      generateBundle(_options, bundle) {
        const modules = Object.values(bundle).flatMap((output) =>
          output.type === 'chunk' ? Object.keys(output.modules) : [],
        );
        if (
          modules.some((id) => id.endsWith('/hast-util-from-html-isomorphic/lib/browser.js')) ||
          !modules.some((id) => id.endsWith('/hast-util-from-html-isomorphic/lib/index.js'))
        ) {
          this.error('Math must use the pure-JS HTML parser to preserve the strict CSP.');
        }
      },
    },
  ],
  resolve: {
    alias: [
      {
        find: /^hast-util-from-html-isomorphic$/,
        replacement: 'hast-util-from-html-isomorphic',
        customResolver(source, importer) {
          if (!importer) throw new Error('Expected the KaTeX parser importer');
          // Node resolution selects the default entry instead of the browser condition.
          return createRequire(importer).resolve(source);
        },
      },
    ],
  },
  server: {
    host: 'localhost',
    port: 5174,
    strictPort: true,
    // The server checks Host and Origin; it allows this dev origin (ALEXAGENT_DEV_ORIGIN).
    proxy: { '/api': { target: api }, '/healthz': { target: api } },
  },
  build: { sourcemap: true, assetsInlineLimit: 0 },
});
