'use strict';
// Runner-side helpers: browser profiles, page wrapper, assertions.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const playwright = require('playwright');
// HARNESS_BROWSER (or run.js --browser): chromium (default), firefox or webkit.
const BROWSER = process.env.HARNESS_BROWSER || 'chromium';
const { fileInfo, MiB, sleep } = require('./server');

class Fail extends Error {}
class Skip extends Error {}

const fmtB = (n) => (n === null || n === undefined) ? String(n)
  : Math.abs(n) >= MiB ? (n / MiB).toFixed(2) + ' MiB' : n + ' B';
const descState = (s) => s ? `status=${s.status}, bytesDone=${s.bytesDone}, total=${s.total}${s.error ? `, error=${s.error.code}` : ''}` : 'no state';
const TERMINAL = ['done', 'error', 'canceled'];

class PageH {
  constructor(t, page, label) { this.t = t; this.page = page; this.label = label; this.closed = false; this.consoleLines = []; }

  async ev(fn, arg, timeoutMs = 30000) {
    let timer;
    try {
      return await Promise.race([
        this.page.evaluate(fn, arg),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Fail(`page did not respond within ${timeoutMs / 1000}s (${this.t.phase})`)), timeoutMs); }),
      ]);
    } catch (e) {
      if (e instanceof Fail) throw e;
      throw new Fail(`page evaluation failed during ${this.t.phase}: ${String(e.message || e).split('\n')[0]}`);
    } finally { clearTimeout(timer); }
  }

  async mgr(opts, mkey = 'm') {
    const r = await this.ev(async ({ opts, mkey }) => {
      try { T.mgr(mkey, opts); return { ok: true }; } catch (e) { return { ok: false, message: String(e && e.message) }; }
    }, { opts, mkey });
    if (!r.ok) throw new Fail(`createDownloadManager() threw: ${r.message}`);
  }

  async add(spec, mkey = 'm', key) {
    const r = await this.ev(async ({ spec, mkey, key }) => {
      try { return { ok: true, ...T.add(mkey, spec, key) }; } catch (e) { return { ok: false, message: String(e && e.message) }; }
    }, { spec, mkey, key });
    if (!r.ok) throw new Fail(`dm.add() threw: ${r.message}`);
    return r;
  }

  async start(key, method = 'start') {
    const r = await this.ev(({ key, method }) => T.start(key, method), { key, method });
    if (r.threw) {
      const o = await this.outcome(key);
      throw new Fail(`job.${method}() threw synchronously: ${o && o.message}`);
    }
    if (r.notPromise) throw new Fail(`job.${method}() did not return a promise`);
    return r;
  }

  state(key) { return this.ev((k) => T.state(k), key); }
  outcome(key) { return this.ev((k) => T.outcome(k), key); }
  log(key, from = 0) { return this.ev(({ k, from }) => T.log(k, from), { k: key, from }); }
  call(key, method, timeoutMs = 30000) { return this.ev(({ key, method, timeoutMs }) => T.call(key, method, timeoutMs), { key, method, timeoutMs }, timeoutMs + 5000); }
  dm(method, arg, mkey = 'm', timeoutMs = 30000) { return this.ev(({ mkey, method, arg, timeoutMs }) => T.dmCall(mkey, method, arg, timeoutMs), { mkey, method, arg, timeoutMs }, timeoutMs + 5000); }

  async pause(key, timeoutMs = 30000) {
    this.t.phase = 'pause()';
    const r = await this.call(key, 'pause', timeoutMs);
    if (!r.ok) throw new Fail(r.timeout ? `pause() did not resolve within ${timeoutMs / 1000}s` : `pause() rejected: ${r.message}`);
    return r;
  }

  async waitState(key, pred, timeoutMs, what) {
    const t0 = Date.now();
    let s;
    for (;;) {
      s = await this.state(key);
      if (pred(s)) return s;
      if (Date.now() - t0 > timeoutMs) throw new Fail(`timed out after ${timeoutMs / 1000}s waiting for ${what}; last state: ${descState(s)}`);
      await sleep(40);
    }
  }

  // Wait until bytesDone >= minBytes while still downloading.
  async waitProgress(key, minBytes, timeoutMs = 60000) {
    this.t.phase = `waiting for progress ≥ ${fmtB(minBytes)}`;
    const s = await this.waitState(key, (s) => s.bytesDone >= minBytes || TERMINAL.includes(s.status), timeoutMs, `bytesDone ≥ ${fmtB(minBytes)}`);
    if (TERMINAL.includes(s.status)) {
      const o = await this.outcome(key);
      if (s.status === 'done') throw new Fail(`harness timing: job finished before it could be interrupted (${descState(s)})`);
      throw new Fail(`expected the download to be progressing; it ended early: ${descState(s)}${o && o.message ? ' — ' + o.message : ''}`);
    }
    return s;
  }

  async waitOutcome(key, timeoutMs) {
    this.t.phase = 'waiting for start() to settle';
    const t0 = Date.now();
    for (;;) {
      const o = await this.outcome(key);
      if (o) return o;
      if (Date.now() - t0 > timeoutMs) {
        const s = await this.state(key).catch(() => null);
        throw new Fail(`start() did not settle within ${Math.round(timeoutMs / 1000)}s; last state: ${descState(s)}`);
      }
      await sleep(60);
    }
  }

  async verify(key, timeoutMs = 120000) {
    this.t.phase = 'getFile()';
    return this.ev(({ key, timeoutMs }) => T.verify(key, timeoutMs), { key, timeoutMs }, timeoutMs + 10000);
  }

  async info() { return this.ev(() => T.info(), undefined, 10000); }

  async collect() {
    if (this.closed) return;
    try {
      const i = await this.info();
      for (const v of i.violations) this.t.violations.add(`state invariant: ${v}`);
    } catch { /* page gone */ }
  }

  async reload() {
    await this.collect();
    this.t.phase = 'reload';
    await this.page.reload({ waitUntil: 'load' });
    await this.ready();
  }

  async close() {
    await this.collect();
    this.closed = true;
    await this.page.close().catch(() => {});
  }

  async ready() {
    this.t.phase = 'loading library';
    const ok = await this.ev(() => T.ready, undefined, 30000);
    if (!ok) {
      const i = await this.info();
      throw new Fail(`library failed to load (${this.page.url().includes('global') ? 'index.global.js' : 'index.js'}): ${String(i.loadError).split('\n')[0]}`);
    }
  }
}

