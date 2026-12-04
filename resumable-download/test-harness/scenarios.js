'use strict';
// Scenario definitions: server behaviour + browser-side expectations (API.md only).
// Names are deliberately opaque.
const { fileInfo, MiB, sleep, FIXED_LM, LM_ALT } = require('./server');
const { fmtB } = require('./kit');

const SLACK = 3 * MiB;

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function reqSpan(req, f) {
  const h = req.headers.range;
  const m = h && /^bytes=(\d*)-(\d*)$/.exec(h);
  if (!m || m[1] === '') return { start: 0, end: f.size - 1, ranged: false };
  const start = +m[1];
  const end = m[2] === '' ? f.size - 1 : Math.min(+m[2], f.size - 1);
  return { start, end, ranged: true };
}

// --- shared building blocks ---------------------------------------------------
async function setup(t, { page = 'page.html', host = 'localhost', opts, quota, browser } = {}) {
  const B = browser || await t.browser();
  const P = await B.open(page, { host, quota });
  await P.mgr(opts);
  return { B, P };
}

function spec(t, fi, { size, sha, chunks, id, url, host, ...rest } = {}) {
  const s = { url: url || t.url(fi.name, { host }) };
  if (id) s.id = id;
  if (size) s.size = fi.size;
  if (sha) s.sha256 = fi.sha256;
  if (chunks) s.chunks = fi.chunks(chunks);
  return Object.assign(s, rest);
}

async function simple(t, fi, { specOpts = {}, opts, page, fileHost, expect = 'done', codes, timeout = 60000, versions } = {}) {
  const { P } = await setup(t, { page, opts });
  const sp = spec(t, fi, { host: fileHost, ...specOpts });
  const a = await P.add(sp);
  await P.start(a.key);
  if (expect === 'done') { const s = await t.expectDone(P, a.key, fi, { timeout }); return { P, key: a.key, s }; }
  if (expect === 'any') { const r = await t.expectDoneAnyOrError(P, a.key, versions, codes, { timeout }); return { P, key: a.key, r }; }
  const r = await t.expectError(P, a.key, codes, { timeout });
  return { P, key: a.key, r };
}

function checkOnce(t, fi, extra = MiB) {
  const got = t.served(fi.name);
  t.check(got <= fi.size + extra, `expected the file to be fetched once (~${fmtB(fi.size)}); ${fmtB(got)} were transferred`);
}

// Start, interrupt with pause() at `frac`, check pause semantics, resume, finish.
async function pauseResume(t, fi, { specOpts = {}, opts, frac = 0.4, checkBytes = true, beforeResume, expectFi } = {}) {
  const { P } = await setup(t, { opts });
  const a = await P.add(spec(t, fi, specOpts));
  const s0 = await P.start(a.key);
  await P.waitProgress(a.key, fi.size * frac);
  await P.pause(a.key);
  let s = await P.state(a.key);
  t.check(s.status === 'paused', `after pause() resolved, status is '${s.status}' (expected 'paused')`);
  const B0 = s.bytesDone;
  await sleep(400);
  const quiet = await t.quietFor(1000);
  t.check(quiet === 0, `network transfer continued after pause() resolved (${fmtB(quiet)} in 1s)`);
  const o = await P.outcome(a.key);
  t.check(o === null, `start() promise settled while paused (${o && (o.ok ? 'resolved' : 'rejected ' + o.code)})`);
  s = await P.state(a.key);
  t.check(s.status === 'paused' && s.bytesDone === B0, `state changed while paused: ${s.status}, bytesDone ${B0} -> ${s.bytesDone}`);
  if (beforeResume) await beforeResume(P, a.key);
  await t.serverIdle();
  const S1 = t.served();
  const r = await P.start(a.key, 'resume');
  t.check(r.same, 'resume() did not return the same pending promise as start()');
  t.sc.state.rate = 0;
  const done = await t.expectDone(P, a.key, expectFi || fi, { timeout: 60000 });
  if (checkBytes) t.expectResumeBytes(t.served() - S1, fi.size - B0, 'after pause()/resume()');
  return { P, key: a.key, done, B0 };
}

const scenarios = [];
const S = (def) => { scenarios.push(def); };

// ============================================================================
S({ name: 's01', timeout: 120000, server: { disposition: 'attachment; filename="alpha.bin"' },
  async run(t) {
    const fi = t.file('alpha');
    const { s } = await simple(t, fi, { specOpts: { size: true, sha: true, id: 'a1' } });
    t.check(s.resumable === true, `expected resumable === true at done; observed ${s.resumable}`);
    t.check(s.fileName === 'alpha.bin', `expected fileName 'alpha.bin' (from Content-Disposition); observed ${JSON.stringify(s.fileName)}`);
    checkOnce(t, fi);
  } });

S({ name: 's02', timeout: 120000, server: {},
  async run(t) {
    const fi = t.file('m64');
    const { s } = await simple(t, fi, { page: 'global.html' });
    t.check(s.resumable === true, `expected resumable === true at done; observed ${s.resumable}`);
    checkOnce(t, fi);
  } });

S({ name: 's03', timeout: 120000, server: {},
  async run(t) {
    const fi = t.file('ch3p1');
    const { s } = await simple(t, fi, { opts: { chunkSize: 4 * MiB }, specOpts: { size: true, sha: true, chunks: 8 * MiB, fileName: 'override.dat' } });
    t.check(s.fileName === 'override.dat', `expected fileName 'override.dat' (spec.fileName); observed ${JSON.stringify(s.fileName)}`);
    checkOnce(t, fi);
  } });

S({ name: 's04', timeout: 60000, server: {},
  async run(t) {
    const fi = t.file('empty');
    await simple(t, fi, { specOpts: { size: false, sha: true } });
  } });

