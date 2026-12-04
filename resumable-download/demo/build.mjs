// Bundles the React demo. Run after the library build (it inlines the built worker).
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
const workerCode = readFileSync(new URL('../dist/worker.js', import.meta.url), 'utf8');
await build({
  entryPoints: [new URL('./react/App.jsx', import.meta.url).pathname],
  bundle: true, format: 'esm', jsx: 'automatic', minify: true,
  outfile: new URL('./react/app.js', import.meta.url).pathname,
  define: { __WORKER_SOURCE__: JSON.stringify(workerCode), 'process.env.NODE_ENV': '"production"' },
});
console.log('built demo/react/app.js');
