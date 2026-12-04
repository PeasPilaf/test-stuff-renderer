'use strict';
// Test HTTP server for the resumable-download harness. Node built-ins only.
// Usage as a module: const srv = await startServer({port, libDir}); srv.close()
// Usage standalone:  node server.js [--port 8099] [--lib dist|stub]
//   then open http://localhost:8099/sc/<scenario>/page.html

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const HERE = __dirname;
const CACHE_DIR = path.join(HERE, '.cache');
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

// ---------------------------------------------------------------------------
// Deterministic content: AES-128-CTR keystream (seekable PRNG) keyed by seed.
// ---------------------------------------------------------------------------
const FILES = {
  alpha: { size: 24 * MiB + 12345, seed: 'alpha' },
  ch3p1: { size: 3 * 8 * MiB + 1, seed: 'ch3p1' },
  m48: { size: 48 * MiB, seed: 'm48' },
  m64: { size: 64 * MiB + 777, seed: 'm64' },
  m100: { size: 100 * MiB + 4321, seed: 'm100' },
  big: { size: 300 * MiB + 5, seed: 'big' },
  huge: { size: 2 * GiB + 1 * MiB + 7, seed: 'huge' },
  empty: { size: 0, seed: 'empty' },
  tiny: { size: 37, seed: 'tiny' },
  text: { size: 40 * MiB + 3, seed: 'text', transform: 'text' },
  v1: { size: 40 * MiB + 99, seed: 'ver-1' },
  v2: { size: 40 * MiB + 99, seed: 'ver-2' },
  v3: { size: 44 * MiB + 3, seed: 'ver-3' },
  q1: { size: 20 * MiB + 1, seed: 'q1' },
  q2: { size: 12 * MiB + 2, seed: 'q2' },
  q3: { size: 9 * MiB + 3, seed: 'q3' },
};
// "keeps changing" family, same size each
for (let i = 0; i < 40; i++) FILES['kc' + i] = { size: 32 * MiB, seed: 'kc-' + i, nohash: true };
for (const [k, f] of Object.entries(FILES)) f.name = k;

function keyFor(f) {
  if (!f._key) f._key = crypto.createHash('sha256').update('rd-harness:' + f.seed).digest().subarray(0, 16);
  return f._key;
}

function gen(f, offset, len) {
  if (len <= 0) return Buffer.alloc(0);
  const block = Math.floor(offset / 16);
  const skip = offset % 16;
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64BE(BigInt(block), 8);
  const c = crypto.createCipheriv('aes-128-ctr', keyFor(f), iv);
  let out = c.update(Buffer.alloc(len + skip));
  if (skip) out = out.subarray(skip);
  if (f.transform === 'text') {
    for (let i = 0; i < out.length; i++) out[i] = (out[i] & 0x80) ? 0x20 : 0x61 + (out[i] % 6);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Hashes (whole file + per-chunk) with on-disk cache.
// ---------------------------------------------------------------------------
let hashCache = null;
function loadCache() {
  if (hashCache) return hashCache;
  try { hashCache = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'hashes.json'), 'utf8')); } catch { hashCache = {}; }
  return hashCache;
}
function saveCache() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(path.join(CACHE_DIR, 'hashes.json'), JSON.stringify(hashCache));
}
function cacheKey(f) { return `${f.seed}|${f.size}|${f.transform || ''}`; }

const CHUNK_SIZES = [8 * MiB, 4 * MiB, 1 * MiB];
function computeHashes(f) {
  const c = loadCache();
  const k = cacheKey(f);
  if (c[k]) return c[k];
  const whole = crypto.createHash('sha256');
  const chunkHashes = {};
  const piece = 1 * MiB; // all chunk sizes are multiples of 1 MiB
  const cur = {};
  for (const cs of CHUNK_SIZES) { chunkHashes[cs] = []; cur[cs] = crypto.createHash('sha256'); }
  for (let off = 0; off < f.size; off += piece) {
    const n = Math.min(piece, f.size - off);
    const b = gen(f, off, n);
    whole.update(b);
    for (const cs of CHUNK_SIZES) {
      cur[cs].update(b);
      if ((off + n) % cs === 0 || off + n === f.size) { chunkHashes[cs].push(cur[cs].digest('hex')); cur[cs] = crypto.createHash('sha256'); }
    }
  }
  c[k] = { sha256: whole.digest('hex'), chunks: chunkHashes };
  saveCache();
  return c[k];
}
function fileInfo(name) {
  const f = FILES[name];
  if (!f) throw new Error('unknown file ' + name);
  if (f.nohash) return { name, size: f.size };
  const h = computeHashes(f);
  return { name, size: f.size, sha256: h.sha256, chunks: (cs) => ({ size: cs, sha256: h.chunks[cs] }) };
}
function precomputeAll(log) {
  for (const f of Object.values(FILES)) {
    if (f.nohash) continue;
    const had = !!loadCache()[cacheKey(f)];
    if (!had && log) log(`hashing test file ${f.name} (${(f.size / MiB).toFixed(1)} MiB) ...`);
    computeHashes(f);
  }
}