S({ name: 's05', timeout: 60000,
  server: { route: async (req, res, ctx, sub, u, api) => {
    if (sub === 'dl/My%20Tiny%20File.bin' || sub === 'dl/My Tiny File.bin') return require('./server').serveFile(req, res, ctx, 'tiny', {});
    return false;
  } },
  async run(t) {
    const fi = t.file('tiny');
    const url = `${t.origin()}/sc/${t.name}/dl/My%20Tiny%20File.bin?token=abc123`;
    const { s } = await simple(t, fi, { specOpts: { url } });
    t.check(['My Tiny File.bin', 'My%20Tiny%20File.bin'].includes(s.fileName), `expected fileName derived from the URL path ('My Tiny File.bin'); observed ${JSON.stringify(s.fileName)}`);
  } });

S({ name: 's06', timeout: 150000, server: { throttle: 24 * MiB },
  async run(t) {
    const fi = t.file('m64');
    const { P } = await setup(t);
    const a = await P.add(spec(t, fi, { id: 'pp' }));
    await P.start(a.key);
    await P.waitProgress(a.key, fi.size * 0.3);
    await P.pause(a.key);
    let s = await P.state(a.key);
    t.check(s.status === 'paused', `after pause() resolved, status is '${s.status}' (expected 'paused')`);
    const B0 = s.bytesDone;
    await sleep(400);
    const q = await t.quietFor(1000);
    t.check(q === 0, `network transfer continued after pause() resolved (${fmtB(q)} in 1s)`);
    t.check((await P.outcome(a.key)) === null, 'start() promise settled while paused');
    await t.serverIdle();
    const S1 = t.served();
    const r1 = await P.start(a.key, 'resume');
    t.check(r1.same, 'resume() did not return the same pending promise as start()');
    const r2 = await P.start(a.key, 'start');
    t.check(r2.same, 'calling start() again while pending did not return the same promise');
    await P.waitProgress(a.key, fi.size * 0.65);
    await P.pause(a.key);
    s = await P.state(a.key);
    t.check(s.status === 'paused', `after second pause(), status is '${s.status}'`);
    await sleep(300);
    await P.start(a.key, 'resume');
    t.sc.state.rate = 0;
    await t.expectDone(P, a.key, fi);
    t.expectResumeBytes(t.served() - S1, fi.size - B0, 'after pause()/resume()');
    const log = await P.log(a.key);
    for (let i = 1; i < log.length; i++) {
      t.check(log[i].bytesDone >= log[i - 1].bytesDone, `bytesDone decreased (${log[i - 1].bytesDone} -> ${log[i].bytesDone}) during a plain pause/resume`);
    }
    t.check(log.some((x) => x.status === 'paused'), "subscribe() never reported status 'paused'");
  } });

S({ name: 's07', timeout: 150000, server: { throttle: 24 * MiB },
  async run(t) {
    const fi = t.file('m64');
    const { P } = await setup(t);
    const sp = spec(t, fi, { id: 'rl', sha: true });
    let a = await P.add(sp);
    await P.start(a.key);
    const s = await P.waitProgress(a.key, fi.size * 0.4);
    const B0 = s.bytesDone;
    await P.reload();
    await t.serverIdle();
    const S1 = t.served();
    await P.mgr();
    const g = await P.dm('get', 'rl');
    t.check(g.ok && g.value === undefined, 'dm.get(id) returned a job after reload before dm.add() was called');
    const l = await P.dm('list');
    t.check(l.ok, `dm.list() failed after reload: ${l.message}`);
    const st = Array.isArray(l.value) && l.value.find((x) => x.id === 'rl');
    t.check(st, 'dm.list() after reload does not include the job stored by the previous page load');
    t.check(st.bytesDone > 0, `dm.list() after reload reports bytesDone ${st.bytesDone} for a partially downloaded job`);
    a = await P.add(sp);
    await P.start(a.key);
    t.sc.state.rate = 0;
    await t.expectDone(P, a.key, fi);
    t.expectResumeBytes(t.served() - S1, fi.size - B0, 'after reload and resume');
    // completed job must be restored as done without downloading again
    await P.reload();
    await t.serverIdle();
    const S2 = t.served();
    await P.mgr();
    a = await P.add(sp);
    await P.start(a.key);
    const o = await P.waitOutcome(a.key, 20000);
    t.check(o.ok, `start() on a job completed in an earlier page load rejected (${o.code}: ${o.message})`);
    const s2 = await P.state(a.key);
    t.check(s2.status === 'done', `restored completed job has status '${s2.status}'`);
    await t.expectFile(P, a.key, fi);
    const extra = t.served() - S2;
    t.check(extra <= 256 * 1024, `a job completed in an earlier page load downloaded ${fmtB(extra)} again`);
  } });

S({ name: 's08', timeout: 300000, server: { throttle: 100 * MiB },
  async run(t) {
    const fi = t.file('big');
    const B = await t.browser();
    let P = await B.open();
    await P.mgr();
    const sp = spec(t, fi, { id: 'br', size: true });
    let a = await P.add(sp);
    await P.start(a.key);
    const s = await P.waitProgress(a.key, fi.size * 0.3, 120000);
    const B0 = s.bytesDone;
    await B.close();
    await t.serverIdle();
    const S1 = t.served();
    const B2 = await t.browser(B.dir);
    P = await B2.open();
    await P.mgr();
    a = await P.add(sp);
    await P.start(a.key);
    t.sc.state.rate = 0;
    await t.expectDone(P, a.key, fi, { timeout: 200000 });
    t.expectResumeBytes(t.served() - S1, fi.size - B0, 'after a browser restart');
  } });

S({ name: 's09', timeout: 200000, server: { throttle: 40 * MiB },
  async run(t) {
    const fi = t.file('m100');
    const B = await t.browser();
    let P = await B.open();
    await P.mgr();
    const sp = spec(t, fi, { id: 'cr', sha: true });
    let a = await P.add(sp);
    await P.start(a.key);
    const s = await P.waitProgress(a.key, fi.size * 0.4);
    // bytesDone is "durably stored"; give it a moment so a few progress updates are past
    const B0 = s.bytesDone;
    await B.kill();
    await t.serverIdle();
    const S1 = t.served();
    const B2 = await t.browser(B.dir);
    P = await B2.open();
    await P.mgr();
    a = await P.add(sp);
    await P.start(a.key);
    t.sc.state.rate = 0;
    await t.expectDone(P, a.key, fi, { timeout: 120000 });
    t.expectResumeBytes(t.served() - S1, fi.size - B0, 'after the browser process was killed and restarted');
  } });