class BrowserH {
  constructor(t, dir) { this.t = t; this.dir = dir; this.ctx = null; this.pages = []; }
  async launch() {
    this.t.phase = 'launching browser';
    this.ctx = await playwright[BROWSER].launchPersistentContext(this.dir, {});
    this.ctx.on('close', () => { this.closed = true; });
    this.closed = false;
    this.t.contexts.add(this);
    return this;
  }
  async open(pagePath = 'page.html', { host = 'localhost', quota } = {}) {
    const page = this.ctx.pages().find((p) => p.url() === 'about:blank' && !this.pages.some((h) => h.page === p)) || await this.ctx.newPage();
    const h = new PageH(this.t, page, pagePath);
    page.on('console', (m) => { if (h.consoleLines.length < 200) h.consoleLines.push(`[${m.type()}] ${m.text()}`); });
    page.on('pageerror', (e) => { if (h.consoleLines.length < 200) h.consoleLines.push(`[pageerror] ${e.message}`); });
    this.pages.push(h);
    const url = `http://${host}:${this.t.port}/sc/${this.t.name}/${pagePath}`;
    if (quota) {
      if (BROWSER !== 'chromium') throw new Skip(`needs a quota override, which only Chromium offers (CDP)`);
      await page.goto(`http://${host}:${this.t.port}/favicon.ico`).catch(() => {});
      const cdp = await this.ctx.newCDPSession(page);
      await cdp.send('Storage.overrideQuotaForOrigin', { origin: `http://${host}:${this.t.port}`, quotaSize: quota });
    }
    this.t.phase = 'opening page';
    await page.goto(url, { waitUntil: 'load' });
    await h.ready();
    return h;
  }
  async close() {
    for (const p of this.pages) if (!p.closed) await p.collect();
    this.t.phase = 'closing browser';
    await Promise.race([this.ctx.close().catch(() => {}), sleep(15000)]);
    try { execSync(`pkill -9 -f -- "${this.dir}"`); } catch { /* none left */ }
    this.t.contexts.delete(this);
  }
  // Simulate a browser crash: SIGKILL every process using this profile.
  async kill() {
    for (const p of this.pages) if (!p.closed) await p.collect();
    try { execSync(`pkill -9 -f -- "${this.dir}"`); } catch { /* none */ }
    const t0 = Date.now();
    while (!this.closed && Date.now() - t0 < 10000) await sleep(50);
    await this.ctx.close().catch(() => {});
    this.t.contexts.delete(this);
  }
}

class TestCtx {
  constructor({ name, srv, def, verbose, tmpRoot }) {
    this.name = name; this.srv = srv; this.def = def; this.port = srv.port; this.verbose = verbose;
    this.sc = srv.resetCtx(name);
    this.phase = 'setup';
    this.contexts = new Set();
    this.violations = new Set();
    this.tmpRoot = tmpRoot;
    this.notes = [];
    this.dirs = new Set();
  }
  file(name) { return fileInfo(name); }
  url(file, { host = 'localhost', prefix = 'f/', abs = true } = {}) {
    const p = `/sc/${this.name}/${prefix}${file}.bin`;
    return abs ? `http://${host}:${this.port}${p}` : p;
  }
  origin(host = 'localhost') { return `http://${host}:${this.port}`; }
  fail(msg) { throw new Fail(msg); }
  check(cond, msg) { if (!cond) throw new Fail(typeof msg === 'function' ? msg() : msg); }
  served(file) { return file ? (this.sc.bytes[file] || 0) : this.sc.total; }
  get reqs() { return this.sc.reqs; }
  async browser(dir) {
    dir = dir || fs.mkdtempSync(path.join(this.tmpRoot, `${this.name}-`));
    this.dirs.add(dir);
    const b = new BrowserH(this, dir);
    return b.launch();
  }
  // Wait until the server has no in-flight responses for this scenario.
  async serverIdle(timeoutMs = 10000) {
    const t0 = Date.now();
    while (this.sc.active.size > 0 && Date.now() - t0 < timeoutMs) await sleep(25);
    await sleep(100);
  }
  // Watch the server for traffic during `ms`; returns bytes transferred.
  async quietFor(ms) {
    const b0 = this.sc.total;
    await sleep(ms);
    return this.sc.total - b0;
  }