// ---------------------------------------------------------------------------
// Per-scenario state & statistics.
// ---------------------------------------------------------------------------
class ScenarioCtx {
  constructor(name, cfg) {
    this.name = name;
    this.cfg = cfg || {};
    this.reset();
  }
  reset() {
    this.bytes = {};          // file -> body bytes written
    this.total = 0;
    this.reqs = [];
    this.active = new Set();
    this.maxActive = 0;
    this.reqCount = 0;
    this.fileReqCount = 0;
    this.nextSlot = 0;
    this.state = {};          // scratch for scenario hooks
    this.listeners = [];
  }
  count(file, n) {
    this.bytes[file] = (this.bytes[file] || 0) + n;
    this.total += n;
    for (const l of this.listeners) l(this);
  }
  async throttle(n) {
    const rate = this.state.rate !== undefined ? this.state.rate : this.cfg.throttle;
    if (!rate) return;
    const now = Date.now();
    if (this.nextSlot < now) this.nextSlot = now;
    const wait = this.nextSlot - now;
    this.nextSlot += (n / rate) * 1000;
    if (wait > 0) await sleep(wait);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FIXED_LM = 'Tue, 03 Mar 2026 10:00:00 GMT';
const LM_ALT = 'Tue, 03 Mar 2026 10:00:01 GMT';

function etagOf(f) {
  return '"' + crypto.createHash('md5').update(cacheKey(f)).digest('hex').slice(0, 20) + '"';
}

function parseRange(h, size) {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m) return { invalid: true };
  let start, end;
  if (m[1] === '' && m[2] === '') return { invalid: true };
  if (m[1] === '') { // suffix
    const n = parseInt(m[2], 10);
    if (n === 0) return { unsatisfiable: true };
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
    if (m[2] !== '' && parseInt(m[2], 10) < start) return { invalid: true };
  }
  if (start >= size) return { unsatisfiable: true };
  return { start, end };
}

// Send generated body [start, end] with throttling, fault injection and counting.
async function pump(res, ctx, f, start, end, plan, rec, sink) {
  const out = sink || res;
  let pos = start;
  let sentHere = 0;
  let closed = false;
  res.on('close', () => { closed = true; });
  const PIECE = 64 * 1024;
  while (pos <= end && !closed) {
    let n = Math.min(PIECE, end - pos + 1);
    if (plan.dropAfter !== undefined && sentHere >= plan.dropAfter) { rec.fault = 'drop'; res.socket && res.socket.destroy(); return; }
    if (plan.stallAfter !== undefined && sentHere >= plan.stallAfter) {
      rec.fault = 'stall';
      const t0 = Date.now();
      while (!closed && Date.now() - t0 < 300000) await sleep(100);
      res.socket && res.socket.destroy();
      return;
    }
    if (plan.cleanEndAfter !== undefined && sentHere >= plan.cleanEndAfter) { rec.fault = 'short'; out.end(); return; }
    for (const lim of [plan.dropAfter, plan.stallAfter, plan.cleanEndAfter]) {
      if (lim !== undefined) n = Math.min(n, Math.max(1, lim - sentHere));
    }
    await ctx.throttle(n);
    if (closed) break;
    const buf = gen(f, pos, n);
    if (plan.corrupt) for (const o of plan.corrupt) if (o >= pos && o < pos + n) buf[o - pos] ^= 0x5a;
    if (!sink) { ctx.count(rec.file, n); rec.sent += n; }
    const ok = out.write(buf);
    pos += n; sentHere += n;
    if (!ok) {
      await new Promise((r) => {
        const done = () => { out.removeListener('drain', done); res.removeListener('close', done); r(); };
        out.once('drain', done); res.once('close', done);
      });
    }
  }
  if (!closed) out.end();
}

function corsHeaders(req, res, cors) {
  const origin = req.headers.origin;
  if (!cors || !origin) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  if (cors.credentials) res.setHeader('Access-Control-Allow-Credentials', 'true');
  if (cors.expose) res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, ETag, Last-Modified, Accept-Ranges, Content-Disposition, Content-Encoding');
}

function handlePreflight(req, res, cors) {
  if (!cors) { res.writeHead(405); res.end(); return; }
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD');
  if (req.headers['access-control-request-headers']) res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers']);
  res.setHeader('Access-Control-Max-Age', '600');
  res.setHeader('Vary', 'Origin');
  res.writeHead(204); res.end();
}

// Serve a test file with the behaviour described by `o` (merged scenario cfg + overrides).
async function serveFile(req, res, ctx, fileName, o = {}) {
  ctx.fileReqCount++;
  const reqNo = ctx.fileReqCount;
  const rangeHdr = req.headers['range'];
  const rec = {
    n: reqNo, t: Date.now(), method: req.method, url: req.url, file: null, range: rangeHdr || null,
    ifRange: req.headers['if-range'] || null, status: 0, sent: 0, fault: null, served: null,
  };
  ctx.reqs.push(rec);
  Object.defineProperty(rec, 'res', { value: res, enumerable: false });
  ctx.active.add(rec);
  ctx.maxActive = Math.max(ctx.maxActive, ctx.active.size);
  res.on('close', () => { ctx.active.delete(rec); rec.closedAt = Date.now(); });

  if (o.cors) corsHeaders(req, res, o.cors);
  if (req.method === 'OPTIONS') { ctx.active.delete(rec); return handlePreflight(req, res, o.cors); }

  // Version selection (file may change over time).
  let fname = typeof o.version === 'function' ? o.version(ctx, req, rec) : fileName;
  const f = FILES[fname];
  if (!f) { rec.status = 404; res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('no such file'); return; }
  rec.file = fname;

  // Per-request plan from scenario hook.
  const plan = (o.plan && o.plan(ctx, req, rec, f)) || {};

  if (plan.noResponse) { rec.fault = 'noheaders'; await new Promise((r) => res.on('close', r)); return; }
  if (plan.reset) { rec.fault = 'reset'; req.socket.destroy(); return; }
  if (o.auth && req.headers['authorization'] !== o.auth) {
    rec.status = 401;
    res.writeHead(401, { 'WWW-Authenticate': 'Bearer realm="files"', 'Content-Type': 'text/plain' });
    res.end('unauthorized'); return;
  }
  if (o.maxConcurrent && [...ctx.active].filter((r) => r.method === 'GET').length > o.maxConcurrent) {
    rec.status = 429;
    res.writeHead(429, { 'Retry-After': '1', 'Content-Type': 'text/plain' });
    res.end('too many connections'); return;
  }
  if (plan.status) {
    rec.status = plan.status;
    const h = { 'Content-Type': plan.contentType || 'text/plain' };
    if (plan.retryAfter !== undefined) h['Retry-After'] = String(plan.retryAfter);
    const body = plan.body || `error ${plan.status}`;
    h['Content-Length'] = Buffer.byteLength(body);
    res.writeHead(plan.status, h);
    res.end(req.method === 'HEAD' ? undefined : body); return;
  }
  if (plan.html) { // captive portal / soft error page served with 200
    const body = '<!doctype html><html><head><title>Sign in</title></head><body><h1>Please sign in to continue</h1>' + 'x'.repeat(1500) + '</body></html>';
    rec.status = 200;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : body); return;
  }