S({ name: 's10', timeout: 150000, server: { throttle: 20 * MiB },
  async run(t) {
    const fi = t.file('m48');
    const { P } = await setup(t, { opts: { storage: 'idb' } });
    const sp = spec(t, fi, { id: 'idb', size: true, sha: true });
    let a = await P.add(sp);
    await P.start(a.key);
    const s = await P.waitProgress(a.key, fi.size * 0.4);
    await P.reload();
    await t.serverIdle();
    const S1 = t.served();
    await P.mgr({ storage: 'idb' });
    a = await P.add(sp);
    await P.start(a.key);
    t.sc.state.rate = 0;
    await t.expectDone(P, a.key, fi);
    t.expectResumeBytes(t.served() - S1, fi.size - s.bytesDone, 'after reload and resume');
  } });

S({ name: 's11', timeout: 150000, server: { throttle: 20 * MiB },
  async run(t) {
    const fi = t.file('m48');
    const other = t.file('alpha');
    const { P } = await setup(t, { opts: { storage: 'opfs', namespace: 'ns-a' } });
    let a = await P.add(spec(t, fi, { id: 'x' }));
    await P.start(a.key);
    await P.waitProgress(a.key, fi.size * 0.35);
    const s = await P.state(a.key);
    await P.ev(() => T.destroy('m'));
    await sleep(500);
    const q = await t.quietFor(1000);
    t.check(q === 0, `network transfer continued after dm.destroy() (${fmtB(q)} in 1s)`);
    await t.serverIdle();
    const S1 = t.served();
    await P.mgr({ storage: 'opfs', namespace: 'ns-a' }, 'm2');
    a = await P.add(spec(t, fi, { id: 'x' }), 'm2', 'x2');
    await P.start(a.key);
    t.sc.state.rate = 0;
    await t.expectDone(P, a.key, fi);
    t.expectResumeBytes(t.served() - S1, fi.size - s.bytesDone, 'after dm.destroy() and a new manager continuing the job');
    await P.mgr({ namespace: 'ns-b' }, 'm3');
    const l = await P.dm('list', undefined, 'm3');
    t.check(l.ok, `dm.list() failed: ${l.message}`);
    t.check(!(l.value || []).some((x) => x.id === 'x'), 'dm.list() of another namespace includes a job stored in a different namespace');
    a = await P.add(spec(t, other, { id: 'x' }), 'm3', 'x3');
    await P.start(a.key);
    await t.expectDone(P, a.key, other);
  } });

S({ name: 's12', timeout: 150000, server: { throttle: 20 * MiB },
  async run(t) {
    const fi = t.file('m48');
    const fj = t.file('alpha');
    const { P } = await setup(t);
    let a = await P.add(spec(t, fi, { id: 'c' }));
    await P.start(a.key);
    await P.waitProgress(a.key, fi.size * 0.3);
    t.phase = 'cancel()';
    const c = await P.call(a.key, 'cancel', 20000);
    t.check(c.ok, `cancel() did not resolve: ${c.message}`);
    await t.expectError(P, a.key, ['CANCELED'], { timeout: 10000, status: 'canceled' });
    await sleep(300);
    const q = await t.quietFor(1000);
    t.check(q === 0, `network transfer continued after cancel() resolved (${fmtB(q)} in 1s)`);
    let l = await P.dm('list');
    t.check(l.ok && !(l.value || []).some((x) => x.id === 'c'), 'dm.list() still includes a canceled job');

    // remove() while paused
    const b = await P.add(spec(t, fj, { id: 'd' }));
    await P.start(b.key);
    await P.waitProgress(b.key, fj.size * 0.3);
    await P.pause(b.key);
    const r = await P.dm('remove', 'd', 'm', 20000);
    t.check(r.ok, `dm.remove() did not resolve: ${r.message}`);
    await t.expectError(P, b.key, ['CANCELED'], { timeout: 10000, status: 'canceled' });
    l = await P.dm('list');
    t.check(l.ok && !(l.value || []).some((x) => x.id === 'd'), 'dm.list() still includes a removed job');

    // stored data is gone: a fresh page must download everything again
    await P.reload();
    await P.mgr();
    a = await P.add(spec(t, fi, { id: 'c' }));
    await sleep(500);
    const s = await P.state(a.key);
    t.check(s.bytesDone === 0, `a canceled job was restored with bytesDone ${s.bytesDone} (its data should be deleted)`);
    await t.serverIdle();
    const S1 = t.served();
    await P.start(a.key);
    t.sc.state.rate = 0;
    await t.expectDone(P, a.key, fi);
    t.check(t.served() - S1 >= fi.size - MiB, 'after cancel(), adding the job again completed without downloading the whole file (stored data was not deleted)');
  } });

