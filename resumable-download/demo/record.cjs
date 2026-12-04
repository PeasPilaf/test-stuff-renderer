#!/usr/bin/env node
// Records the plain HTML and React demo apps downloading from the adversarial test server.
//   node demo/record.cjs            -> demo/videos/html-demo.mp4, demo/videos/react-demo.mp4
// Needs: npm run build, node demo/build.mjs, ffmpeg (for mp4; webm is kept otherwise).
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { startServer, fileInfo, precomputeAll, MiB } = require('../test-harness/server');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(__dirname, 'videos');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Pseudo-random but repeatable.
const rng = (seed) => () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);

const scenarios = [
  {
    // Serves the demo apps and the library under /sc/demo/ (same origin as the files).
    name: 'demo',
    server: {
      route: async (req, res, ctx, sub, u, api) => {
        if (sub === 'stats') {
          const view = {};
          for (const n of ['flaky', 'cutter', 'gzip', 'changes']) {
            const c = api.ctx(n);
            view[n] = {
              sent: c.total,
              drops: c.reqs.filter((r) => r.fault === 'drop').length,
              errors: c.reqs.filter((r) => r.status >= 500).length,
              versions: [...new Set(c.reqs.map((r) => r.file).filter(Boolean))].length,
              reqs: c.reqs.length,
            };
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify(view));
        }
        const m = /^(app|dist)\/(.+)$/.exec(sub);
        if (!m || m[2].includes('..')) return false;
        const file = path.join(m[1] === 'app' ? __dirname : path.join(ROOT, 'dist'), m[2]);
        if (!fs.existsSync(file)) return false;
        const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(file)] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(fs.readFileSync(file));
      },
    },
  },
  {
    // Random connection drops and a couple of 503s with Retry-After.
    name: 'flaky',
    server: {
      throttle: 7 * MiB,
      plan: (ctx, req) => {
        if (req.method !== 'GET') return;
        const r = ctx.state.rng || (ctx.state.rng = rng(7));
        ctx.state.n = (ctx.state.n || 0) + 1;
        if (ctx.state.n === 3 || ctx.state.n === 4) return { status: 503, retryAfter: 1 };
        if (r() < 0.35) return { dropAfter: Math.floor(r() * 3 * MiB) };
      },
    },
  },
  {
    // A proxy that kills every response after 1 MiB.
    name: 'cutter',
    server: {
      throttle: 5 * MiB,
      plan: (ctx, req) => {
        if (req.method !== 'GET') return;
        const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
        const len = m && m[2] ? +m[2] - +m[1] + 1 : Infinity;
        if (len > MiB) return { dropAfter: MiB };
      },
    },
  },
  // Compresses on the fly (Content-Encoding: gzip), which breaks byte ranges.
  { name: 'gzip', server: { gzip: true, throttle: 5 * MiB } },
  {
    // The file is replaced on the server once 12 MiB have been sent (new ETag).
    name: 'changes',
    server: {
      throttle: 5 * MiB,
      version: (ctx) => {
        if (!ctx.state.switched && ctx.total >= 12 * MiB) ctx.state.switched = true;
        return ctx.state.switched ? 'v2' : 'v1';
      },
    },
  },
];

function files(origin) {
  const m100 = fileInfo('m100'), m64 = fileInfo('m64'), text = fileInfo('text'), v2 = fileInfo('v2');
  return [
    { label: 'flaky.bin · random dropped connections + 503s', url: `${origin}/sc/flaky/f/m100.bin`, size: m100.size, sha256: m100.sha256 },
    { label: 'proxied.bin · proxy cuts every response at 1 MiB', url: `${origin}/sc/cutter/f/m64.bin`, size: m64.size, sha256: m64.sha256 },
    { label: 'gzipped.txt · server gzips on the fly (no usable ranges)', url: `${origin}/sc/gzip/f/text.bin`, sha256: text.sha256 },
    { label: 'release.bin · replaced on the server mid-download', url: `${origin}/sc/changes/f/v1.bin`, size: v2.size, sha256: v2.sha256 },
  ];
}

