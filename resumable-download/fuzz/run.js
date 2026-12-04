#!/usr/bin/env node
'use strict';
// Randomized fuzzer for resumable-download. See README.md.
//   node fuzz/run.js [--seed N] [--runs N] [--time SECONDS] [--browser chromium|firefox|webkit] [--verbose]
const fs = require('fs');
const os = require('os');
const path = require('path');
const playwright = require('playwright');
const { generate, applyOverride, materialize, assess } = require('./gen');
const { startServer } = require('./server');
const { runScenario } = require('./driver');
const { evaluate } = require('./oracle');

const MiB = 1024 * 1024;

function parseArgs(argv) {
  const a = { seed: null, runs: null, time: null, browser: 'chromium', verbose: false, lib: null, jobs: 1, inject: null, timeScale: 1, quiet: false, out: null, mode: null };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    const next = () => { if (i + 1 >= argv.length) { console.error(`missing value for ${x}`); process.exit(2); } return argv[++i]; };
    if (x === '--seed') a.seed = Number(next());
    else if (x === '--runs') a.runs = Number(next());
    else if (x === '--time') a.time = Number(next());
    else if (x === '--browser') a.browser = next();
    else if (x === '--verbose' || x === '-v') a.verbose = true;
    else if (x === '--lib') a.lib = next();
    else if (x === '--jobs' || x === '-j') a.jobs = Math.max(1, Number(next()) || 1);
    else if (x === '--inject') a.inject = next();
    else if (x === '--mode') a.mode = next();
    else if (x === '--timeout-scale') a.timeScale = Number(next()) || 1;
    else if (x === '--out') a.out = next();
    else if (x === '--describe') a.describe = true;
    else if (x === '--dump') a.dump = next();
    else if (x === '--override') { try { a.override = JSON.parse(next()); } catch (e) { console.error('--override needs JSON: ' + e.message); process.exit(2); } }
    else if (x === '--help' || x === '-h') a.help = true;
    else { console.error('unknown argument ' + x); process.exit(2); }
  }
  if (!['chromium', 'firefox', 'webkit'].includes(a.browser)) { console.error('--browser must be chromium, firefox or webkit'); process.exit(2); }
  if (a.inject && !['corrupt', 'crLie'].includes(a.inject)) { console.error('--inject must be corrupt or crLie'); process.exit(2); }
  if (a.seed !== null && !Number.isInteger(a.seed)) { console.error('--seed must be an integer'); process.exit(2); }
  if (a.runs === null && a.time === null) a.runs = a.seed !== null ? 1 : 20;
  return a;
}

const fmtB = (n) => n >= MiB ? (n / MiB).toFixed(1) + 'MiB' : n >= 1024 ? (n / 1024).toFixed(1) + 'KiB' : n + 'B';