S({ name: 's13', timeout: 120000,
  server: { throttle: 30 * MiB, disposition: "attachment; filename=\"resume - v2.bin\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%E2%80%94%20v2.bin" },
  async run(t) {
    const fi = t.file('m48');
    const { P } = await setup(t);
    const url = t.url('m48');
    const a1 = await P.add({ url, id: 'st' });
    t.check(a1.id === 'st', `job.id is ${JSON.stringify(a1.id)} (expected 'st')`);
    t.check(a1.state.status === 'idle', `status right after add() is '${a1.state.status}' (expected 'idle')`);
    t.check(a1.state.bytesDone === 0, `bytesDone right after add() is ${a1.state.bytesDone}`);
    t.check(a1.state.url === url, `state.url is ${JSON.stringify(a1.state.url)} (expected ${url})`);
    t.check(a1.state.error === null, 'state.error is not null right after add()');
    t.check(a1.state.resumable === null, `resumable right after add() is ${a1.state.resumable} (expected null until known)`);
    t.check(a1.state.total === null, `total right after add() (no spec.size) is ${a1.state.total} (expected null until known)`);
    t.check(a1.state.speed === 0, `speed right after add() is ${a1.state.speed}`);
    const a2 = await P.add({ url, id: 'st' });
    t.check(a2.sameObject, 'dm.add() with an existing id did not return the existing job');
    const g = await P.dm('get', 'st');
    t.check(g.ok && g.value && g.value.isKnown, 'dm.get(id) did not return the job added in this page load');
    const s1 = await P.start('st');
    const s2 = await P.start('st');
    t.check(s2.same, 'calling start() twice did not return the same pending promise');
    await P.waitProgress('st', fi.size * 0.2);
    const st = await P.state('st');
    t.check(st.status === 'downloading', `status during download is '${st.status}'`);
    const s = await t.expectDone(P, 'st', fi);
    t.check(s.resumable === true, `resumable is ${s.resumable} at done for a server with byte ranges`);
    t.check(s.fileName === 'résumé — v2.bin', `expected fileName 'résumé — v2.bin' (Content-Disposition filename*); observed ${JSON.stringify(s.fileName)}`);
    await sleep(300);
    const log = await P.log('st');
    t.check(log.length > 0, 'subscribe() listener was never called');
    t.check(log[log.length - 1].status === 'done', `last state delivered to subscribe() is '${log[log.length - 1].status}', not 'done'`);
    t.check(log.some((x) => x.status === 'downloading' && x.speed > 0), 'speed was never > 0 while downloading');
    for (let i = 1; i < log.length; i++) t.check(log[i].bytesDone >= log[i - 1].bytesDone, `bytesDone decreased (${log[i - 1].bytesDone} -> ${log[i].bytesDone})`);
    for (const x of log) if (x.total !== null) t.check(x.total === fi.size, `total reported as ${x.total} (file is ${fi.size} bytes)`);
    // progress notification rate: "at most about 10 times a second"
    const prog = log.filter((x, i) => i > 0 && x.status === log[i - 1].status && x.status === 'downloading');
    let maxWin = 0;
    for (let i = 0, j = 0; i < prog.length; i++) { while (prog[i].t - prog[j].t > 1000) j++; maxWin = Math.max(maxWin, i - j + 1); }
    t.check(maxWin <= 15, `subscribe() was called ${maxWin} times within one second for progress (contract: about 10/s)`);
    t.check(log.filter((x) => x.status === 'downloading').length >= 3, 'fewer than 3 progress notifications during a ~1.5 s download');
    const n = log.length;
    await P.ev(() => T.unsubscribe('st'));
    const l = await P.dm('list');
    t.check(l.ok && (l.value || []).some((x) => x.id === 'st' && x.status === 'done'), "dm.list() does not include the finished job with status 'done'");
  } });

// --- servers without (working) ranges ---------------------------------------
S({ name: 's14', timeout: 120000, server: { ranges: 'ignore' },
  async run(t) {
    const fi = t.file('m48');
    const { s } = await simple(t, fi, { specOpts: { sha: true } });
    t.check(s.resumable === false, `expected resumable === false for a server that ignores ranges; observed ${s.resumable}`);
  } });

S({ name: 's15', timeout: 120000,
  server: { ranges: 'ignore', contentLength: false,
    plan: (ctx, req) => { if (req.method === 'GET' && !ctx.state.dropped) { ctx.state.dropped = true; return { dropAfter: Math.floor(40 * MiB / 2) }; } } },
  async run(t) {
    const fi = t.file('v1');
    const { s } = await simple(t, fi, {});
    t.check(s.resumable === false, `expected resumable === false; observed ${s.resumable}`);
  } });

S({ name: 's16', timeout: 120000, server: { ranges: 'ignore', acceptRanges: 'always' },
  async run(t) { await simple(t, t.file('m48'), { specOpts: { size: true, sha: true } }); } });

S({ name: 's17', timeout: 150000, server: { acceptRanges: false, throttle: 24 * MiB },
  async run(t) {
    const fi = t.file('m64');
    const { done } = await pauseResume(t, fi, { specOpts: { sha: true } });
    t.check(done.resumable === true, `server honours byte ranges but resumable is ${done.resumable}`);
  } });

S({ name: 's18', timeout: 120000, server: { head: 'forbidden' },
  async run(t) { await simple(t, t.file('alpha'), { specOpts: { size: true, sha: true } }); } });

S({ name: 's19', timeout: 120000, server: { head: 'lie' },
  async run(t) { const fi = t.file('m48'); await simple(t, fi, { expect: 'any', versions: [fi], codes: ['FILE_CHANGED'] }); } });

S({ name: 's20', timeout: 120000, server: { rangeAdjust: 'expand' },
  async run(t) { await simple(t, t.file('m64'), {}); } });

S({ name: 's21', timeout: 120000, server: { rangeAdjust: 'shrink' },
  async run(t) { await simple(t, t.file('alpha'), { specOpts: { size: true } }); } });

S({ name: 's22', timeout: 120000, server: { crTotal: 'star', contentLength200: false },
  async run(t) { await simple(t, t.file('alpha'), { specOpts: { size: true, sha: true } }); } });

S({ name: 's23', timeout: 120000, server: { gzip: true, ranges: 'ignore' },
  async run(t) { await simple(t, t.file('text'), { specOpts: { sha: true } }); } });