  // Validators.
  const etag = o.etag === 'none' ? null
    : typeof o.etag === 'function' ? o.etag(ctx, f, rec)
      : o.etag === 'weak' ? 'W/' + etagOf(f) : etagOf(f);
  const lm = o.lastModified === false ? null
    : typeof o.lastModified === 'function' ? o.lastModified(ctx, f, rec) : FIXED_LM;

  const headers = {};
  headers['Content-Type'] = o.contentType || 'application/octet-stream';
  if (etag) headers['ETag'] = etag;
  if (lm) headers['Last-Modified'] = lm;
  headers['Cache-Control'] = o.cache || 'no-cache';
  if (o.disposition) headers['Content-Disposition'] = o.disposition;
  const rangesOn = o.ranges !== 'ignore';
  if (o.acceptRanges !== false && rangesOn) headers['Accept-Ranges'] = 'bytes';
  if (o.acceptRanges === 'always') headers['Accept-Ranges'] = 'bytes';
  if (o.acceptRanges === 'none') headers['Accept-Ranges'] = 'none';

  // Preconditions.
  const ifMatch = req.headers['if-match'];
  if (ifMatch && ifMatch.trim() !== '*') {
    const tags = ifMatch.split(',').map((s) => s.trim());
    if (!etag || etag.startsWith('W/') || !tags.includes(etag)) { rec.status = 412; res.writeHead(412, headers); res.end(); return; }
  }
  const ius = req.headers['if-unmodified-since'];
  if (ius && lm && Date.parse(lm) > Date.parse(ius)) { rec.status = 412; res.writeHead(412, headers); res.end(); return; }

