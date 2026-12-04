'use strict';
// Fuzz HTTP server: serves pages, the library, and per-run files with a randomized personality
// and deterministic per-request faults. Node built-ins only.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { Rng } = require('./prng');
const { gen, garbage } = require('./content');
const { FAULTS } = require('./gen');

const HERE = __dirname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE_DATE = Date.parse('2026-03-03T10:00:00Z');
const httpDate = (ms) => new Date(ms).toUTCString();

// ---------------------------------------------------------------------------
// Server-side run state.
class JobSrv {
  constructor(run, jb) {
    this.run = run;
    this.jb = jb;
    this.key = jb.key;
    this.V = jb.V;
    this.vIdx = 0;
    this.sent = 0;            // body bytes written for this job (all requests)
    this.recs = [];
    this.counters = new Map();
    this.expired = new Set();
    this.changeAt = jb.change ? jb.change.at.slice() : [];
    this.changes = [];        // [{t, from, to, atBytes}]
    this.gone = false;
    this.goneAt = run.sc.personality.gone ? Math.floor(run.sc.personality.gone.at * jb.size) : null;
    this.nextSlot = 0;
  }
  ver() { return this.V[this.vIdx]; }
  count(n) {
    this.sent += n;
    this.run.touch();
    while (this.changeAt.length && this.sent >= this.changeAt[0]) {
      this.changeAt.shift();
      if (this.vIdx < this.V.length - 1) {
        this.changes.push({ t: Date.now(), from: this.vIdx, to: this.vIdx + 1, atBytes: this.sent });
        this.vIdx++;
      }
    }
    if (this.goneAt !== null && this.sent >= this.goneAt) this.gone = true;
  }
  async throttle(n, rate) {
    if (!rate) return;
    const now = Date.now();
    if (this.nextSlot < now) this.nextSlot = now;
    const wait = this.nextSlot - now;
    this.nextSlot += (n / rate) * 1000;
    if (wait > 0) await sleep(wait);
  }
}

class RunSrv {
  constructor(sc) {
    this.sc = sc;
    this.id = String(sc.seed) + '-' + crypto.randomBytes(3).toString('hex');
    this.jobs = new Map(sc.jobs.map((jb) => [jb.key, new JobSrv(this, jb)]));
    this.lastActivity = Date.now();
    this.verifies = [];
  }
  touch() { this.lastActivity = Date.now(); }
}

// ---------------------------------------------------------------------------
function parseRange(h, size) {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m) return { invalid: true };
  if (m[1] === '' && m[2] === '') return { invalid: true };
  let start, end;
  if (m[1] === '') {
    const n = parseInt(m[2], 10);
    if (n === 0 || size === 0) return { unsatisfiable: true };
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
    if (m[2] !== '' && parseInt(m[2], 10) < start) return { invalid: true };
  }
  if (start >= size) return { unsatisfiable: true };
  return { start, end };
}

function pickFault(job, rec, rangeWouldBe206) {
  const key = `${rec.method}|${rec.variant}|${rec.range || ''}`;
  const n = job.counters.get(key) || 0;
  job.counters.set(key, n + 1);
  const r = new Rng(job.run.sc.seed, job.key, 'req', key, n);
  rec.nth = n;
  let u = r.float();
  for (const f of job.jb.faults) {
    const d = FAULTS[f.kind];
    if (d.range && !rangeWouldBe206) continue;
    if ((u -= f.p) < 0) return { ...f, r };
  }
  return { kind: null, r };
}

function corsHeaders(req, res, mode) {
  const origin = req.headers.origin;
  if (mode === 'none' || !origin) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  if (mode === 'full') res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, ETag, Last-Modified, Accept-Ranges, Content-Disposition, Content-Encoding');
}