function describe(sc) {
  const P = sc.personality, o = sc.options, pol = sc.policy;
  const jobs = sc.jobs.map((j) => {
    const sp = [];
    if (j.spec.size !== undefined) sp.push(j.truth.sizeWrong ? 'size(WRONG)' : 'size');
    if (j.spec.sha256) sp.push(j.truth.shaWrong ? 'sha256(WRONG)' : 'sha256');
    if (j.spec.chunks) sp.push(`chunks/${fmtB(j.spec.chunks.size)}${j.truth.chunksWrong ? '(WRONG)' : ''}`);
    if (j.spec.headers) sp.push('headers');
    const f = j.faults.map((x) => `${x.kind}:${x.p.toFixed(2)}`).join(',');
    const ch = j.change ? ` change:${j.change.kinds.join('+')}@${j.change.at.map((b) => fmtB(b)).join('/')}` : '';
    return `${j.key}{${fmtB(j.size)}${sp.length ? ' spec:' + sp.join('+') : ''}${f ? ' faults:' + f : ''}${ch}}`;
  }).join(' ');
  const pers = [
    P.ranges !== 'honor' && 'ranges=ignore', P.acceptRanges !== 'bytes' && `accept-ranges=${P.acceptRanges}`,
    `etag=${P.etag}`, `lm=${P.lastModified}`, P.clMode !== 'normal' && `cl=${P.clMode}`, P.encoding !== 'identity' && `enc=${P.encoding}`,
    P.crTotal !== 'size' && 'cr-total=*', P.rangeAdjust !== 'exact' && `range=${P.rangeAdjust}`, P.ifRange !== 'honor' && 'if-range=ignored',
    P.redirect !== 'none' && `redirect=${P.redirect}`, (P.host === 'cross' || P.redirect === 'cross302') && `cross-origin(cors=${P.cors})`,
    P.throttle && `throttle=${fmtB(P.throttle)}/s`, P.maxConcurrent && `max-conn=${P.maxConcurrent}`, P.head !== 'ok' && `head=${P.head}`, P.gone && 'gone',
  ].filter(Boolean).join(' ');
  const opts = `chunk=${fmtB(o.chunkSize || 8 * MiB)} conns=${o.connections}${o.maxConnectionsPerJob ? '/' + o.maxConnectionsPerJob : ''} storage=${o.storage} ${pol.whenNotResumable} retries=${pol.maxRetries} stall=${pol.stallTimeout}ms maxFileChanges=${pol.maxFileChanges}${sc.lib === 'global' ? ' lib=global' : ''}`;
  const acts = sc.actions.map((a) => `${a.type}${a.trigger.time !== undefined ? '@' + a.trigger.time + 'ms' : '@' + Math.round(a.trigger.progress * 100) + '%'}${sc.jobs.length > 1 ? '(' + sc.jobs[a.job].key + ')' : ''}`).join(',');
  const cls = sc.jobs.map((j) => { const x = assess(sc, j); return x.recoverable ? 'recoverable' : 'hostile(' + x.hostile.join(', ') + ')'; });
  const uniqCls = [...new Set(cls)];
  return `${uniqCls.length === 1 ? uniqCls[0] : cls.map((c, i) => 'j' + i + ':' + c).join(' ')}; ${opts}; server: ${pers}; ${jobs}${acts ? '; actions: ' + acts : ''}${sc.invalidProbe ? '; invalid-option probe' : ''}`;
}

