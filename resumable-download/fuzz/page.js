// In-page helper for the fuzzer. Uses only the documented public API of the library.
(function () {
  'use strict';
  const kind = (document.currentScript && document.currentScript.dataset.kind) || 'esm';
  const STATUSES = ['idle', 'queued', 'downloading', 'paused', 'verifying', 'done', 'error', 'canceled'];
  const F = (window.F = { kind, lib: null, loadError: null, dm: null, dms: [], jobs: {}, errors: [], violations: [] });
  const viol = (m) => { if (F.violations.length < 100 && !F.violations.includes(m)) F.violations.push(m); };
  window.addEventListener('error', (e) => F.errors.push('uncaught error: ' + String(e.message || e)));
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    F.errors.push('unhandled rejection: ' + String(r && (r.code ? r.code + ': ' : '') + (r && r.message || r)));
  });

  F.ready = (async () => {
    try {
      if (kind === 'global') {
        if (!window.ResumableDownload || typeof window.ResumableDownload.createDownloadManager !== 'function') throw new Error('window.ResumableDownload.createDownloadManager missing');
        F.lib = window.ResumableDownload;
      } else {
        const m = await import('/lib/index.js');
        if (typeof m.createDownloadManager !== 'function') throw new Error('index.js does not export createDownloadManager');
        F.lib = m;
      }
      return true;
    } catch (e) { F.loadError = String(e && (e.stack || e.message) || e); return false; }
  })();

  function snap(s) {
    if (!s || typeof s !== 'object') return s;
    return {
      id: s.id, url: s.url, status: s.status, bytesDone: s.bytesDone, total: s.total, speed: s.speed,
      resumable: s.resumable, fileName: s.fileName, error: s.error ? { code: s.error.code, message: String(s.error.message) } : null,
    };
  }

  function check(where, s, e) {
    if (!s || typeof s !== 'object') { viol(`${where}: state is not an object`); return; }
    if (!STATUSES.includes(s.status)) viol(`${where}: undocumented status '${s.status}'`);
    if (typeof s.bytesDone !== 'number' || !(s.bytesDone >= 0) || !Number.isFinite(s.bytesDone)) viol(`${where}: bytesDone is ${s.bytesDone}`);
    if (!(s.total === null || (typeof s.total === 'number' && s.total >= 0 && Number.isFinite(s.total)))) viol(`${where}: total is ${s.total}`);
    if (typeof s.speed !== 'number' || !(s.speed >= 0)) viol(`${where}: speed is ${s.speed}`);
    if (!(s.resumable === null || typeof s.resumable === 'boolean')) viol(`${where}: resumable is ${s.resumable}`);
    if (!(s.fileName === null || typeof s.fileName === 'string')) viol(`${where}: fileName is ${s.fileName}`);
    if (typeof s.total === 'number' && s.bytesDone > s.total) viol(`${where}: bytesDone ${s.bytesDone} > total ${s.total} (status ${s.status})`);
    if (s.status === 'done' && (typeof s.total !== 'number' || s.bytesDone !== s.total)) viol(`${where}: status done but bytesDone=${s.bytesDone}, total=${s.total}`);
    if (s.status === 'error' && !(s.error && typeof s.error.code === 'string')) viol(`${where}: status error without error.code`);
    if (s.status !== 'downloading' && s.speed !== 0) viol(`${where}: speed ${s.speed} while status is '${s.status}'`);
    if (e && s.id !== e.id) viol(`${where}: state.id '${s.id}' != job.id '${e.id}'`);
    if (e) {
      if (e.lastStatus === 'done' && s.status !== 'done' && !e.cancelCalled) viol(`${where}: status went from 'done' to '${s.status}'`);
      e.lastStatus = s.status;
      if (s.status === 'done') e.sawDone = true;
    }
  }

  F.mgr = (opts) => {
    try { F.dm = F.lib.createDownloadManager(opts); F.dms.push(F.dm); return { ok: true }; } catch (e) {
      return { ok: false, isTypeError: e instanceof TypeError, name: e && e.name, message: String(e && e.message) };
    }
  };
  // Probe: must throw TypeError synchronously. Destroys any manager it manages to create.
  F.probeMgr = (opts) => {
    try { const d = F.lib.createDownloadManager(opts); try { d.destroy(); } catch {} return { threw: false }; } catch (e) {
      return { threw: true, isTypeError: e instanceof TypeError, name: e && e.name, message: String(e && e.message) };
    }
  };
  F.probeAdd = (spec) => {
    try { const j = F.dm.add(spec); return { threw: false, id: j && j.id }; } catch (e) {
      return { threw: true, isTypeError: e instanceof TypeError, name: e && e.name, message: String(e && e.message) };
    }
  };

  F.add = (spec, label) => {
    let job;
    try { job = F.dm.add(spec); } catch (e) { return { threw: true, isTypeError: e instanceof TypeError, message: String(e && e.message) }; }
    if (!job || typeof job !== 'object') return { threw: true, message: 'dm.add() did not return a job' };
    const prev = F.jobs[label];
    const same = !!(prev && prev.job === job);
    if (!same) {
      const e = F.jobs[label] = { label, job, id: job.id, log: [], outcome: null, startP: null, startCalls: 0, lastStatus: null, cancelCalled: false, sawDone: false, subCalls: 0 };
      let inSub = true;
      try {
        e.unsub = job.subscribe((s) => {
          if (inSub) viol('subscribe() called the listener synchronously');
          e.subCalls++;
          const ss = snap(s); ss.t = Math.round(performance.now());
          if (!e.firstSub) e.firstSub = ss;
          e.log.push(ss);
          if (e.log.length > 5000) e.log.splice(0, 1000);
          check('subscribe', s, e);
        });
      } catch (err) { viol('subscribe() threw: ' + (err && err.message)); }
      inSub = false;
      e.initial = snap(job.getState());
    }
    return { threw: false, id: job.id, same, prevExisted: !!prev, state: snap(job.getState()) };
  };

  F.start = (label, method) => {
    const e = F.jobs[label];
    let p;
    try { p = e.job[method || 'start'](); } catch (err) {
      e.outcome = { ok: false, sync: true, code: err && err.code, message: String(err && err.message), isError: err instanceof Error };
      return { threw: true, message: String(err && err.message) };
    }
    e.startCalls++;
    if (!p || typeof p.then !== 'function') return { notPromise: true };
    const same = e.startP === p;
    if (!same) {
      const wasPending = e.startP && !e.outcome;
      e.startP = p;
      e.outcome = null;
      p.then(() => { if (e.startP === p) e.outcome = { ok: true, t: performance.now() }; },
        (err) => { if (e.startP === p) e.outcome = { ok: false, t: performance.now(), name: err && err.name, code: err && err.code, message: String(err && err.message), isError: err instanceof Error }; });
      return { same: false, wasPending: !!wasPending };
    }
    return { same: true };
  };

  F.call = async (label, method, timeoutMs) => {
    const e = F.jobs[label];
    if (method === 'cancel') e.cancelCalled = true;
    const t0 = performance.now();
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(() => e.job[method]()),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('__timeout__')), timeoutMs || 20000); }),
      ]);
      return { ok: true, ms: performance.now() - t0, t0 };
    } catch (err) {
      return { ok: false, timeout: err && err.message === '__timeout__', code: err && err.code, message: String(err && err.message), ms: performance.now() - t0, t0 };
    } finally { clearTimeout(timer); }
  };

  F.dmCall = async (method, arg, timeoutMs) => {
    let timer;
    const t0 = performance.now();
    try {
      const r = await Promise.race([
        Promise.resolve().then(() => F.dm[method](arg)),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('__timeout__')), timeoutMs || 20000); }),
      ]);
      if (method === 'list') return { ok: true, value: Array.isArray(r) ? r.map(snap) : r, t0 };
      return { ok: true, t0 };
    } catch (err) {
      return { ok: false, timeout: err && err.message === '__timeout__', code: err && err.code, message: String(err && err.message), t0 };
    } finally { clearTimeout(timer); }
  };

  F.markCanceled = (label) => { const e = F.jobs[label]; if (e) e.cancelCalled = true; };

  F.poll = () => {
    const out = {};
    for (const [label, e] of Object.entries(F.jobs)) {
      let s = null;
      try { s = e.job.getState(); check('getState', s, e); s = snap(s); } catch (err) { viol('getState() threw: ' + (err && err.message)); }
      out[label] = { state: s, outcome: e.outcome, startCalls: e.startCalls, sawDone: e.sawDone, subCalls: e.subCalls, firstSub: e.firstSub || null };
    }
    return { jobs: out, errors: F.errors.slice(), violations: F.violations.slice() };
  };

  F.logOf = (label) => (F.jobs[label] ? F.jobs[label].log.slice(-400) : []);

  F.verify = async (label, verifyUrl, timeoutMs) => {
    const e = F.jobs[label];
    let timer;
    const to = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('__timeout__')), timeoutMs || 60000); });
    try {
      const f = await Promise.race([e.job.getFile(), to]);
      if (!(f instanceof Blob)) return { ok: false, message: 'getFile() did not resolve to a Blob/File' };
      const r = await Promise.race([fetch(verifyUrl, { method: 'POST', body: f }), to]);
      const j = await r.json();
      return { ok: true, isFile: f instanceof File, name: f instanceof File ? f.name : null, blobSize: f.size, ...j };
    } catch (err) {
      return { ok: false, timeout: err && err.message === '__timeout__', message: String(err && (err.message || err)) };
    } finally { clearTimeout(timer); }
  };
})();
