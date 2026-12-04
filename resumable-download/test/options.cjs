#!/usr/bin/env node
// Checks that consumer options change behaviour (defaults are covered by test-harness/).
//   node test/options.cjs
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { startServer, fileInfo, precomputeAll, MiB } = require('../test-harness/server');

const ROOT = path.resolve(__dirname, '..');
const raw = Buffer.alloc(3 * MiB, 7);
const scenarios = [
  { name: 'gz', server: { gzip: true } },
  { name: 'plain', server: {} },
  {
    name: 'redir', // redirects every request to the 'plain' scenario's copy of the file
    server: {
      route: async (req, res, ctx, sub) => {
        ctx.reqs.push({ redirect: true });
        res.writeHead(302, { Location: `/sc/plain/f/${sub}`, 'Cache-Control': 'no-store' });
        res.end();
      },
    },
  },
  { name: 'noranges', server: { ranges: 'ignore' } },
  { name: 'nf', server: { plan: () => ({ status: 404, body: 'nope' }) } },
  { name: 'slow', server: { throttle: 8 * MiB } },
  {
    name: 'signer', // a redirect to a fresh "signed" URL each time
    server: {
      route: async (req, res, ctx) => {
        ctx.state.n = (ctx.state.n || 0) + 1;
        ctx.reqs.push({ redirect: true });
        res.writeHead(302, { Location: `/sc/signed/t${ctx.state.n}/x.bin`, 'Cache-Control': 'no-store' });
        res.end();
      },
    },
  },
  {
    name: 'signed', // each signed URL works for 3 requests, then answers 403 (expired)
    server: {
      route: async (req, res, ctx, sub) => {
        const tok = sub.split('/')[0];
        const used = (ctx.state[tok] = (ctx.state[tok] || 0) + 1);
        ctx.reqs.push({ tok, expired: used > 3 });
        if (used > 3) {
          res.writeHead(403);
          return res.end('expired');
        }
        const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
        const h = { ETag: '"x1"', 'Content-Type': 'application/octet-stream' };
        if (m) {
          const a = +m[1], b = Math.min(+m[2], raw.length - 1);
          res.writeHead(206, { ...h, 'Content-Range': `bytes ${a}-${b}/${raw.length}`, 'Content-Length': b - a + 1 });
          return res.end(raw.subarray(a, b + 1));
        }
        res.writeHead(200, { ...h, 'Content-Length': raw.length });
        res.end(raw);
      },
    },
  },
  {
    name: 'opaque', // ranges work, body is sent as-is but labelled with an encoding the browser does not decode
    server: {
      route: async (req, res, ctx, sub) => {
        if (sub !== 'x.bin') return false;
        ctx.reqs.push({ range: req.headers.range || null });
        const h = { 'Content-Encoding': 'x-enc', ETag: '"x1"', 'Content-Type': 'application/octet-stream' };
        const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
        if (m) {
          const a = +m[1], b = Math.min(+m[2], raw.length - 1);
          res.writeHead(206, { ...h, 'Content-Range': `bytes ${a}-${b}/${raw.length}`, 'Content-Length': b - a + 1 });
          return res.end(raw.subarray(a, b + 1));
        }
        res.writeHead(200, { ...h, 'Content-Length': raw.length });
        res.end(raw);
      },
    },
  },
];

const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -- ' + detail}`); };

