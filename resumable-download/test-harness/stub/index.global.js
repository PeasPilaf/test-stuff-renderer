(function () {
// Deliberately naive stand-in for the real library, used only to check the harness itself.
// Plain fetch into memory: no worker, no ranges, no persistence, no retries.
class DownloadError extends Error {
  constructor(code, message) { super(message); this.name = 'DownloadError'; this.code = code; }
}

async function sha256hex(buf) {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function makeJob(id, url, spec) {
  let state = { id, url, status: 'idle', bytesDone: 0, total: spec.size ?? null, speed: 0, resumable: null, fileName: spec.fileName ?? null, error: null };
  const subs = new Set();
  let promise = null, resolveP, rejectP, ctrl = null, parts = [], lastEmit = 0, file = null;
  const set = (patch, force = true) => {
    state = { ...state, ...patch };
    const now = Date.now();
    if (!force && now - lastEmit < 100) return;
    lastEmit = now;
    for (const fn of subs) fn({ ...state });
  };
  const fail = (code, message) => {
    set({ status: code === 'CANCELED' ? 'canceled' : 'error', speed: 0, error: code === 'CANCELED' ? null : { code, message } });
    const p = rejectP; promise = null; p && p(new DownloadError(code, message));
  };
  async function run() {
    ctrl = new AbortController();
    const my = ctrl;
    parts = []; set({ status: 'downloading', bytesDone: 0 });
    let res;
    try { res = await fetch(state.url, { headers: spec.headers || {}, signal: my.signal, cache: 'no-store' }); } catch (e) {
      if (my.signal.aborted) return; return fail('NETWORK', String(e));
    }
    if (!res.ok) return fail('HTTP_ERROR', 'HTTP ' + res.status);
    const len = res.headers.get('content-length');
    const cd = res.headers.get('content-disposition');
    let name = state.fileName;
    if (!name) { const m = cd && /filename="([^"]+)"/.exec(cd); name = m ? m[1] : decodeURIComponent(new URL(state.url).pathname.split('/').pop()); }
    set({ total: state.total ?? (len ? +len : null), fileName: name, resumable: res.headers.get('accept-ranges') === 'bytes' });
    const reader = res.body.getReader();
    let n = 0; const t0 = performance.now();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value); n += value.length;
        set({ bytesDone: n, speed: n / ((performance.now() - t0) / 1000 + 1e-3) }, false);
      }
    } catch (e) { if (my.signal.aborted) return; return fail('NETWORK', String(e)); }
    if (spec.size != null && n !== spec.size) return fail('SIZE_MISMATCH', `got ${n} bytes`);
    const blob = new Blob(parts);
    if (spec.sha256) {
      set({ status: 'verifying', speed: 0 });
      const h = await sha256hex(await blob.arrayBuffer());
      if (h !== spec.sha256) return fail('INTEGRITY', 'sha256 mismatch');
    }
    file = new File([blob], name || 'download');
    set({ status: 'done', bytesDone: n, total: n, speed: 0 });
    const r = resolveP; promise = null; r();
  }
  const job = {
    id,
    start() {
      if (promise && state.status !== 'paused') return promise;
      if (!promise) promise = new Promise((res, rej) => { resolveP = res; rejectP = rej; });
      run();
      return promise;
    },
    async pause() { if (ctrl) ctrl.abort(); set({ status: 'paused', speed: 0 }); },
    resume() { return job.start(); },
    async cancel() { if (ctrl) ctrl.abort(); parts = []; fail('CANCELED', 'canceled'); },
    getState() { return { ...state }; },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    async getFile() { if (!file) throw new Error('not done'); return file; },
    _abort() { if (ctrl) ctrl.abort(); },
    _setUrl(u) { set({ url: u }); },
  };
  return job;
}

function createDownloadManager(options = {}) {
  const jobs = new Map();
  return {
    add(spec) {
      const url = new URL(spec.url, location.href).href;
      const id = spec.id || url;
      if (jobs.has(id)) { const j = jobs.get(id); j._setUrl(url); return j; }
      const j = makeJob(id, url, spec);
      jobs.set(id, j);
      return j;
    },
    get(id) { return jobs.get(id); },
    async list() { return [...jobs.values()].map((j) => j.getState()); },
    async remove(id) { const j = jobs.get(id); if (j) { await j.cancel(); jobs.delete(id); } },
    destroy() { for (const j of jobs.values()) j._abort(); },
  };
}
window.ResumableDownload = { createDownloadManager };
})();
