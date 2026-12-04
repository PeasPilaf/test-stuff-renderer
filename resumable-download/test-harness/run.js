#!/usr/bin/env node
'use strict';
// Adversarial test runner for resumable-download.
//   node run.js                 run every scenario against ../dist
//   node run.js s03 s17         run selected scenarios
//   node run.js --list          list scenario names
//   node run.js --stub          run against the naive stub in ./stub
// See README.md for all flags.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer, precomputeAll } = require('./server');

// kit reads HARNESS_BROWSER when loaded, so parse --browser first.
if (process.argv.includes('--browser')) process.env.HARNESS_BROWSER = process.argv[process.argv.indexOf('--browser') + 1];
const { TestCtx, Fail, Skip, BROWSER } = require('./kit');
const { scenarios } = require('./scenarios');

function parseArgs(argv) {
  const a = { names: [], list: false, stub: false, verbose: false, lib: null, port: 0, skipHuge: false, timeoutScale: 1 };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--list' || x === '-l') a.list = true;
    else if (x === '--stub') a.stub = true;
    else if (x === '--verbose' || x === '-v') a.verbose = true;
    else if (x === '--lib') a.lib = argv[++i];
    else if (x === '--port') a.port = Number(argv[++i]);
    else if (x === '--skip-huge') a.skipHuge = true;
    else if (x === '--timeout-scale') a.timeoutScale = Number(argv[++i]) || 1;
    else if (x === '--help' || x === '-h') a.help = true;
    else if (x === '--browser') process.env.HARNESS_BROWSER = argv[++i];
    else if (x.startsWith('-')) { console.error('unknown flag ' + x); process.exit(2); }
    else a.names.push(...x.split(',').filter(Boolean));
  }
  const env = process.env;
  if (env.HARNESS_LIB === 'stub') a.stub = true;
  if (env.HARNESS_LIB_DIR) a.lib = env.HARNESS_LIB_DIR;
  if (env.HARNESS_PORT) a.port = Number(env.HARNESS_PORT);
  if (env.HARNESS_SKIP_HUGE === '1') a.skipHuge = true;
  if (env.HARNESS_TIMEOUT_SCALE) a.timeoutScale = Number(env.HARNESS_TIMEOUT_SCALE) || 1;
  if (env.HARNESS_VERBOSE === '1') a.verbose = true;
  return a;
}

async function runOne(def, srv, opts, tmpRoot) {
  const t = new TestCtx({ name: def.name, srv, def, verbose: opts.verbose, tmpRoot });
  const t0 = Date.now();
  const limit = Math.round((def.timeout || 120000) * opts.timeoutScale);
  let timer;
  let result;
  try {
    await Promise.race([
      def.run(t),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Fail(`scenario exceeded its ${Math.round(limit / 1000)}s time limit (while: ${t.phase})`)), limit); }),
    ]);
    result = { ok: true };
  } catch (e) {
    if (e instanceof Skip) result = { ok: true, skipped: e.message };
    else result = { ok: false, reason: e instanceof Fail ? e.message : `harness/runtime error: ${String(e && (e.stack || e.message) || e).split('\n').slice(0, 3).join(' | ')}` };
  } finally {
    clearTimeout(timer);
  }
  // Collect state-invariant violations from all open pages, then tear down.
  try {
    for (const b of t.contexts) for (const p of b.pages) if (!p.closed) await Promise.race([p.collect(), new Promise((r) => setTimeout(r, 3000))]);
  } catch {}
  if (opts.verbose && !result.ok) {
    for (const b of t.contexts) for (const p of b.pages) if (p.consoleLines.length) console.log(`    [console ${p.label}]\n      ` + p.consoleLines.slice(-15).join('\n      '));
  }
  await Promise.race([t.cleanup(), new Promise((r) => setTimeout(r, 20000))]);
  if (result.ok && t.violations.size) {
    result = { ok: false, reason: [...t.violations][0] + (t.violations.size > 1 ? ` (+${t.violations.size - 1} more)` : '') };
  }
  result.ms = Date.now() - t0;
  return result;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8'));
    return 0;
  }
  if (opts.list) { for (const s of scenarios) console.log(s.name); return 0; }
  let selected = scenarios;
  if (opts.names.length) {
    const unknown = opts.names.filter((n) => !scenarios.some((s) => s.name === n));
    if (unknown.length) { console.error('unknown scenario(s): ' + unknown.join(', ')); return 2; }
    selected = scenarios.filter((s) => opts.names.includes(s.name));
  } else if (opts.skipHuge) selected = scenarios.filter((s) => !s.huge);

  const libDir = opts.lib ? path.resolve(opts.lib) : opts.stub ? path.join(__dirname, 'stub') : path.resolve(__dirname, '..', 'dist');
  if (!fs.existsSync(path.join(libDir, 'index.js'))) {
    console.error(`library not found: ${path.join(libDir, 'index.js')} (run "npm run build" in resumable-download/, or use --stub)`);
    return 2;
  }
  precomputeAll((m) => console.log(m));
  const srv = await startServer({ port: opts.port, libDir, scenarios });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-harness-'));
  console.log(`browser: ${BROWSER}`);
  console.log(`library: ${libDir}`);
  console.log(`server:  http://localhost:${srv.port}/  (${selected.length} scenario${selected.length === 1 ? '' : 's'})\n`);

  const t0 = Date.now();
  const results = [];
  for (const def of selected) {
    const r = await runOne(def, srv, opts, tmpRoot);
    results.push({ name: def.name, ...r });
    const secs = (r.ms / 1000).toFixed(1).padStart(6);
    console.log(`${r.skipped ? 'SKIP' : r.ok ? 'PASS' : 'FAIL'}  ${def.name}  ${secs}s${r.skipped ? '  ' + r.skipped : r.ok ? '' : '  ' + r.reason}`);
  }
  await srv.close();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}

  const failed = results.filter((r) => !r.ok);
  const skipped = results.filter((r) => r.skipped).length;
  console.log(`\n${results.length - failed.length - skipped}/${results.length} passed, ${failed.length} failed, ${skipped} skipped  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  if (failed.length) console.log('failed: ' + failed.map((r) => r.name).join(' '));
  return failed.length ? 1 : 0;
}

main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(2); });