// --- flaky network --------------------------------------------------------------
S({ name: 's24', timeout: 150000,
  server: { plan: (ctx, req, rec, f) => {
    if (req.method !== 'GET') return;
    const r = ctx.state.rng || (ctx.state.rng = mulberry32(1234));
    ctx.state.drops = ctx.state.drops || 0;
    const sp = reqSpan(req, f);
    const len = sp.end - sp.start + 1;
    if (ctx.state.drops < 12 && r() < 0.5) { ctx.state.drops++; return { dropAfter: Math.floor(r() * Math.min(len, 8 * MiB)) }; }
  } },
  async run(t) {
    const fi = t.file('m64');
    await simple(t, fi, { specOpts: { sha: true } });
    const drops = t.sc.state.drops || 0;
    const got = t.served(fi.name);
    const allow = fi.size + drops * 8 * MiB + SLACK;
    t.check(got <= allow, `stored bytes were downloaded again: ${fmtB(got)} transferred in total for a ${fmtB(fi.size)} file (allowance ${fmtB(allow)})`);
  } });

S({ name: 's25', timeout: 120000,
  server: { plan: (ctx, req) => { if (req.method === 'GET') { ctx.state.g = (ctx.state.g || 0) + 1; if (ctx.state.g === 2 || ctx.state.g === 5) return { stallAfter: MiB }; } } },
  async run(t) { await simple(t, t.file('m48'), { opts: { stallTimeout: 1500 }, specOpts: { size: true, sha: true }, timeout: 60000 }); } });

S({ name: 's26', timeout: 120000,
  server: { plan: (ctx, req, rec) => { if (rec.n === 1 || rec.n === 3) return { noResponse: true }; } },
  async run(t) { await simple(t, t.file('alpha'), { opts: { stallTimeout: 1500 }, specOpts: { size: true, sha: true }, timeout: 60000 }); } });

S({ name: 's27', timeout: 150000,
  server: { plan: (ctx, req, rec, f) => { if (req.method === 'GET') { const sp = reqSpan(req, f); if (sp.end - sp.start + 1 > MiB) return { dropAfter: MiB }; } } },
  async run(t) { await simple(t, t.file('m48'), { opts: { maxRetries: 2 }, specOpts: { sha: true }, timeout: 120000 }); } });

S({ name: 's28', timeout: 120000,
  server: { plan: (ctx, req, rec) => {
    if (rec.n <= 3) return { status: 503, retryAfter: 1 };
    if (rec.n <= 5) return { status: 429, retryAfter: 1 };
  } },
  async run(t) { await simple(t, t.file('alpha'), { specOpts: { sha: true } }); } });

S({ name: 's29', timeout: 90000, server: { plan: () => ({ status: 404, body: 'Not Found' }) },
  async run(t) { await simple(t, t.file('alpha'), { opts: { maxRetries: 3 }, expect: 'error', codes: ['HTTP_ERROR'], timeout: 60000 }); } });

S({ name: 's30', timeout: 90000,
  server: { plan: (ctx, req, rec, f) => {
    if (req.method !== 'GET') return;
    const X = 20 * MiB + 5;
    const sp = reqSpan(req, f);
    if (sp.start <= X && sp.end >= X) return { status: 500, body: 'Internal Server Error' };
  } },
  async run(t) { await simple(t, t.file('m48'), { opts: { maxRetries: 3 }, expect: 'error', codes: ['HTTP_ERROR'], timeout: 60000 }); } });

S({ name: 's31', timeout: 90000, server: { plan: () => ({ reset: true }) },
  async run(t) { await simple(t, t.file('alpha'), { opts: { maxRetries: 3 }, expect: 'error', codes: ['NETWORK'], timeout: 60000 }); } });

S({ name: 's32', timeout: 90000, server: { plan: () => ({ html: true }) },
  async run(t) { await simple(t, t.file('alpha'), { opts: { maxRetries: 3 }, specOpts: { size: true, sha: true }, expect: 'error', codes: ['SIZE_MISMATCH', 'INTEGRITY'], timeout: 60000 }); } });

S({ name: 's33', timeout: 120000,
  server: { plan: (ctx, req) => { if (req.method === 'GET') { ctx.state.g = (ctx.state.g || 0) + 1; if (ctx.state.g === 2) return { html: true }; } } },
  async run(t) { await simple(t, t.file('m48'), {}); } });

// --- file changes on the server -----------------------------------------------
const switchAt = (frac, from, to) => (ctx) => {
  if (!ctx.state.switched && ctx.total >= frac * 40 * MiB) ctx.state.switched = true;
  return ctx.state.switched ? to : from;
};

S({ name: 's34', timeout: 120000, server: { version: switchAt(0.4, 'v1', 'v2') },
  async run(t) { await simple(t, t.file('v2'), { specOpts: { url: t.url('v1') } }); } });

S({ name: 's35', timeout: 120000,
  server: { version: switchAt(0.4, 'v1', 'v2'), etag: 'none', lastModified: (ctx, f) => (f.name === 'v1' ? FIXED_LM : LM_ALT) },
  async run(t) { await simple(t, t.file('v2'), { specOpts: { url: t.url('v1') } }); } });

S({ name: 's36', timeout: 120000, server: { version: switchAt(0.4, 'v1', 'v3'), etag: 'none', lastModified: false },
  async run(t) { await simple(t, t.file('v3'), { specOpts: { url: t.url('v1') } }); } });

S({ name: 's37', timeout: 150000,
  server: { version: (ctx) => 'kc' + (Math.floor(ctx.total / (6 * MiB)) % 40) },
  async run(t) {
    const { P } = await setup(t);
    const a = await P.add({ url: t.url('kc0') });
    await P.start(a.key);
    await t.expectError(P, a.key, ['FILE_CHANGED'], { timeout: 120000 });
  } });

S({ name: 's38', timeout: 150000, server: { throttle: 20 * MiB, version: (ctx) => ctx.state.ver || 'v1' },
  async run(t) {
    const v2 = t.file('v2');
    await pauseResume(t, t.file('v1'), { checkBytes: false, expectFi: v2, beforeResume: async () => { t.sc.state.ver = 'v2'; } });
  } });