  const size = f.size;
  let range = rangesOn && req.method === 'GET' ? parseRange(rangeHdr, size) : null;
  if (rangesOn && req.method === 'HEAD' && o.headRanges) range = parseRange(rangeHdr, size);
  if (range && range.invalid) range = null; // ignore malformed
  if (plan.ignoreRange) range = null;
  // If-Range: strong comparison for ETags, exact match for dates.
  const ifRange = req.headers['if-range'];
  if (range && ifRange) {
    let match;
    if (ifRange.startsWith('"') || ifRange.startsWith('W/')) match = !!etag && !etag.startsWith('W/') && !ifRange.startsWith('W/') && ifRange === etag;
    else match = !!lm && ifRange === lm;
    if (!match) { range = null; rec.ifRangeMismatch = true; }
  }

  if (range && range.unsatisfiable) {
    rec.status = 416;
    headers['Content-Range'] = `bytes */${size}`;
    headers['Content-Length'] = 0;
    res.writeHead(416, headers); res.end(); return;
  }

  let status = 200, start = 0, end = size - 1;
  if (range) {
    status = 206; start = range.start; end = range.end;
    if (o.rangeAdjust === 'expand') {
      start = Math.floor(start / MiB) * MiB;
      end = Math.min(size - 1, Math.ceil((end + 1) / MiB) * MiB - 1);
    } else if (o.rangeAdjust === 'shrink') {
      end = Math.min(end, start + MiB + 2);
    }
    const tot = o.crTotal === 'star' ? '*' : String(size);
    headers['Content-Range'] = `bytes ${start}-${end}/${tot}`;
  }
  const len = Math.max(0, end - start + 1);
  rec.served = [start, end];

  let useChunked = o.contentLength === false || plan.cleanEndAfter !== undefined;
  if (status === 200 && o.contentLength200 === false) useChunked = true;
  if (o.gzip) {
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
    useChunked = true;
  }
  if (!useChunked) headers['Content-Length'] = len;

  if (req.method === 'HEAD') {
    if (o.head === 'forbidden') { rec.status = 403; res.writeHead(403, { 'Content-Type': 'application/xml' }); res.end(); return; }
    if (o.head === 'notallowed') { rec.status = 405; res.writeHead(405, { Allow: 'GET' }); res.end(); return; }
    if (o.head === 'lie') headers['Content-Length'] = Math.max(0, len - MiB);
    rec.status = status;
    res.writeHead(status, headers); res.end(); return;
  }

  rec.status = status;
  if (plan.headerDelay) await sleep(plan.headerDelay);
  res.writeHead(status, headers);
  if (len === 0) { res.end(); return; }
  if (o.gzip) {
    const gz = zlib.createGzip({ level: 6 });
    gz.on('data', (d) => { ctx.count(fname, d.length); rec.sent += d.length; if (!res.write(d)) gz.pause(); });
    res.on('drain', () => gz.resume());
    gz.on('end', () => res.end());
    res.on('close', () => gz.destroy());
    await pump(res, ctx, f, start, end, plan, rec, gz);
    return;
  }
  await pump(res, ctx, f, start, end, plan, rec);
}

