// Cross-engine checks: Chromium, Firefox and WebKit, each with a persistent profile and with a
// private (ephemeral) session, where engines restrict storage (WebKit refuses OPFS sync handles and
// Blobs in IndexedDB there).
//   node test/engines.cjs [chromium firefox webkit]
// Firefox and WebKit must be installed for Playwright (npx playwright install firefox webkit); if
// they live elsewhere, set PLAYWRIGHT_BROWSERS_PATH.
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const playwright = require('playwright');

const DIST = process.env.RD_DIST || path.join(__dirname, '..', 'dist'); // RD_DIST: test another build
const SIZE = 8 * 1024 * 1024 + 12345;
const body = crypto.createHash('sha256').update('seed').digest(); // expand deterministically
const file = Buffer.alloc(SIZE);
for (let i = 0, h = body; i < SIZE; i += 32) {
  h = crypto.createHash('sha256').update(h).digest();
  h.copy(file, i, 0, Math.min(32, SIZE - i));
}
const sha = crypto.createHash('sha256').update(file).digest('hex');
let served = 0;

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/') {
    res.setHeader('content-type', 'text/html');
    return res.end('<!doctype html><script type="module">import * as L from "/dist/index.js"; window.L = L;</script>');
  }
  if (u.pathname.startsWith('/dist/')) {
    res.setHeader('content-type', 'text/javascript');
    return res.end(fs.readFileSync(path.join(DIST, path.basename(u.pathname))));
  }
  if (u.pathname === '/gzip') {
    // On-the-fly compression that ignores Range, as some servers and CDNs do.
    const gz = zlib.gzipSync(file);
    res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': gz.length, etag: '"g"' });
    return res.end(gz);
  }
  if (u.pathname === '/cut') {
    // A proxy that kills every response after 1 MiB.
    res.setHeader('etag', '"f"');
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const a = m ? +m[1] : 0;
    const b = m && m[2] ? Math.min(+m[2], SIZE - 1) : SIZE - 1;
    res.writeHead(m ? 206 : 200, { 'content-length': b - a + 1, ...(m ? { 'content-range': `bytes ${a}-${b}/${SIZE}` } : {}) });
    const end = Math.min(b + 1, a + (1 << 20));
    for (let p = a; p < end && !res.destroyed; p += 65536) {
      res.write(file.subarray(p, Math.min(end, p + 65536)));
      await new Promise((r) => setTimeout(r, 2));
    }
    return end === b + 1 ? res.end() : res.destroy();
  }
  if (u.pathname === '/file') {
    res.setHeader('etag', '"f"');
    res.setHeader('accept-ranges', 'bytes');
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const a = m ? +m[1] : 0;
    const b = m && m[2] ? Math.min(+m[2], SIZE - 1) : SIZE - 1;
    res.writeHead(m ? 206 : 200, { 'content-length': b - a + 1, ...(m ? { 'content-range': `bytes ${a}-${b}/${SIZE}` } : {}) });
    // Slow enough (about 8 MB/s) that a pause lands mid-download.
    for (let p = a; p <= b && !res.destroyed; p += 65536) {
      const chunk = file.subarray(p, Math.min(b + 1, p + 65536));
      served += chunk.length;
      res.write(chunk);
      await new Promise((r) => setTimeout(r, 8));
    }
    return res.end();
  }
  res.writeHead(404);
  res.end();
});

async function run(page, src) {
  return page.evaluate(src, { sha });
}

const download = async ({ sha, url, id, storage, ns }) => {
  const dm = L.createDownloadManager({ storage, namespace: ns, requestPersistence: false });
  const job = dm.add({ url, id, sha256: sha, options: { chunkSize: 1 << 20, backoffInitial: 50 } });
  try {
    await job.start();
    const f = await job.getFile();
    const h = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await f.arrayBuffer())), (b) => b.toString(16).padStart(2, '0')).join('');
    return h === sha ? 'ok' : `wrong bytes (${f.size} B)`;
  } catch (e) {
    return `${e.code}: ${e.message}`;
  } finally {
    await dm.remove(id).catch(() => {});
    dm.destroy();
  }
};

