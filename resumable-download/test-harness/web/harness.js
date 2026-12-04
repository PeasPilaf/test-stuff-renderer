// In-page helper driven by the Playwright runner. Uses only the documented public API.
(function () {
  'use strict';
  const kind = (document.currentScript && document.currentScript.dataset.kind) || 'esm';
  const STATUSES = ['idle', 'queued', 'downloading', 'paused', 'verifying', 'done', 'error', 'canceled'];
  const T = (window.T = {
    kind,
    lib: null,
    loadError: null,
    managers: {},
    jobs: {},          // key -> entry
    violations: [],
    errors: [],
  });
  window.addEventListener('error', (e) => T.errors.push(String(e.message || e)));
  window.addEventListener('unhandledrejection', (e) => {
    // start() rejections are handled by us; anything else is recorded (not fatal)
    T.errors.push('unhandledrejection: ' + String(e.reason && (e.reason.stack || e.reason.message) || e.reason));
  });

  T.ready = (async () => {
    try {
      if (kind === 'global') {
        if (!window.ResumableDownload || typeof window.ResumableDownload.createDownloadManager !== 'function') {
          throw new Error('window.ResumableDownload.createDownloadManager is not a function after loading index.global.js');
        }
        T.lib = window.ResumableDownload;
      } else {
        const m = await import('/lib/index.js');
        if (typeof m.createDownloadManager !== 'function') throw new Error('index.js does not export createDownloadManager');
        T.lib = m;
      }
      return true;
    } catch (e) {
      T.loadError = String(e && (e.stack || e.message) || e);
      return false;
    }
  })();

  function snap(s) {
    if (!s || typeof s !== 'object') return s;
    let err = null;
    if (s.error) err = { code: s.error.code, message: String(s.error.message) };
    return {
      id: s.id, url: s.url, status: s.status, bytesDone: s.bytesDone, total: s.total, speed: s.speed,
      resumable: s.resumable, fileName: s.fileName, error: err,
    };
  }

  function checkState(where, s, entry) {
    const v = (msg) => { if (T.violations.length < 50) T.violations.push(`${where}: ${msg}`); };
    if (!s || typeof s !== 'object') { v('state is not an object'); return; }
    if (!STATUSES.includes(s.status)) v(`status '${s.status}' is not a documented status`);
    if (typeof s.bytesDone !== 'number' || !(s.bytesDone >= 0)) v(`bytesDone is ${s.bytesDone}`);
    if (!(s.total === null || (typeof s.total === 'number' && s.total >= 0))) v(`total is ${s.total}`);
    if (typeof s.speed !== 'number' || !(s.speed >= 0)) v(`speed is ${s.speed}`);
    if (!(s.resumable === null || typeof s.resumable === 'boolean')) v(`resumable is ${s.resumable}`);
    if (!(s.fileName === null || typeof s.fileName === 'string')) v(`fileName is ${s.fileName}`);
    if (typeof s.total === 'number' && s.bytesDone > s.total) v(`bytesDone (${s.bytesDone}) > total (${s.total})`);
    if (s.status === 'done' && s.bytesDone !== s.total) v(`status 'done' but bytesDone (${s.bytesDone}) !== total (${s.total})`);
    if (s.status === 'error' && !(s.error && typeof s.error.code === 'string')) v(`status 'error' without error.code`);
    if (s.status !== 'error' && s.error && !(s.status === 'canceled' && s.error.code === 'CANCELED')) v(`error is set while status is '${s.status}'`);
    if (s.status !== 'downloading' && s.speed !== 0) v(`speed is ${s.speed} while status is '${s.status}' (should be 0 when not downloading)`);
    if (entry && s.id !== entry.id) v(`state.id '${s.id}' differs from job.id '${entry.id}'`);
  }

  function entryOf(key) {
    const e = T.jobs[key];
    if (!e) throw new Error('harness: unknown job key ' + key);
    return e;
  }

  T.mgr = (mkey, opts) => {
    T.managers[mkey] = opts === undefined ? T.lib.createDownloadManager() : T.lib.createDownloadManager(opts);
    return true;
  };

  T.add = (mkey, spec, key) => {
    const dm = T.managers[mkey];
    const job = dm.add(spec);
    if (!job || typeof job !== 'object') throw new Error('dm.add() did not return a job object');
    key = key || job.id;
    let e = T.jobs[key];
    const same = !!(e && e.job === job);
    if (!e || e.job !== job) {
      e = T.jobs[key] = { key, job, mkey, id: job.id, log: [], outcome: null, startP: null, sameStart: [], subCalls: 0, unsub: null };
      let inSubscribe = true;
      const unsub = job.subscribe((s) => {
        e.subCalls++;
        if (inSubscribe) T.violations.push(`subscribe() called the listener synchronously during subscribe()`);
        const ss = snap(s);
        ss.t = performance.now();
        ss.live = 'sub';
        e.log.push(ss);
        if (e.log.length > 20000) e.log.splice(0, 5000);
        checkState('subscribe', s, e);
      });
      inSubscribe = false;
      e.unsub = unsub;
      e.addedAt = performance.now();
      e.initialState = snap(job.getState());
    }
    return { key, id: job.id, sameObject: same, state: snap(job.getState()) };
  };

  T.state = (key) => {
    const e = entryOf(key);
    const s = e.job.getState();
    checkState('getState', s, e);
    return snap(s);
  };

  T.start = (key, method = 'start') => {
    const e = entryOf(key);
    let p;
    try { p = e.job[method](); } catch (err) {
      e.outcome = { ok: false, sync: true, name: err && err.name, code: err && err.code, message: String(err && err.message), isError: err instanceof Error };
      return { same: false, threw: true };
    }
    const same = e.startP !== null && p === e.startP;
    if (!e.startP || !same) {
      const isFirst = !e.startP;
      e.startP = p;
      if (!p || typeof p.then !== 'function') {
        e.outcome = { ok: false, name: 'harness', message: `${method}() did not return a promise` };
        return { same: false, notPromise: true };
      }
      if (isFirst || e.outcome) e.outcome = null;
      p.then(() => { if (e.startP === p) e.outcome = { ok: true, t: performance.now() }; },
        (err) => { if (e.startP === p) e.outcome = { ok: false, t: performance.now(), name: err && err.name, code: err && err.code, message: String(err && err.message), isError: err instanceof Error }; });
    }
    return { same };
  };

  T.outcome = (key) => entryOf(key).outcome;

  T.call = async (key, method, timeoutMs = 30000) => {
    const e = entryOf(key);
    const t0 = performance.now();
    let timer;
    try {
      const r = await Promise.race([
        Promise.resolve().then(() => e.job[method]()),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`__timeout__`)), timeoutMs); }),
      ]);
      return { ok: true, ms: performance.now() - t0, value: r === undefined ? undefined : String(r) };
    } catch (err) {
      return { ok: false, ms: performance.now() - t0, timeout: err && err.message === '__timeout__', name: err && err.name, code: err && err.code, message: String(err && err.message) };
    } finally { clearTimeout(timer); }
  };

  T.dmCall = async (mkey, method, arg, timeoutMs = 30000) => {
    const dm = T.managers[mkey];
    let timer;
    try {
      const r = await Promise.race([
        Promise.resolve().then(() => dm[method](arg)),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('__timeout__')), timeoutMs); }),
      ]);
      if (method === 'list') return { ok: true, value: Array.isArray(r) ? r.map(snap) : r };
      if (method === 'get') return { ok: true, value: r === undefined ? undefined : { id: r.id, isKnown: Object.values(T.jobs).some((e) => e.job === r) } };
      return { ok: true };
    } catch (err) {
      return { ok: false, timeout: err && err.message === '__timeout__', code: err && err.code, message: String(err && err.message) };
    } finally { clearTimeout(timer); }
  };

  T.getFileProbe = async (key, timeoutMs = 10000) => {
    const e = entryOf(key);
    let timer;
    try {
      const f = await Promise.race([e.job.getFile(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('__timeout__')), timeoutMs); })]);
      return { resolved: true, size: f && f.size };
    } catch (err) { return { resolved: false, message: String(err && err.message), timeout: err && err.message === '__timeout__' }; } finally { clearTimeout(timer); }
  };

  // Fetch the file from the library and stream it to the server for hashing.
  T.verify = async (key, timeoutMs = 120000) => {
    const e = entryOf(key);
    let timer;
    const to = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('__timeout__')), timeoutMs); });
    try {
      const f = await Promise.race([e.job.getFile(), to]);
      if (!(f instanceof Blob)) return { ok: false, message: 'getFile() did not resolve to a File/Blob' };
      const isFile = f instanceof File;
      const r = await Promise.race([fetch('/__verify', { method: 'POST', body: f }), to]);
      const j = await r.json();
      return { ok: true, isFile, name: isFile ? f.name : null, blobSize: f.size, size: j.size, sha256: j.sha256 };
    } catch (err) {
      return { ok: false, timeout: err && err.message === '__timeout__', message: String(err && (err.message || err)) };
    } finally { clearTimeout(timer); }
  };

  T.log = (key, from = 0) => entryOf(key).log.slice(from);
  T.logLen = (key) => entryOf(key).log.length;
  T.subCalls = (key) => entryOf(key).subCalls;
  T.unsubscribe = (key) => { const e = entryOf(key); e.unsub && e.unsub(); return true; };
  T.destroy = (mkey) => { T.managers[mkey].destroy(); return true; };
  T.info = () => ({ violations: T.violations.slice(), errors: T.errors.slice(), loadError: T.loadError });
})();