S({ name: 's39', timeout: 150000, server: { throttle: 20 * MiB, version: (ctx) => ctx.state.ver || 'v1', lastModified: (ctx, f) => (f.name === 'v1' ? FIXED_LM : LM_ALT) },
  async run(t) {
    const v1 = t.file('v1'); const v2 = t.file('v2');
    const { P } = await setup(t);
    const sp = { url: t.url('v1'), id: 'chg' };
    let a = await P.add(sp);
    await P.start(a.key);
    await P.waitProgress(a.key, v1.size * 0.4);
    await P.reload();
    await t.serverIdle();
    t.sc.state.ver = 'v2';
    t.sc.state.rate = 0;
    await P.mgr();
    a = await P.add(sp);
    await P.start(a.key);
    await t.expectDone(P, a.key, v2);
  } });

S({ name: 's40', timeout: 150000, server: { version: switchAt(0.4, 'v1', 'v2'), etag: 'none', lastModified: false },
  async run(t) {
    const v2 = t.file('v2');
    await simple(t, v2, { specOpts: { url: t.url('v1'), size: true, sha: true, chunks: 8 * MiB } });
  } });

S({ name: 's41', timeout: 150000,
  server: { version: (ctx, req) => { if (req.method === 'OPTIONS') return 'v1'; ctx.state.k = (ctx.state.k || 0) + 1; return ctx.state.k % 2 ? 'v1' : 'v2'; } },
  async run(t) { await simple(t, t.file('v1'), { expect: 'any', versions: [t.file('v1'), t.file('v2')], codes: ['FILE_CHANGED'], timeout: 120000 }); } });

S({ name: 's42', timeout: 150000,
  server: {
    etag: (ctx, f, rec) => (rec.n % 2 ? '"be1-5f3a9c"' : '"be2-77d01e"'),
    lastModified: (ctx, f, rec) => (rec.n % 2 ? FIXED_LM : LM_ALT),
  },
  async run(t) { const fi = t.file('m48'); await simple(t, fi, { expect: 'any', versions: [fi], codes: ['FILE_CHANGED'], timeout: 120000 }); } });

S({ name: 's43', timeout: 150000, server: { etag: 'weak', throttle: 24 * MiB },
  async run(t) { await pauseResume(t, t.file('m48'), { specOpts: { sha: true } }); } });

S({ name: 's44', timeout: 150000,
  server: { cache: 'public, max-age=31536000, immutable', version: switchAt(0.5, 'v1', 'v2') },
  async run(t) { await simple(t, t.file('v1'), { expect: 'any', versions: [t.file('v1'), t.file('v2')], codes: ['FILE_CHANGED'], timeout: 120000 }); } });

// --- corruption -------------------------------------------------------------------
const corruptOnce = (offsets) => (ctx, req, rec, f) => {
  if (req.method !== 'GET') return;
  ctx.state.hit = ctx.state.hit || new Set();
  const sp = reqSpan(req, f);
  const c = offsets.filter((o) => o >= sp.start && o <= sp.end && !ctx.state.hit.has(o));
  c.forEach((o) => ctx.state.hit.add(o));
  if (c.length) return { corrupt: c };
};
S({ name: 's45', timeout: 120000, server: { plan: corruptOnce([5 * MiB + 17, 30 * MiB + 3]) },
  async run(t) {
    const fi = t.file('m48');
    await simple(t, fi, { specOpts: { size: true, sha: true, chunks: 8 * MiB } });
    const got = t.served(fi.name);
    t.check(got <= fi.size + 2 * 8 * MiB + SLACK, `${fmtB(got)} transferred in total for a ${fmtB(fi.size)} file; with spec.chunks, only chunks failing their SHA-256 should be fetched again`);
  } });

S({ name: 's46', timeout: 150000, server: { plan: corruptOnce([17 * MiB + 1]) },
  async run(t) { await simple(t, t.file('alpha'), { specOpts: { sha: true } }); } });

S({ name: 's47', timeout: 150000,
  server: { plan: (ctx, req, rec, f) => { const X = 9 * MiB + 99; const sp = reqSpan(req, f); if (req.method === 'GET' && sp.start <= X && sp.end >= X) return { corrupt: [X] }; } },
  async run(t) { await simple(t, t.file('alpha'), { opts: { maxRetries: 3 }, specOpts: { size: true, sha: true }, expect: 'error', codes: ['INTEGRITY'], timeout: 120000 }); } });

S({ name: 's48', timeout: 90000, server: {},
  async run(t) {
    const fi = t.file('alpha');
    const { P } = await setup(t);
    const a = await P.add({ url: t.url('alpha'), size: fi.size - 1 });
    await P.start(a.key);
    await t.expectError(P, a.key, ['SIZE_MISMATCH'], { timeout: 60000 });
  } });

S({ name: 's49', timeout: 150000, server: {},
  async run(t) {
    const fi = t.file('m48');
    const { P } = await setup(t, { opts: { maxRetries: 3 } });
    const a = await P.add({ url: t.url('m48'), sha256: t.file('v1').sha256 });
    await P.start(a.key);
    await t.expectError(P, a.key, ['INTEGRITY'], { timeout: 120000 });
  } });

S({ name: 's50', timeout: 120000,
  server: { plan: (ctx, req, rec, f) => {
    if (req.method !== 'GET') return;
    const sp = reqSpan(req, f); const len = sp.end - sp.start + 1;
    if (len > 64 * 1024) return { cleanEndAfter: Math.floor(len * 0.7) };
  } },
  async run(t) { await simple(t, t.file('m48'), { specOpts: { size: true } }); } });