async function engine(name, persistent, port) {
  const results = [];
  const dir = persistent ? fs.mkdtempSync(path.join(os.tmpdir(), `rd-engines-${name}-`)) : null;
  const ctx = persistent
    ? await playwright[name].launchPersistentContext(dir, {})
    : await (await playwright[name].launch()).newContext();
  const page = await ctx.newPage();
  const origin = `http://localhost:${port}`;
  const open = async () => {
    await page.goto(origin + '/');
    await page.waitForFunction(() => window.L);
  };
  const check = (label, got, want = 'ok') => results.push({ label, ok: got === want, got });
  await open();

  for (const storage of ['auto', 'idb']) {
    const got = await page.evaluate(`(${download})(${JSON.stringify({ sha, url: origin + '/file', id: 'a-' + storage, storage, ns: 'n-' + storage })})`);
    check(`storage '${storage}' downloads correct bytes`, got);
  }
  check(
    'gzip response that ignores Range',
    await page.evaluate(`(${download})(${JSON.stringify({ sha, url: origin + '/gzip', id: 'gz', storage: 'auto', ns: 'gz' })})`),
  );

  // Four downloads at once through a cutting proxy. No integrity restarts allowed: data lost
  // between memory and storage would show up as a SHA-256 mismatch instead of being hidden by a
  // second download.
  check(
    'four parallel downloads verify the first time',
    await page.evaluate(`(async () => {
      const dm = L.createDownloadManager({ namespace: 'par', requestPersistence: false });
      const out = await Promise.all([0, 1, 2, 3].map(async (i) => {
        const job = dm.add({ url: '${origin}/cut?' + i, sha256: '${sha}', options: { maxIntegrityRestarts: 0, maxRetries: 100, backoffInitial: 20 } });
        try { await job.start(); return 'ok'; } catch (e) { return e.code + ': ' + e.message; }
      }));
      for (const i of [0, 1, 2, 3]) await dm.remove('${origin}/cut?' + i).catch(() => {});
      return out.find((x) => x !== 'ok') || 'ok';
    })()`),
  );

  // Pause, reload the page, resume: stored bytes are not fetched again.
  served = 0;
  await page.evaluate(`(async () => {
    window.dm = L.createDownloadManager({ namespace: 'resume', requestPersistence: false });
    const job = dm.add({ url: '${origin}/file', id: 'r', sha256: '${sha}', options: { chunkSize: 1 << 20 } });
    job.start().catch(() => {});
    await new Promise((r) => { const u = job.subscribe((s) => { if (s.bytesDone > ${SIZE} / 2) { u(); r(); } }); });
    await job.pause();
  })()`);
  const before = await page.evaluate(`dm.get('r').getState().bytesDone`);
  await open();
  const after = await page.evaluate(`(async () => {
    const dm = L.createDownloadManager({ namespace: 'resume', requestPersistence: false });
    const job = dm.add({ url: '${origin}/file', id: 'r', sha256: '${sha}', options: { chunkSize: 1 << 20 } });
    await new Promise((r) => setTimeout(r, 300));
    const restored = job.getState().bytesDone;
    try { await job.start(); } catch (e) { return { restored, error: e.code + ': ' + e.message }; }
    const f = await job.getFile();
    // Which backend did 'auto' pick? Look before the data is removed.
    let backend = 'IndexedDB';
    try {
      const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('resumable-download');
      for await (const _ of d.keys()) { backend = 'OPFS'; break; }
    } catch {}
    await dm.remove('r');
    return { restored, size: f.size, backend };
  })()`);
  check('pause, reload, resume finishes', after.error || (after.size === SIZE ? 'ok' : `size ${after.size}`));
  check('reload restores progress', after.restored === before && before > 0 ? 'ok' : `paused at ${before}, restored ${after.restored}`);
  const extra = served - SIZE;
  check('resume does not refetch stored bytes', extra <= 2 * (1 << 20) ? 'ok' : `served ${served} B for a ${SIZE} B file`);

  const backend = after.backend;
  await ctx.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  return { results, backend };
}

server.listen(0, async () => {
  const port = server.address().port;
  const names = process.argv.slice(2).length ? process.argv.slice(2) : ['chromium', 'firefox', 'webkit'];
  let failed = 0;
  for (const name of names) {
    for (const persistent of [true, false]) {
      const label = `${name} ${persistent ? 'profile' : 'private'}`;
      try {
        const { results, backend } = await engine(name, persistent, port);
        for (const r of results) {
          if (!r.ok) failed++;
          console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${label}: ${r.label}${r.ok ? '' : ' -> ' + r.got}`);
        }
        console.log(`      ${label}: 'auto' stored data in ${backend}`);
      } catch (e) {
        failed++;
        console.log(`FAIL  ${label}: ${String(e.message || e).split('\n')[0]}`);
      }
    }
  }
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  server.close();
  process.exit(failed ? 1 : 0);
});