function etagFor(P, job, ver, rec, enc, fault) {
  let t;
  switch (P.etag) {
    case 'strong': t = `"${ver.tag}"`; break;
    case 'weak': t = `W/"${ver.tag}"`; break;
    case 'none': t = null; break;
    case 'perRequest': t = `"${ver.tag}-${job.recs.length}"`; break;
    case 'constant': t = `"${job.key}-same"`; break;
    case 'gzipSuffix': t = enc && enc !== 'x-fuzz-opaque' ? `"${ver.tag}-${enc}"` : `"${ver.tag}"`; break;
    default: t = null;
  }
  if (fault === 'validatorFlip') t = `"${ver.tag}-node2"`;
  return t;
}
function lmFor(P, job, ver, fault) {
  let d;
  switch (P.lastModified) {
    case 'fixed': d = httpDate(BASE_DATE + ver.idx * 86400000); break;
    case 'constant': d = httpDate(BASE_DATE); break;
    case 'perRequest': d = httpDate(BASE_DATE + job.recs.length * 1000); break;
    default: d = null;
  }
  if (fault === 'validatorFlip') d = httpDate(BASE_DATE - 7 * 86400000);
  return d;
}

// ---------------------------------------------------------------------------
async function serveFile(req, res, run, job, variant, srvApi) {
  const sc = run.sc;
  const P = sc.personality;
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  const cross = host === '127.0.0.1';
  // Any request whose Origin differs from this host (including "null" after a cross-origin
  // redirect) is a CORS request and gets the personality's CORS treatment.
  const corsReq = !!req.headers.origin && req.headers.origin !== `http://${req.headers.host}`;
  const rec = {
    i: job.recs.length, t: Date.now(), method: req.method, variant, host,
    range: req.headers.range || null, ifRange: req.headers['if-range'] || null,
    ae: req.headers['accept-encoding'] || '', status: 0, sent: 0, fault: null, v: job.vIdx,
    served: null, finished: false, closedEarly: false, enc: null,
  };
  job.recs.push(rec);
  run.touch();
  res.on('close', () => { if (!rec.finished) rec.closedEarly = true; rec.closedAt = Date.now(); run.touch(); });

  if (corsReq) corsHeaders(req, res, P.cors);
  if (req.method === 'OPTIONS') {
    rec.preflight = true;
    if (P.cors === 'none') { rec.status = 405; res.writeHead(405); res.end(); rec.finished = true; return; }
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD');
    if (req.headers['access-control-request-headers']) res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers']);
    res.setHeader('Access-Control-Max-Age', '5');
    rec.status = 204; res.writeHead(204); res.end(); rec.finished = true; return;
  }
  const end = (status, headers, body) => {
    rec.status = status;
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
    rec.finished = true;
  };
  if (job.expired.has(variant)) { rec.fault = 'expired'; return end(403, { 'Content-Type': 'text/plain' }, 'URL expired'); }
  if (variant === 'rd') {
    const code = P.redirect === 'cross302' ? 302 : Number(P.redirect) || 302;
    const pth = `/r/${run.id}/f/${job.key}/a/${job.jb.name}`;
    const loc = P.redirect === 'cross302' ? (cross ? `http://localhost:${srvApi.port}${pth}` : `http://127.0.0.1:${srvApi.port}${pth}`) : pth;
    rec.redirect = loc;
    return end(code, { Location: loc, 'Content-Length': 0 }, '');
  }
  if (job.gone) { rec.fault = 'gone'; return end(404, { 'Content-Type': 'text/plain' }, 'Not Found'); }

  const ver = job.ver();
  rec.v = ver.idx;
  const size = ver.size;

  // Would this be a 206 (before faults)?
  let range = null;
  if (rec.range && P.ranges === 'honor' && (req.method === 'GET' || req.method === 'HEAD')) range = parseRange(rec.range, size);
  if (range && range.invalid) range = null;
  const would206 = !!(range && !range.unsatisfiable);
  const fault = req.method === 'GET' ? pickFault(job, rec, would206) : { kind: null };
  let fk = fault.kind;
  rec.fault = fk;
  const fr = fault.r;

  // ---- faults that replace the response -----------------------------------
  if (fk === 'reset') { req.socket.destroy(); return; }
  if (fk === 'garbage') {
    try { req.socket.write('HTTP/1.1 2OO WHAT\r\nX: \u0000\u0001\r\n\r\n' + 'zz'.repeat(50)); } catch {}
    setTimeout(() => req.socket.destroy(), 20);
    return;
  }
  if (fk === 'stallHeaders') {
    const until = Date.now() + 60000;
    await new Promise((resolve) => { const t = setInterval(() => { if (res.destroyed || rec.closedEarly || Date.now() > until) { clearInterval(t); resolve(); } }, 50); });
    req.socket.destroy();
    return;
  }
  if (fk === 'delayHeaders') await sleep(Math.floor((sc.policy.stallTimeout || 30000) * 0.3));
  if (fk === 'status5xx' || fk === 'status4xx' || fk === 'status429' || fk === 'status503ra') {
    const code = fk === 'status429' ? 429 : fk === 'status503ra' ? 503 : fr.pick(fault.codes);
    const h = { 'Content-Type': 'text/plain' };
    if (fault.retryAfter === 'date') h['Retry-After'] = httpDate(Date.now() + 1500);
    else if (fault.retryAfter !== null && fault.retryAfter !== undefined) h['Retry-After'] = fault.retryAfter;
    const body = `error ${code}`;
    h['Content-Length'] = Buffer.byteLength(body);
    rec.errStatus = code;
    return end(code, h, body);
  }
  if (P.maxConcurrent && req.method === 'GET') {
    const active = job.recs.filter((x) => x.method === 'GET' && !x.finished && !x.closedEarly && x !== rec && x.status >= 200 && x.status < 300).length;
    if (active >= P.maxConcurrent) {
      rec.fault = 'limit429'; rec.errStatus = 429;
      return end(429, { 'Retry-After': '1', 'Content-Type': 'text/plain', 'Content-Length': 9 }, 'slow down');
    }
  }
  if (fk === 'html') {
    const body = '<!doctype html><html><head><title>Sign in</title></head><body><h1>Please sign in to continue</h1>' + 'x'.repeat(1500) + '</body></html>';
    return end(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' }, body);
  }

  // ---- normal response ---------------------------------------------------------
  // Encoding
  let enc = null;
  const accGzip = /\bgzip\b/.test(rec.ae);
  const accBr = /\bbr\b/.test(rec.ae);
  if (P.encoding === 'gzipNeg' && accGzip && !would206) enc = 'gzip';
  if (P.encoding === 'brNeg' && accBr && !would206) enc = 'br';
  if (P.encoding === 'gzipAlways') enc = 'gzip';
  if (P.encoding === 'opaque') enc = 'x-fuzz-opaque';
  if (size === 0 && enc !== 'x-fuzz-opaque') enc = null;
  if ((enc === 'gzip' || enc === 'br') && ['clShort', 'clLong', 'short206', 'long206'].includes(fk)) { fk = null; rec.fault = null; }

  const etag = etagFor(P, job, ver, rec, enc, fk);
  const lm = lmFor(P, job, ver, fk);
  const headers = { 'Content-Type': 'application/octet-stream' };
  if (etag) headers['ETag'] = etag;
  if (lm) headers['Last-Modified'] = lm;
  if (P.cacheControl) headers['Cache-Control'] = P.cacheControl;
  if (P.disposition) headers['Content-Disposition'] = P.disposition;
  if (P.acceptRanges === 'bytes') headers['Accept-Ranges'] = 'bytes'; // may be a lie when ranges are ignored
  if (P.acceptRanges === 'none') headers['Accept-Ranges'] = 'none';

  if (fk === 'ignoreRange') range = null;
  if (range && rec.ifRange && P.ifRange === 'honor') {
    let match;
    if (rec.ifRange.startsWith('"') || rec.ifRange.startsWith('W/')) match = !!etag && !etag.startsWith('W/') && !rec.ifRange.startsWith('W/') && rec.ifRange === etag;
    else match = !!lm && rec.ifRange === lm;
    if (!match) { range = null; rec.ifRangeMismatch = true; }
  }
  if (range && range.unsatisfiable) {
    if (size === 0 && P.emptyRange === '200') range = null;
    else {
      headers['Content-Range'] = `bytes */${size}`;
      headers['Content-Length'] = 0;
      rec.served = null;
      return end(416, headers, '');
    }
  }

  let status = 200, start = 0, endB = size - 1;
  if (range) {
    status = 206; start = range.start; endB = range.end;
    if (P.rangeAdjust === 'expand') {
      start = Math.floor(start / 65536) * 65536;
      endB = Math.min(size - 1, Math.ceil((endB + 1) / 65536) * 65536 - 1 + 65536);
    } else if (P.rangeAdjust === 'shrink') {
      endB = Math.min(endB, start + (P.shrinkCap || 262144) - 1);
    }
  }
  let len = Math.max(0, endB - start + 1);
  rec.status = status;
  rec.served = [start, endB];
  rec.enc = enc;

  // Body plan: data from `dataStart` (version content), `len` bytes, plus optional garbage tail.
  let dataStart = start;
  let bodyLen = len;
  let tail = 0;
  let declaredLen = len;
  const plan = {};
  if (status === 206) {
    const tot = P.crTotal === 'star' || fk === 'crStar' ? '*' : String(size);
    headers['Content-Range'] = `bytes ${start}-${endB}/${tot}`;
    // badCR: unparseable / self-contradictory, but never a plausible different total
    if (fk === 'badCR') headers['Content-Range'] = fr.pick([`bytes=${start}-${endB}/${size}`, `bytes ${start}-${endB}`, `${start}-${endB}/${size}`, `bytes ${endB + 1}-${start}/${size}`, 'bytes */*', 'bytes x-y/z']);
    // crTotalLie: well-formed, but claims a different file size
    if (fk === 'crTotalLie') headers['Content-Range'] = `bytes ${start}-${endB}/${size + fr.pick([1, 1000, 1 << 20])}`;
    if (fk === 'short206' && len > 1) { bodyLen = fr.int(0, len - 1); declaredLen = bodyLen; }
    if (fk === 'long206') { tail = fr.int(1, 65536); declaredLen = len + tail; }
    if (fk === 'wrongLabel') {
      const delta = fr.pick([-1, 1, -4096, 4096, 65536, -65536]);
      const s2 = Math.max(0, Math.min(size - len, start + delta));
      headers['Content-Range'] = `bytes ${s2}-${s2 + len - 1}/${size}`;
      if (s2 === start) rec.fault = 'wrongLabel-noop';
    }
    if (fk === 'crLie') {
      const delta = fr.pick([-1, 1, -4096, 4096, 65536, -65536]);
      dataStart = Math.max(0, Math.min(size - len, start + delta));
      if (dataStart === start) rec.fault = 'crLie-noop';
    }
    if (fk === 'clShort' && len > 1) { declaredLen = fr.int(1, len - 1); plan.closeAfter = true; }
  }
  if (fk === 'clLong') { declaredLen = len + fr.int(1, 100000); plan.closeAfter = true; plan.bodyCut = true; }
  if (fk === 'drop') plan.dropAfter = fr.int(0, Math.max(0, bodyLen - 1));
  if (fk === 'stallBody') plan.stallAfter = fr.int(0, Math.max(0, bodyLen - 1));
  if (fk === 'trickle') plan.trickle = fault.rate;
  if (fk === 'corrupt' && bodyLen > 0) {
    plan.corrupt = [];
    for (let k = 0, n = fr.int(1, 3); k < n; k++) plan.corrupt.push(dataStart + fr.int(0, bodyLen - 1));
  }

  let chunked = P.clMode === 'chunked' || (P.clMode === 'chunked200' && status === 200) || !!enc && enc !== 'x-fuzz-opaque';
  if (fk === 'clShort' || fk === 'clLong' || fk === 'short206' || fk === 'long206') chunked = false;
  if (enc) headers['Content-Encoding'] = enc;
  if (enc && enc !== 'x-fuzz-opaque') headers['Vary'] = 'Accept-Encoding';
  if (!chunked) headers['Content-Length'] = declaredLen;
  if (plan.closeAfter) headers['Connection'] = 'close';

  if (req.method === 'HEAD') {
    if (P.head === '403') { rec.status = 403; rec.errStatus = 403; return end(403, { 'Content-Type': 'application/xml' }, ''); }
    if (P.head === '405') { rec.status = 405; rec.errStatus = 405; return end(405, { Allow: 'GET' }, ''); }
    if (P.head === 'lie' && headers['Content-Length'] !== undefined) headers['Content-Length'] = Math.max(0, declaredLen - 1000);
    return end(status, headers, '');
  }

  res.writeHead(status, headers);
  if (bodyLen === 0 && tail === 0) {
    if (plan.closeAfter) { res.end(); rec.finished = true; setTimeout(() => req.socket.destroy(), 10); return; }
    res.end(); rec.finished = true; return;
  }

  let sink = res;
  let comp = null;
  if (enc === 'gzip' || enc === 'br') {
    comp = enc === 'gzip' ? zlib.createGzip({ level: 1 }) : zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } });
    comp.on('data', (d) => { job.count(d.length); rec.sent += d.length; if (!res.write(d)) comp.pause(); });
    res.on('drain', () => comp.resume());
    comp.on('end', () => { res.end(); rec.finished = true; });
    res.on('close', () => comp.destroy());
    sink = comp;
  }
  const ok = await pump(req, res, sink, !!comp, run, job, ver, dataStart, bodyLen, plan, rec);
  if (ok && tail > 0) {
    const g = garbage([sc.seed, job.key, rec.i], tail);
    job.count(g.length); rec.sent += g.length; rec.tail = g.length;
    res.write(g);
  }
  if (!ok) return;
  if (comp) { comp.end(); return; }
  if (plan.closeAfter) {
    res.end();
    rec.finished = !plan.bodyCut;
    setTimeout(() => req.socket.destroy(), 30);
    return;
  }
  res.end();
  rec.finished = true;
}

