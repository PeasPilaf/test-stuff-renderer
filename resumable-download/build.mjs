// Builds dist/: the worker first (so it can be inlined), then the page bundles, then .d.ts files.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist');

const common = { bundle: true, target: 'es2022', logLevel: 'warning', legalComments: 'none' };

const worker = await build({ ...common, entryPoints: ['src/worker/main.ts'], format: 'iife', minify: true, write: false });
const workerCode = worker.outputFiles[0].text;
writeFileSync('dist/worker.js', workerCode);

const define = { __WORKER_SOURCE__: JSON.stringify(workerCode) };
await build({ ...common, entryPoints: ['src/index.ts'], format: 'esm', outfile: 'dist/index.js', define });
await build({
  ...common,
  entryPoints: ['src/index.ts'],
  format: 'iife',
  globalName: 'ResumableDownload',
  outfile: 'dist/index.global.js',
  define,
});
await build({ ...common, entryPoints: ['src/react.ts'], format: 'esm', outfile: 'dist/react.js', external: ['react', './index'] });

execFileSync('npx', ['tsc', '--emitDeclarationOnly', '--outDir', 'dist'], { stdio: 'inherit' });
console.log('built dist/: index.js, index.global.js, react.js, worker.js (+ .d.ts)');