  // ---- expectations ----
  async expectDone(P, key, fi, { timeout = 60000, checkTotal = true, verify = true } = {}) {
    const o = await P.waitOutcome(key, timeout);
    const s = await P.state(key);
    if (!o.ok) this.fail(`expected start() to resolve (done); it rejected with code ${o.code === undefined ? '(none)' : o.code}: ${o.message}`);
    this.check(s.status === 'done', `start() resolved but getState().status is '${s.status}' (expected 'done')`);
    if (checkTotal) {
      this.check(s.total === fi.size, `expected total ${fi.size} at done; observed ${s.total}`);
      this.check(s.bytesDone === fi.size, `expected bytesDone ${fi.size} at done; observed ${s.bytesDone}`);
    }
    if (verify) await this.expectFile(P, key, fi);
    return s;
  }

  async expectFile(P, key, fi) {
    const r = await P.verify(key);
    if (!r.ok) this.fail(`getFile() after done failed: ${r.timeout ? 'did not resolve / could not be read in time' : r.message}`);
    if (r.size !== fi.size || r.sha256 !== fi.sha256) {
      this.fail(`file from getFile() is wrong: expected ${fi.size} bytes with the expected SHA-256; got ${r.size} bytes${r.size === fi.size ? ' with a different SHA-256' : ''}`);
    }
    return r;
  }

  // Done with one of several acceptable whole versions, or an error with one of the codes.
  async expectDoneAnyOrError(P, key, versions, codes, { timeout = 60000 } = {}) {
    const o = await P.waitOutcome(key, timeout);
    const s = await P.state(key);
    if (!o.ok) {
      this.check(codes.includes(o.code), `start() rejected with code ${o.code}; expected done or one of ${codes.join('/')} (${o.message})`);
      this.check(s.status === 'error', `start() rejected but status is '${s.status}' (expected 'error')`);
      this.check(s.error && s.error.code === o.code, `state.error.code (${s.error && s.error.code}) differs from the rejection code (${o.code})`);
      return { error: o.code };
    }
    this.check(s.status === 'done', `start() resolved but status is '${s.status}'`);
    const r = await P.verify(key);
    if (!r.ok) this.fail(`getFile() after done failed: ${r.message}`);
    const match = versions.find((v) => v.size === r.size && v.sha256 === r.sha256);
    if (!match) this.fail(`done, but the file is not any complete version of the file (${r.size} bytes; mixed or corrupted content)`);
    this.check(s.total === match.size && s.bytesDone === match.size, `done file is ${match.size} bytes but state shows total=${s.total}, bytesDone=${s.bytesDone}`);
    return { done: match };
  }

  async expectError(P, key, codes, { timeout = 60000, status = 'error' } = {}) {
    const o = await P.waitOutcome(key, timeout);
    const s = await P.state(key);
    if (o.ok) {
      let extra = '';
      if (s.status === 'done') {
        const r = await P.verify(key).catch(() => null);
        if (r && r.ok) extra = ` (getFile() returned ${r.size} bytes)`;
      }
      this.fail(`expected an error with code ${codes.join(' or ')}; start() resolved with status '${s.status}'${extra}`);
    }
    this.check(o.isError, `start() rejected with a non-Error value`);
    this.check(codes.includes(o.code), `expected error code ${codes.join(' or ')}; got ${o.code === undefined ? '(no code)' : o.code} (${o.message})`);
    this.check(s.status === status, `expected status '${status}' after rejection; observed '${s.status}'`);
    if (status === 'error') this.check(s.error && s.error.code === o.code, `state.error.code (${s.error && s.error.code}) does not match the rejection code (${o.code})`);
    const log = await P.log(key);
    this.check(!log.some((x) => x.status === 'done'), `job reported status 'done' before ending in '${status}'`);
    return { code: o.code, state: s };
  }

  expectResumeBytes(after, remaining, label = 'after resuming', slack = 3 * MiB) {
    this.check(after <= remaining + slack,
      `${label}, ${fmtB(after)} were downloaded but only ${fmtB(remaining)} were still missing (stored bytes were downloaded again)`);
  }

  async cleanup() {
    for (const b of [...this.contexts]) {
      try { await b.close(); } catch {}
    }
    for (const b of [...this.contexts]) { try { await b.kill(); } catch {} }
    for (const d of this.dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  }
}

module.exports = { Fail, Skip, BROWSER, TestCtx, PageH, BrowserH, fmtB, descState, TERMINAL, MiB, sleep };