// --- redirects, CORS, auth, URLs ------------------------------------------------------
S({ name: 's51', timeout: 150000,
  server: {
    throttle: 15 * MiB,
    cors: { expose: true },
    route: async (req, res, ctx, sub, u, api) => {
      const { serveFile } = require('./server');
      let m = /^r\/([a-z0-9]+)\.bin$/.exec(sub);
      if (m) {
        const loc = `http://127.0.0.1:${api.port}` + api.sign(`/sc/${ctx.name}/cdn/${m[1]}.bin`, 2000);
        res.writeHead(302, { Location: loc, 'Cache-Control': 'no-store' }); res.end(); return;
      }
      m = /^cdn\/([a-z0-9]+)\.bin$/.exec(sub);
      if (m) {
        if (req.method === 'OPTIONS') return serveFile(req, res, ctx, m[1], ctx.cfg);
        const st = api.checkSig(u);
        if (st !== 'ok') {
          if (req.headers.origin) { res.setHeader('Access-Control-Allow-Origin', req.headers.origin); res.setHeader('Vary', 'Origin'); }
          res.writeHead(403, { 'Content-Type': 'application/xml' });
          res.end('<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>'); return;
        }
        return serveFile(req, res, ctx, m[1], ctx.cfg);
      }
      return false;
    } },
  async run(t) {
    const fi = t.file('m48');
    await simple(t, fi, { specOpts: { url: `${t.origin()}/sc/${t.name}/r/m48.bin`, size: true, sha: true } });
  } });

S({ name: 's52', timeout: 120000, server: { cors: { expose: false } },
  async run(t) { await simple(t, t.file('m48'), { fileHost: '127.0.0.1', specOpts: { sha: true } }); } });

S({ name: 's53', timeout: 120000, server: { cors: { expose: true }, auth: 'Bearer tok-77f1' },
  async run(t) { await simple(t, t.file('alpha'), { fileHost: '127.0.0.1', specOpts: { size: true, sha: true, headers: { Authorization: 'Bearer tok-77f1' } } }); } });

S({ name: 's54', timeout: 120000, server: { pagePrefix: 'app/v2/', filePrefix: 'app/v2/assets/' },
  async run(t) {
    const fi = t.file('alpha');
    const { P } = await setup(t, { page: 'app/v2/page.html' });
    const a = await P.add({ url: 'assets/f/alpha.bin' });
    const abs = `${t.origin()}/sc/${t.name}/app/v2/assets/f/alpha.bin`;
    t.check(a.id === abs, `default job.id for a relative URL should be the absolute URL ${abs}; observed ${JSON.stringify(a.id)}`);
    await P.start(a.key);
    await t.expectDone(P, a.key, fi);
  } });

S({ name: 's55', timeout: 120000, server: { csp: "default-src 'self'; script-src 'self'; worker-src 'self'; connect-src 'self'" },
  async run(t) { await simple(t, t.file('alpha'), { opts: { workerUrl: '/lib/worker.js' }, specOpts: { sha: true } }); } });

S({ name: 's56', timeout: 150000,
  server: {
    throttle: 20 * MiB,
    route: async (req, res, ctx, sub, u, api) => {
      const m = /^s\/([a-z0-9]+)\.bin$/.exec(sub);
      if (!m) return false;
      const st = api.checkSig(u);
      if (st !== 'ok' || (ctx.state.revoked && ctx.state.revoked.has(u.searchParams.get('sig')))) {
        res.writeHead(403, { 'Content-Type': 'application/xml' }); res.end('<Error><Code>AccessDenied</Code></Error>'); return;
      }
      return require('./server').serveFile(req, res, ctx, m[1], ctx.cfg);
    } },
  async run(t) {
    const fi = t.file('m48');
    const A = t.origin() + t.srv.sign(`/sc/${t.name}/s/m48.bin`, 600000, 'a');
    const Bu = t.origin() + t.srv.sign(`/sc/${t.name}/s/m48.bin`, 600000, 'b');
    const { P } = await setup(t);
    const a = await P.add({ url: A, id: 'signed', sha256: fi.sha256 });
    await P.start(a.key);
    await P.waitProgress(a.key, fi.size * 0.4);
    await P.pause(a.key);
    const B0 = (await P.state(a.key)).bytesDone;
    t.sc.state.revoked = new Set([new URL(A).searchParams.get('sig')]);
    await t.serverIdle();
    const S1 = t.served();
    const a2 = await P.add({ url: Bu, id: 'signed', sha256: fi.sha256 });
    t.check(a2.sameObject, 'dm.add() with an existing id and a new URL did not return the existing job');
    const st = await P.state(a.key);
    t.check(st.url === Bu, `after dm.add() with a new URL, state.url is not the new URL`);
    await P.start(a.key, 'resume');
    t.sc.state.rate = 0;
    await t.expectDone(P, a.key, fi);
    t.expectResumeBytes(t.served() - S1, fi.size - B0, 'after switching to a refreshed URL');
  } });

S({ name: 's57', timeout: 120000, server: { maxConcurrent: 2 },
  async run(t) { await simple(t, t.file('m64'), { opts: { connections: 4 }, specOpts: { size: true, sha: true } }); } });

S({ name: 's58', timeout: 120000, server: { throttle: 40 * MiB },
  async run(t) {
    const files = ['q1', 'q2', 'q3'].map((n) => t.file(n));
    const { P } = await setup(t, { opts: { connections: 2, chunkSize: MiB } });
    let maxActive = 0;
    const iv = setInterval(() => { const n = [...t.sc.active].filter((r) => r.method === 'GET').length; if (n > maxActive) maxActive = n; }, 5);
    try {
      const keys = [];
      for (const fi of files) { const a = await P.add({ url: t.url(fi.name), sha256: fi.sha256 }); keys.push(a.key); }
      for (const k of keys) await P.start(k);
      for (let i = 0; i < files.length; i++) await t.expectDone(P, keys[i], files[i]);
    } finally { clearInterval(iv); }
    t.check(maxActive <= 2, `with connections: 2, ${maxActive} requests were in flight at the same time`);
    const big = t.reqs.filter((r) => r.method === 'GET' && r.range && r.sent > MiB + 64 * 1024);
    t.check(big.length === 0, `with chunkSize: 1 MiB, a single range request transferred ${fmtB(big[0] && big[0].sent)}`);
  } });