// ---------------------------------------------------------------------------
// Static: harness pages, harness script, library files.
// ---------------------------------------------------------------------------
function pageHtml(kind) {
  const libTag = kind === 'global' ? '<script src="/lib/index.global.js"></script>\n' : '';
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>rd harness</title>
${libTag}<script src="/harness/harness.js" data-kind="${kind}"></script>
</head><body><p>resumable-download test page (${kind})</p></body></html>`;
}

const MIME = { '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8', '.map': 'application/json', '.json': 'application/json', '.wasm': 'application/wasm', '.css': 'text/css' };

function serveStatic(res, root, rel) {
  const p = path.normalize(path.join(root, rel));
  if (!p.startsWith(root)) { res.writeHead(403); res.end(); return; }
  fs.stat(p, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store' });
    fs.createReadStream(p).pipe(res);
  });
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
function startServer({ port = 0, libDir, scenarios = [] }) {
  const ctxs = new Map();
  const cfgs = new Map(scenarios.map((s) => [s.name, s]));
  const signKey = crypto.randomBytes(16);
  const api = {
    port: 0,
    libDir,
    ctx(name) {
      if (!ctxs.has(name)) ctxs.set(name, new ScenarioCtx(name, (cfgs.get(name) || {}).server));
      return ctxs.get(name);
    },
    resetCtx(name) { const c = api.ctx(name); c.reset(); return c; },
    sign(pathname, ttlMs, extra = '') {
      const exp = Date.now() + ttlMs;
      const sig = crypto.createHmac('sha256', signKey).update(pathname + '|' + exp + '|' + extra).digest('hex').slice(0, 24);
      return `${pathname}?exp=${exp}&sig=${sig}${extra ? '&k=' + extra : ''}`;
    },
    checkSig(u) {
      const exp = Number(u.searchParams.get('exp'));
      const sig = u.searchParams.get('sig');
      const extra = u.searchParams.get('k') || '';
      const want = crypto.createHmac('sha256', signKey).update(u.pathname + '|' + exp + '|' + extra).digest('hex').slice(0, 24);
      if (sig !== want) return 'badsig';
      if (Date.now() > exp) return 'expired';
      return 'ok';
    },
    revoked: new Set(),
  };

  const handler = async (req, res) => {
    try {
      const host = req.headers.host || 'localhost';
      const u = new URL(req.url, 'http://' + host);
      const p = u.pathname;
      if (p === '/__verify' && req.method === 'POST') {
        const h = crypto.createHash('sha256');
        let n = 0;
        req.on('data', (d) => { h.update(d); n += d.length; });
        req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ size: n, sha256: h.digest('hex') })); });
        req.on('error', () => { try { res.destroy(); } catch {} });
        return;
      }
      if (p === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      if (p === '/harness/harness.js') return serveStatic(res, path.join(HERE, 'web'), 'harness.js');
      if (p.startsWith('/lib/')) {
        if (!api.libDir) { res.writeHead(404); res.end(); return; }
        return serveStatic(res, api.libDir, decodeURIComponent(p.slice(5)));
      }
      const m = /^\/sc\/([^/]+)\/(.*)$/.exec(p);
      if (m) {
        const name = m[1];
        const sub = m[2];
        const sc = cfgs.get(name);
        const ctx = api.ctx(name);
        const cfg = (sc && sc.server) || {};
        // Pages
        const pm = /(^|\/)(page|global)\.html$/.exec(sub);
        if (pm) {
          const prefix = cfg.pagePrefix || '';
          if (sub !== prefix + pm[2] + '.html') { res.writeHead(404); res.end(); return; }
          const h = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
          if (cfg.csp) h['Content-Security-Policy'] = cfg.csp;
          res.writeHead(200, h);
          res.end(pageHtml(pm[2] === 'global' ? 'global' : 'esm'));
          return;
        }
        if (cfg.route) {
          const handled = await cfg.route(req, res, ctx, sub, u, api);
          if (handled !== false) return;
        }
        const fm = /^(.*)f\/([^/]+)$/.exec(sub);
        if (fm && fm[1] === (cfg.filePrefix || '')) {
          return await serveFile(req, res, ctx, decodeURIComponent(fm[2]).replace(/\.bin$/, ''), cfg);
        }
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    } catch (e) {
      console.error('[server] handler error', e);
      try { res.writeHead(500); res.end(); } catch {}
    }
  };

  const servers = [];
  return new Promise((resolve, reject) => {
    const s1 = http.createServer(handler);
    s1.keepAliveTimeout = 5000;
    s1.on('error', reject);
    s1.listen(port, '127.0.0.1', () => {
      api.port = s1.address().port;
      servers.push(s1);
      const s2 = http.createServer(handler);
      s2.keepAliveTimeout = 5000;
      s2.on('error', () => resolve(api)); // no IPv6 loopback: fine
      s2.listen(api.port, '::1', () => { servers.push(s2); resolve(api); });
    });
    api.close = () => Promise.all(servers.map((s) => new Promise((r) => { s.close(() => r()); s.closeAllConnections && s.closeAllConnections(); })));
  });
}

module.exports = { startServer, fileInfo, precomputeAll, FILES, MiB, GiB, serveFile, sleep, FIXED_LM, LM_ALT, etagOf };

if (require.main === module) {
  const args = process.argv.slice(2);
  const port = Number((args[args.indexOf('--port') + 1]) || 8099) || 8099;
  const lib = args.includes('--lib') ? args[args.indexOf('--lib') + 1] : 'dist';
  const libDir = lib === 'stub' ? path.join(HERE, 'stub') : path.resolve(HERE, '..', 'dist');
  precomputeAll((m) => console.log(m));
  const { scenarios } = require('./scenarios');
  startServer({ port, libDir, scenarios }).then((s) => console.log(`listening on http://localhost:${s.port}/ (lib: ${libDir})`));
}