// Write `len` bytes of version content from `from`; returns false if the response was cut.
async function pump(req, res, sink, compressed, run, job, ver, from, len, plan, rec) {
  const PIECE = 64 * 1024;
  let pos = from;
  let sentHere = 0;
  const t0 = Date.now();
  const tp = run.sc.personality.throttle;
  while (sentHere < len) {
    if (rec.closedEarly || res.destroyed) return false;
    let n = Math.min(PIECE, len - sentHere);
    if (plan.dropAfter !== undefined) {
      if (sentHere >= plan.dropAfter) { rec.cut = 'drop'; req.socket.destroy(); return false; }
      n = Math.min(n, Math.max(1, plan.dropAfter - sentHere));
    }
    if (plan.stallAfter !== undefined) {
      if (sentHere >= plan.stallAfter) {
        rec.cut = 'stall';
        const until = Date.now() + 60000;
        while (!rec.closedEarly && !res.destroyed && Date.now() < until) await sleep(50);
        req.socket.destroy();
        return false;
      }
      n = Math.min(n, Math.max(1, plan.stallAfter - sentHere));
    }
    const trickle = plan.trickle && Date.now() - t0 < 1500 ? plan.trickle : 0;
    if (trickle) n = Math.min(n, 16384);
    if (tp) await job.throttle(n, tp);
    if (trickle) await sleep((n / trickle) * 1000);
    if (rec.closedEarly || res.destroyed) return false;
    const buf = gen(ver, pos, n);
    if (plan.corrupt) for (const o of plan.corrupt) if (o >= pos && o < pos + n) buf[o - pos] ^= 0xa5;
    if (!compressed) { job.count(n); rec.sent += n; }
    const ok = sink.write(buf);
    pos += n; sentHere += n;
    if (!ok) {
      await new Promise((resolve) => {
        const done = () => { sink.removeListener('drain', done); res.removeListener('close', done); resolve(); };
        sink.once('drain', done); res.once('close', done);
      });
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Verify: hash the POSTed file and compare it against every version of the job's file.
function handleVerify(req, res, run, job) {
  const h = crypto.createHash('sha256');
  let n = 0;
  const cmp = job.V.map(() => ({ firstDiff: -1 }));
  let buffered = [];
  let bufLen = 0;
  const check = (buf, off) => {
    job.V.forEach((v, i) => {
      if (cmp[i].firstDiff >= 0) return;
      const avail = Math.max(0, Math.min(buf.length, v.size - off));
      if (avail > 0) {
        const ref = gen(v, off, avail);
        if (!ref.equals(buf.subarray(0, avail))) {
          for (let k = 0; k < avail; k++) if (ref[k] !== buf[k]) { cmp[i].firstDiff = off + k; break; }
          return;
        }
      }
      if (avail < buf.length) cmp[i].firstDiff = off + avail; // longer than this version
    });
  };
  let off = 0;
  req.on('data', (d) => {
    h.update(d); n += d.length;
    buffered.push(d); bufLen += d.length;
    if (bufLen >= 1 << 20) { const b = Buffer.concat(buffered); check(b, off); off += b.length; buffered = []; bufLen = 0; }
  });
  req.on('end', () => {
    if (bufLen) { const b = Buffer.concat(buffered); check(b, off); off += b.length; }
    const result = {
      size: n, sha256: h.digest('hex'),
      versions: job.V.map((v, i) => ({ idx: i, size: v.size, match: cmp[i].firstDiff < 0 && n === v.size, firstDiff: cmp[i].firstDiff >= 0 ? cmp[i].firstDiff : (n < v.size ? n : -1) })),
    };
    run.verifies.push({ job: job.key, ...result });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(result));
  });
  req.on('error', () => { try { res.destroy(); } catch {} });
}

// ---------------------------------------------------------------------------
const MIME = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8', '.map': 'application/json' };
function serveStatic(res, root, rel) {
  const p = path.normalize(path.join(root, rel));
  if (!p.startsWith(root)) { res.writeHead(403); res.end(); return; }
  fs.stat(p, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store' });
    fs.createReadStream(p).pipe(res);
  });
}

function pageHtml(kind) {
  const libTag = kind === 'global' ? '<script src="/lib/index.global.js"></script>\n' : '';
  return `<!doctype html><html><head><meta charset="utf-8"><title>rd fuzz</title>
${libTag}<script src="/fuzz/page.js" data-kind="${kind}"></script>
</head><body>resumable-download fuzz page (${kind})</body></html>`;
}

function startServer({ libDir, port = 0 }) {
  const runs = new Map();
  const api = { port: 0, runs, libDir };
  const handler = async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname;
      if (p === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      if (p === '/fuzz/page.js') return serveStatic(res, HERE, 'page.js');
      if (p.startsWith('/lib/')) return serveStatic(res, api.libDir, decodeURIComponent(p.slice(5)));
      let m = /^\/__verify\/([^/]+)\/([^/]+)$/.exec(p);
      if (m && req.method === 'POST') {
        const run = runs.get(m[1]); const job = run && run.jobs.get(m[2]);
        if (!job) { res.writeHead(404); res.end(); return; }
        return handleVerify(req, res, run, job);
      }
      m = /^\/r\/([^/]+)\/(page|global)\.html$/.exec(p);
      if (m) {
        if (!runs.has(m[1])) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(pageHtml(m[2] === 'global' ? 'global' : 'esm'));
        return;
      }
      m = /^\/r\/([^/]+)\/f\/([^/]+)\/([^/]+)\/(.+)$/.exec(p);
      if (m) {
        const run = runs.get(m[1]); const job = run && run.jobs.get(m[2]);
        if (!job) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('no such run'); return; }
        return await serveFile(req, res, run, job, m[3], api);
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found');
    } catch (e) {
      console.error('[fuzz-server] handler error', e);
      try { res.writeHead(500); res.end(); } catch {}
    }
  };
  const servers = [];
  return new Promise((resolve, reject) => {
    const s1 = http.createServer(handler);
    s1.keepAliveTimeout = 5000;
    s1.on('error', reject);
    s1.on('clientError', (e, sock) => { try { sock.destroy(); } catch {} });
    s1.listen(port, '127.0.0.1', () => {
      api.port = s1.address().port;
      servers.push(s1);
      const s2 = http.createServer(handler);
      s2.keepAliveTimeout = 5000;
      s2.on('clientError', (e, sock) => { try { sock.destroy(); } catch {} });
      s2.on('error', () => resolve(api));
      s2.listen(api.port, '::1', () => { servers.push(s2); resolve(api); });
    });
    api.register = (sc) => { const run = new RunSrv(sc); runs.set(run.id, run); return run; };
    api.unregister = (run) => runs.delete(run.id);
    api.close = () => Promise.all(servers.map((s) => new Promise((r) => { s.close(() => r()); s.closeAllConnections && s.closeAllConnections(); })));
  });
}

module.exports = { startServer };