function repro(a, seed) {
  const env = a.browser !== 'chromium' ? `PLAYWRIGHT_BROWSERS_PATH=${process.env.PLAYWRIGHT_BROWSERS_PATH || '<path>'} ` : '';
  return `${env}node fuzz/run.js --seed ${seed} --browser ${a.browser}${a.inject ? ' --inject ' + a.inject : ''}${a.mode ? ' --mode ' + a.mode : ''}${a.lib ? ' --lib ' + a.lib : ''}${a.override ? ` --override '${JSON.stringify(a.override)}'` : ''} --verbose`;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help) { console.log(fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8')); return 0; }
  const libDir = a.lib ? path.resolve(a.lib) : path.resolve(__dirname, '..', 'dist');
  if (!fs.existsSync(path.join(libDir, 'index.js'))) { console.error(`library not found in ${libDir} (run "npm run build" in resumable-download/)`); return 2; }
  const base = a.seed !== null ? a.seed : (Date.now() % 1000000);
  const over = { inject: a.inject, mode: a.mode };
  if (a.describe) {
    for (let i = 0; i < (a.runs || 1); i++) console.log(`seed ${base + i}: ${describe(materialize(a.override ? applyOverride(generate(base + i, over), a.override) : generate(base + i, over)))}`);
    return 0;
  }
  const srv = await startServer({ libDir });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-fuzz-'));
  const browserType = playwright[a.browser];
  const env = { srv, browserType, tmpRoot, verbose: a.verbose, timeScale: a.timeScale };
  console.log(`resumable-download fuzzer: browser=${a.browser} lib=${libDir} server=http://localhost:${srv.port} first seed=${base}${a.runs ? ' runs=' + a.runs : ''}${a.time ? ' time=' + a.time + 's' : ''}${a.jobs > 1 ? ' parallel=' + a.jobs : ''}${a.inject ? ' INJECT=' + a.inject : ''}`);

  const t0 = Date.now();
  const results = [];
  let next = 0;
  let stop = false;
  const onSig = () => { stop = true; console.log('\n(interrupted: finishing runs in progress)'); };
  process.on('SIGINT', onSig);

  const worker = async () => {
    for (;;) {
      if (stop) return;
      if (a.runs !== null && next >= a.runs) return;
      if (a.time !== null && Date.now() - t0 > a.time * 1000) return;
      const seed = base + next++;
      const sc = materialize(a.override ? applyOverride(generate(seed, over), a.override) : generate(seed, over));
      const desc = describe(sc);
      const klass = sc.jobs.every((j) => assess(sc, j).recoverable) ? 'recoverable' : 'hostile';
      if (a.verbose) console.log(`seed ${seed}: ${desc}`);
      const rt0 = Date.now();
      let obs, verdict;
      try {
        obs = await runScenario(sc, env);
        verdict = evaluate(sc, obs);
      } catch (e) {
        verdict = { fails: [], notes: [], harnessError: String(e && (e.stack || e.message) || e).split('\n').slice(0, 3).join(' | ') };
      }
      const ms = Date.now() - rt0;
      const r = { seed, ms, desc, mode: klass, fails: verdict.fails, notes: verdict.notes, harnessError: verdict.harnessError || null };
      if (obs) {
        r.served = Object.fromEntries(Object.entries(obs.server).map(([k, v]) => [k, { sent: v.sent, requests: v.recs.length, changes: v.changes.length }]));
        r.outcomes = obs.instances.filter((i) => !i.abandoned).map((i) => `${i.tab}/${i.key}:${i.outcome ? (i.outcome.ok ? 'done' : i.outcome.code) : i.state ? 'pending(' + i.state.status + ')' : 'pending'}`);
        r.actions = obs.actionsDone;
      }
      results.push(r);
      if (a.dump && obs) {
        try { fs.writeFileSync(a.dump.replace('%s', seed), JSON.stringify({ scenario: { ...sc, jobs: sc.jobs.map((j) => ({ ...j, V: undefined })) }, obs: { ...obs, windows: obs.windows.map((w) => ({ ...w, inst: undefined })) } }, null, 1)); } catch (e) { console.log('dump failed: ' + e.message); }
      }
      const secs = (ms / 1000).toFixed(1).padStart(5);
      const tag = r.harnessError ? 'HARN' : r.fails.length ? 'FAIL' : 'PASS';
      console.log(`${tag} seed=${seed} ${secs}s ${klass.padEnd(11)} ${(r.outcomes || []).join(' ')}`);
      if (r.fails.length || r.harnessError) {
        if (!a.verbose) console.log(`     scenario: ${desc}`);
        for (const f of r.fails) console.log(`     ${f.cls}: ${f.msg}`);
        if (r.harnessError) console.log(`     fuzzer error (not a library verdict): ${r.harnessError}`);
        console.log(`     repro: ${repro(a, seed)}`);
        if (a.verbose && obs && obs.console && obs.console.length) console.log('     console:\n       ' + obs.console.slice(-30).join('\n       '));
      }
      if (a.verbose) for (const n of r.notes) console.log(`     note: ${n}`);
    }
  };
  await Promise.all(Array.from({ length: a.jobs }, () => worker()));
  await srv.close();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}

  // ---- summary ----
  const failed = results.filter((r) => r.fails.length);
  const harn = results.filter((r) => r.harnessError);
  const byCls = {};
  for (const r of failed) for (const f of r.fails) (byCls[f.cls] = byCls[f.cls] || []).push({ seed: r.seed, msg: f.msg });
  console.log(`\n${results.length} runs in ${((Date.now() - t0) / 1000).toFixed(0)}s (${a.browser}): ${results.length - failed.length - harn.length} passed, ${failed.length} failed, ${harn.length} fuzzer errors`);
  console.log(`  recoverable: ${results.filter((r) => r.mode === 'recoverable').length}, hostile: ${results.filter((r) => r.mode === 'hostile').length}`);
  for (const cls of ['CORRECTNESS', 'LIVENESS', 'EFFICIENCY', 'CONTRACT']) {
    if (!byCls[cls]) continue;
    console.log(`  ${cls}: ${byCls[cls].length}`);
    for (const f of byCls[cls]) console.log(`    seed ${f.seed}: ${f.msg}`);
  }
  if (failed.length) console.log('failed seeds: ' + failed.map((r) => r.seed).join(' '));
  const outDir = path.join(__dirname, 'results');
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const file = a.out || path.join(outDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${a.browser}-${base}.json`);
    fs.writeFileSync(file, JSON.stringify({ browser: a.browser, lib: libDir, inject: a.inject, firstSeed: base, results }, null, 1));
    console.log(`results: ${path.relative(process.cwd(), file)}`);
  } catch {}
  return failed.length ? 1 : harn.length ? 3 : 0;
}

main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