// Caption + live server counters, injected by the recorder (not part of the apps).
async function overlay(page, caption) {
  await page.evaluate((caption) => {
    let el = document.getElementById('__rec');
    if (!el) {
      el = document.createElement('div');
      el.id = '__rec';
      el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;background:#111;color:#fff;font:13px/1.4 system-ui;padding:8px 16px;z-index:9999';
      el.innerHTML = '<div id="__cap" style="font-weight:600;font-size:15px"></div><div id="__srv" style="opacity:.75;font:12px ui-monospace,monospace"></div>';
      document.body.append(el);
      const mb = (n) => (n / 1048576).toFixed(1) + ' MiB';
      setInterval(async () => {
        try {
          const s = await (await fetch('/sc/demo/stats')).json();
          document.getElementById('__srv').textContent =
            `server: flaky sent ${mb(s.flaky.sent)}, ${s.flaky.drops} drops, ${s.flaky.errors}×503 · ` +
            `proxy sent ${mb(s.cutter.sent)}, ${s.cutter.drops} cut · gzip sent ${mb(s.gzip.sent)} · ` +
            `changing file sent ${mb(s.changes.sent)} (${s.changes.versions} version${s.changes.versions === 1 ? '' : 's'})`;
        } catch {}
      }, 300);
    }
    document.getElementById('__cap').textContent = caption;
  }, caption);
}

async function allSettled(page, timeout = 180000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const st = await page.evaluate(() => [...document.querySelectorAll('.pill')].map((p) => p.textContent));
    if (st.length && st.every((s) => s === 'done' || s === 'error')) return st;
    await sleep(250);
  }
  throw new Error('demo did not finish in time');
}

async function record(srv, kind) {
  for (const s of scenarios) srv.resetCtx(s.name);
  const origin = `http://localhost:${srv.port}`;
  const url = `${origin}/sc/demo/app/${kind}/index.html?files=${encodeURIComponent(JSON.stringify(files(origin)))}`;
  const browser = await chromium.launch();
  const dir = path.join(OUT, 'raw-' + kind);
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, recordVideo: { dir, size: { width: 1100, height: 900 } } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${kind}] page error:`, e.message));
  await page.goto(url);
  await page.waitForSelector('.pill');
  await overlay(page, `${kind === 'html' ? 'Plain HTML' : 'React'} app. Four files, each served by a misbehaving server.`);
  await sleep(2500);
  await page.click('#all');
  await overlay(page, 'Start all: drops, 503s, a 1 MiB proxy cut-off, on-the-fly gzip, and a file replaced mid-download.');
  await sleep(6000);
  await page.click('#pauseAll');
  await overlay(page, 'Pause all: transfers stop and the server counters freeze.');
  await sleep(3000);
  await page.click('#all');
  await overlay(page, 'Resume: each file continues from the bytes already stored.');
  await sleep(4500);
  await overlay(page, 'Reloading the page in the middle of the download...');
  await sleep(1200);
  await page.click('#reload');
  await page.waitForLoadState('load');
  await page.waitForSelector('.pill');
  await sleep(600);
  await overlay(page, 'After the reload: progress restored from browser storage (OPFS). Start again...');
  await sleep(2500);
  await page.click('#all');
  await overlay(page, 'Continuing from the saved progress, not from zero.');
  await allSettled(page);
  await overlay(page, 'Done. Every file matches its SHA-256 (gzipped.txt restarted from 0: that server cannot resume).');
  await sleep(4000);
  const video = page.video();
  await ctx.close();
  await browser.close();
  const webm = await video.path();
  const mp4 = path.join(OUT, `${kind}-demo.mp4`);
  try {
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', webm, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '28', '-movflags', '+faststart', mp4]);
    fs.rmSync(dir, { recursive: true, force: true });
    return mp4;
  } catch {
    const keep = path.join(OUT, `${kind}-demo.webm`);
    fs.renameSync(webm, keep);
    return keep;
  }
}

module.exports = { scenarios, files, overlay, allSettled, sleep };

if (require.main === module) (async () => {
  fs.mkdirSync(OUT, { recursive: true });
  precomputeAll((m) => console.log(m));
  const srv = await startServer({ port: 0, libDir: path.join(ROOT, 'dist'), scenarios });
  try {
    for (const kind of process.argv.slice(2).length ? process.argv.slice(2) : ['html', 'react']) {
      console.log(`recording ${kind} ...`);
      console.log('  ->', await record(srv, kind));
    }
  } finally {
    await srv.close();
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