(async () => {
  precomputeAll();
  const srv = await startServer({ port: 0, libDir: path.join(ROOT, 'dist'), scenarios });
  const origin = `http://localhost:${srv.port}`;
  const browser = await chromium.launch();
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${origin}/sc/gz/page.html`);
  await page.evaluate(() => import('/lib/index.js').then((m) => (window.lib = m)));
  // Runs one download in the page; returns { ok, code, state, ms }.
  const run = (opts, spec, extra = '') => page.evaluate(async ([opts, spec, extra]) => {
    const dm = lib.createDownloadManager({ namespace: 'opt-' + Math.random(), ...opts });
    const job = dm.add(spec);
    const t0 = performance.now();
    let out;
    try { await job.start(); out = { ok: true }; } catch (e) { out = { ok: false, code: e.code, message: e.message }; }
    out.state = job.getState();
    out.ms = Math.round(performance.now() - t0);
    dm.destroy();
    return out;
  }, [opts, spec, extra]);
  const text = fileInfo('text');
  const alpha = fileInfo('alpha');
  const fast = { backoffInitial: 10, backoffMax: 50 };

  let r = await run({}, { url: `${origin}/sc/gz/f/text.bin`, sha256: text.sha256 });
  check('gzip server, defaults: whole-file download succeeds', r.ok && r.state.resumable === false, JSON.stringify(r));
  r = await run({ whenNotResumable: 'error' }, { url: `${origin}/sc/gz/f/text.bin` });
  check("gzip server, whenNotResumable 'error': NOT_RESUMABLE", !r.ok && r.code === 'NOT_RESUMABLE', JSON.stringify(r));
  r = await run({ plainRequestAfter: 0, maxRetries: 2, ...fast }, { url: `${origin}/sc/gz/f/text.bin` });
  check('gzip server, plainRequestAfter 0: never tries without Range, fails NETWORK', !r.ok && r.code === 'NETWORK', JSON.stringify(r));

  r = await run({ whenNotResumable: 'error' }, { url: `${origin}/sc/noranges/f/alpha.bin` });
  check("server ignoring ranges, whenNotResumable 'error': NOT_RESUMABLE", !r.ok && r.code === 'NOT_RESUMABLE', JSON.stringify(r));
  r = await run({ whenNotResumable: 'error' }, { url: `${origin}/sc/noranges/f/alpha.bin`, sha256: alpha.sha256, options: { whenNotResumable: 'download-whole' } });
  check('per-job option overrides the manager option', r.ok, JSON.stringify(r));

  let before = srv.ctx('nf').reqs.length;
  r = await run({ otherStatusAttempts: 1, ...fast }, { url: `${origin}/sc/nf/f/alpha.bin` });
  let n = srv.ctx('nf').reqs.length - before;
  check('404, otherStatusAttempts 1: HTTP_ERROR after a single request', !r.ok && r.code === 'HTTP_ERROR' && n === 1, `${JSON.stringify(r)} requests=${n}`);
  before = srv.ctx('nf').reqs.length;
  r = await run({ retryStatuses: [404], maxRetries: 4, ...fast }, { url: `${origin}/sc/nf/f/alpha.bin` });
  n = srv.ctx('nf').reqs.length - before;
  check('404 listed in retryStatuses: retried maxRetries times (5 requests)', !r.ok && r.code === 'HTTP_ERROR' && n === 5, `${JSON.stringify(r)} requests=${n}`);

  r = await run({}, { url: `${origin}/sc/opaque/x.bin` });
  check('unknown encoding, defaults: treated as not resumable', r.ok && r.state.resumable === false, JSON.stringify(r));
  r = await run({ opaqueEncodings: ['x-enc'] }, { url: `${origin}/sc/opaque/x.bin` });
  check("opaqueEncodings ['x-enc']: ranges used", r.ok && r.state.resumable === true, JSON.stringify(r));

  // reuseRedirectTarget: later requests skip the redirect, or (false) every request follows it.
  for (const reuse of [true, false]) {
    const redirs = srv.ctx('redir').reqs.length;
    const reqs = srv.ctx('plain').reqs.length;
    r = await run({ reuseRedirectTarget: reuse, chunkSize: 2 * MiB }, { url: `${origin}/sc/redir/alpha.bin`, sha256: alpha.sha256 });
    const nRedir = srv.ctx('redir').reqs.length - redirs;
    const nReqs = srv.ctx('plain').reqs.length - reqs;
    check(
      `redirecting server, reuseRedirectTarget ${reuse}: ${reuse ? 'one redirect, then the final URL' : 'every request follows the redirect'}`,
      r.ok && (reuse ? nRedir === 1 && nReqs > 1 : nRedir === nReqs && nReqs > 1),
      `${JSON.stringify(r)} redirects=${nRedir} requests=${nReqs}`,
    );
  }

  {
    const expired = () => srv.ctx('signed').reqs.filter((x) => x.expired).length;
    const e0 = expired(), r0 = srv.ctx('signer').reqs.length;
    r = await run({ chunkSize: 256 * 1024, connections: 1, ...fast }, { url: `${origin}/sc/signer/x.bin` });
    const nExp = expired() - e0, nRedir = srv.ctx('signer').reqs.length - r0;
    check(
      'expired redirect target (403): goes back to the original URL and finishes',
      r.ok && r.state.bytesDone === raw.length && nExp > 0 && nRedir > 1,
      `${JSON.stringify(r)} expired=${nExp} redirects=${nRedir}`,
    );
  }

  const bad = await page.evaluate(() => {
    const out = [];
    for (const o of [{ maxRetries: -1 }, { whenNotResumable: 'maybe' }, { retryStatuses: ['6xx'] }, { backoffJitter: 2 }]) {
      try { lib.createDownloadManager(o).destroy(); out.push('accepted ' + JSON.stringify(o)); } catch (e) { out.push(e.name); }
    }
    const dm = lib.createDownloadManager();
    try { dm.add({ url: '/x', options: { maxRetrys: 3 } }); out.push('accepted typo'); } catch (e) { out.push(e.name); }
    dm.destroy();
    return out;
  });
  check('invalid options throw TypeError (including unknown job option names)', bad.every((x) => x === 'TypeError'), bad.join(', '));

  // Adding a sha256 to an existing job keeps its stored progress.
  const m64 = fileInfo('m64');
  r = await page.evaluate(async ([url, sha]) => {
    const dm = lib.createDownloadManager({ namespace: 'addsha' });
    const job = dm.add({ url, id: 'a' });
    job.start().catch(() => {});
    while (job.getState().bytesDone < 20 * 1048576) await new Promise((r) => setTimeout(r, 100));
    await job.pause();
    const kept = job.getState().bytesDone;
    dm.add({ url, id: 'a', sha256: sha });
    await new Promise((r) => setTimeout(r, 300));
    const after = job.getState().bytesDone;
    await job.start();
    return { kept, after, status: job.getState().status };
  }, [`${origin}/sc/slow/f/m64.bin`, m64.sha256]);
  check('adding sha256 to a paused job keeps its progress, then verifies', r.after === r.kept && r.kept > 0 && r.status === 'done', JSON.stringify(r));

  await browser.close();
  await srv.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