// --- multiple tabs -------------------------------------------------------------------------
S({ name: 's59', timeout: 150000, server: { throttle: 30 * MiB },
  async run(t) {
    const fi = t.file('m64');
    const B = await t.browser();
    const P1 = await B.open(); const P2 = await B.open();
    await P1.mgr(); await P2.mgr();
    const sp = { url: t.url('m64'), id: 'shared', sha256: fi.sha256 };
    await P1.add(sp); await P2.add(sp);
    await Promise.all([P1.start('shared'), P2.start('shared')]);
    await t.expectDone(P1, 'shared', fi, { timeout: 90000 });
    await t.expectDone(P2, 'shared', fi, { timeout: 30000 });
    const l1 = await P1.log('shared'); const l2 = await P2.log('shared');
    t.check(l1.some((x) => x.status === 'queued') || l2.some((x) => x.status === 'queued'), "with two tabs downloading the same id, neither tab reported status 'queued'");
    const got = t.served(fi.name);
    t.check(got <= fi.size + SLACK, `two tabs downloading the same id transferred ${fmtB(got)} for a ${fmtB(fi.size)} file (only one should download)`);
  } });

S({ name: 's60', timeout: 150000, server: { throttle: 20 * MiB },
  async run(t) {
    const fi = t.file('m64');
    const B = await t.browser();
    const P1 = await B.open(); const P2 = await B.open();
    await P1.mgr(); await P2.mgr();
    const sp = { url: t.url('m64'), id: 'handover', sha256: fi.sha256 };
    await P1.add(sp);
    await P1.start('handover');
    await P1.waitProgress('handover', fi.size * 0.15);
    await P2.add(sp);
    await P2.start('handover');
    await P2.waitState('handover', (s) => s.status === 'queued' || ['done', 'error'].includes(s.status), 10000, "second tab to report 'queued'");
    const s2 = await P2.state('handover');
    t.check(s2.status === 'queued', `second tab for the same id has status '${s2.status}' while the first tab downloads (expected 'queued')`);
    const s = await P1.waitProgress('handover', fi.size * 0.4);
    await P1.close();
    await t.serverIdle();
    const S1 = t.served();
    t.sc.state.rate = 0;
    await t.expectDone(P2, 'handover', fi, { timeout: 60000 });
    t.expectResumeBytes(t.served() - S1, fi.size - s.bytesDone, 'after the downloading tab was closed and the waiting tab continued');
  } });

// --- storage -----------------------------------------------------------------------------------
S({ name: 's61', timeout: 120000, server: {},
  async run(t) {
    const fi = t.file('m64');
    const B = await t.browser();
    const P = await B.open('page.html', { quota: 40 * MiB });
    await P.mgr();
    const a = await P.add(spec(t, fi, { size: true }));
    await P.start(a.key);
    await t.expectError(P, a.key, ['QUOTA'], { timeout: 90000 });
  } });

S({ name: 's62', timeout: 480000, huge: true, server: {},
  async run(t) {
    const fi = t.file('huge');
    await simple(t, fi, { specOpts: { size: true }, timeout: 400000 });
  } });

// --- more interruptions -------------------------------------------------------------------------
S({ name: 's63', timeout: 150000, server: { ranges: 'ignore', throttle: 24 * MiB },
  async run(t) { await pauseResume(t, t.file('m48'), { checkBytes: false, specOpts: {} }); } });

S({ name: 's64', timeout: 120000,
  server: { route: async (req, res, ctx, sub) => {
    const m = /^(r1|r2|r3)\/([a-z0-9]+)\.bin$/.exec(sub);
    if (!m) return false;
    const next = { r1: [301, 'r2'], r2: [307, 'r3'], r3: [302, 'f'] }[m[1]];
    res.writeHead(next[0], { Location: `/sc/${ctx.name}/${next[1]}/${m[2]}.bin`, 'Cache-Control': 'no-store' }); res.end();
  } },
  async run(t) { await simple(t, t.file('alpha'), { specOpts: { url: `${t.origin()}/sc/${t.name}/r1/alpha.bin`, sha: true } }); } });

S({ name: 's65', timeout: 120000,
  server: { plan: (ctx, req) => {
    if (req.method !== 'GET' || !req.headers.range || /^bytes=0-/.test(req.headers.range)) return;
    ctx.state.g = (ctx.state.g || 0) + 1;
    if (ctx.state.g % 3 === 0) return { ignoreRange: true };
  } },
  async run(t) { await simple(t, t.file('m48'), {}); } });

S({ name: 's66', timeout: 150000,
  server: { plan: (ctx) => { if (ctx.state.outage !== undefined && Date.now() - ctx.state.outage < 2500) return { reset: true }; } },
  async run(t) {
    const fi = t.file('m64');
    t.sc.listeners.push((ctx) => {
      if (ctx.state.outage === undefined && ctx.total >= 0.4 * fi.size) {
        ctx.state.outage = Date.now();
        for (const r of ctx.active) if (r.res && r.res.socket) r.res.socket.destroy();
      }
    });
    await simple(t, fi, { specOpts: { size: true, sha: true } });
  } });

S({ name: 's67', timeout: 150000, server: { throttle: 20 * MiB },
  async run(t) {
    const v1 = t.file('v1'); const v2 = t.file('v2');
    const { P } = await setup(t);
    const a = await P.add({ url: t.url('v1'), id: 'swap' });
    await P.start(a.key);
    await P.waitProgress(a.key, v1.size * 0.4);
    await P.pause(a.key);
    const a2 = await P.add({ url: t.url('v2'), id: 'swap' });
    t.check(a2.sameObject, 'dm.add() with an existing id and a new URL did not return the existing job');
    await P.start(a.key, 'resume');
    t.sc.state.rate = 0;
    await t.expectDoneAnyOrError(P, a.key, [v2], ['FILE_CHANGED']);
  } });

S({ name: 's68', timeout: 120000, server: { version: switchAt(0.4, 'v3', 'v1'), etag: 'none', lastModified: false },
  async run(t) { await simple(t, t.file('v1'), { specOpts: { url: t.url('v3') } }); } });

S({ name: 's69', timeout: 120000, server: { gzip: true },
  async run(t) { await simple(t, t.file('text'), { specOpts: { size: true, sha: true } }); } });

module.exports = { scenarios };
