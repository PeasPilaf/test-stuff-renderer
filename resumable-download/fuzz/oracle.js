'use strict';
// Oracle: turns a run's observations into classified failures.
//   CORRECTNESS  done with wrong bytes / a hash or size that does not match
//   LIVENESS     a recoverable scenario did not reach done (error or hang); any hang with no activity
//   EFFICIENCY   bytes downloaded again although the server supports ranges and nothing changed
//   CONTRACT     anything else API.md promises (codes, states, promises, pause, cancel, page errors)
const { FAULTS, statusRetryable } = require('./gen');

const CODES = ['NOT_RESUMABLE', 'HTTP_ERROR', 'NETWORK', 'INTEGRITY', 'SIZE_MISMATCH', 'QUOTA', 'FILE_CHANGED', 'STORAGE', 'CANCELED'];
const MiB = 1024 * 1024;
const fmt = (n) => (n === null || n === undefined) ? String(n) : Math.abs(n) >= MiB ? (n / MiB).toFixed(2) + ' MiB' : n + ' B';
const descState = (s) => s ? `status=${s.status}, bytesDone=${s.bytesDone}, total=${s.total}${s.error ? ', error=' + s.error.code : ''}` : 'no state';

function evaluate(sc, obs) {
  const fails = [];
  const notes = [];
  const add = (cls, msg, key) => fails.push({ cls, msg: (key && sc.jobs.length > 1 ? `[${key}] ` : '') + msg });
  const P = sc.personality;
  const cross = P.host === 'cross' || P.redirect === 'cross302';

  if (obs.harness) {
    // A page that stops answering is reported as liveness; anything else is the fuzzer's problem.
    if (/did not respond/.test(obs.harness)) add('LIVENESS', `page stopped responding: ${obs.harness}`);
    else return { fails, notes, harnessError: obs.harness };
  }

  // --- page-level contract ---------------------------------------------------
  for (const e of uniq(obs.pageErrors)) add('CONTRACT', `uncaught error in the page: ${e}`);
  for (const v of obs.violations) add('CONTRACT', `state invariant: ${v}`);
  for (const c of dedupe(obs.contract)) add('CONTRACT', c.msg, c.key);
  if (obs.invalidProbe) {
    const { probe, r } = obs.invalidProbe;
    const what = probe.where === 'manager' ? `createDownloadManager(${JSON.stringify(probe.opt)})` : `dm.add({ options: ${JSON.stringify(probe.opt)} })`;
    if (!r.threw) add('CONTRACT', `${what} did not throw (invalid value / unknown option must throw TypeError)`);
    else if (!r.isTypeError) add('CONTRACT', `${what} threw ${r.name}, not TypeError: ${r.message}`);
  }

  for (const jb of sc.jobs) {
    const A = obs.assess[jb.key];
    const pol = A.pol;
    const srv = obs.server[jb.key];
    const recs = srv.recs.filter((r) => r.method !== 'OPTIONS');
    const ev = evidence(sc, jb, pol, recs, obs, srv);
    const hasHash = !!(jb.spec.sha256 || jb.spec.chunks);
    const insts = obs.instances.filter((i) => i.key === jb.key && !i.abandoned);

    for (const inst of insts) {
      const where = inst.tab === 'B' ? 'second tab: ' : inst.why !== 'initial' ? `after ${inst.why}: ` : '';
      // the job had already settled when cancel()/remove() was called: judge it normally
      if (inst.expect === 'canceled' && inst.outcome && inst.cancelPageT !== undefined && inst.outcome.t <= inst.cancelPageT) inst.expect = 'normal';
      const o = inst.outcome;
      const s = inst.state;
      if (!o) {
        if (inst.expect === 'canceled') { add('CONTRACT', `${where}start() neither resolved nor rejected after cancel()/remove() (${descState(s)})`, jb.key); continue; }
        const lv = obs.liveness;
        if (!lv) continue; // page closed or similar
        const desc = lv.reason === 'idle' ? `no network activity and no state change for ${(lv.ms / 1000).toFixed(0)}s` : `still not finished after ${(lv.ms / 1000).toFixed(0)}s`;
        if (s && s.status === 'paused') { add('LIVENESS', `${where}job stuck in 'paused' without pause() being called (${desc}; ${descState(s)})`, jb.key); continue; }
        if (A.recoverable || lv.reason === 'idle') add('LIVENESS', `${where}did not reach a final state: ${desc}; last state ${descState(s)}`, jb.key);
        else notes.push(`${jb.key}: hostile scenario still running at the time cap (${descState(s)})`);
        continue;
      }
      if (o.ok) {
        // ---- done ----
        if (inst.expect === 'canceled') { add('CONTRACT', `${where}start() resolved although cancel()/remove() was called`, jb.key); }
        if (s && s.status !== 'done') add('CONTRACT', `${where}start() resolved but status is '${s.status}'`, jb.key);
        const v = inst.verify;
        if (!v) continue;
        if (!v.ok) { add('CONTRACT', `${where}getFile() after done failed: ${v.timeout ? 'timed out' : v.message}`, jb.key); continue; }
        const match = v.versions.find((x) => x.match);
        const changed = srv.changes.length > 0;
        if (!match) {
          const near = v.versions.map((x) => `v${x.idx}: ${x.size} B, first difference at ${x.firstDiff}`).join('; ');
          const mixingAllowed = changed && !hasHash && !A.changeDetectable;
          if (mixingAllowed) notes.push(`${jb.key}: file changed undetectably (no validators/size change, no hash) and the result mixes versions; allowed`);
          else add('CORRECTNESS', `${where}reached done with bytes that match no version of the file (got ${v.size} B; ${near})${changed ? ` [file changed ${srv.changes.length}x during the run]` : ''}${injectedNote(sc)}`, jb.key);
        }
        if (jb.spec.sha256 && v.sha256 !== jb.spec.sha256) add('CORRECTNESS', `${where}reached done but the file's SHA-256 differs from spec.sha256${jb.truth.shaWrong ? ' (the given hash was deliberately wrong: expected INTEGRITY)' : ''}`, jb.key);
        if (jb.spec.chunks && match && match.idx !== 0) add('CORRECTNESS', `${where}reached done with version v${match.idx}, which does not match the given chunks hashes (they describe v0)`, jb.key);
        if (jb.spec.chunks && jb.truth.chunksWrong) add('CORRECTNESS', `${where}reached done although one of the given chunk hashes was deliberately wrong (expected INTEGRITY)`, jb.key);
        if (jb.spec.size !== undefined && v.size !== jb.spec.size) add('CONTRACT', `${where}reached done with ${v.size} B although spec.size is ${jb.spec.size} (expected SIZE_MISMATCH)`, jb.key);
        if (s && s.status === 'done' && (s.total !== v.size || s.bytesDone !== v.size)) add('CONTRACT', `${where}done state shows total=${s.total}, bytesDone=${s.bytesDone} but getFile() has ${v.size} B`, jb.key);
        if (v.blobSize !== v.size) add('CONTRACT', `${where}getFile() blob size ${v.blobSize} but ${v.size} B were read`, jb.key);
        if (jb.spec.fileName && s && s.fileName !== jb.spec.fileName) add('CONTRACT', `${where}state.fileName is ${JSON.stringify(s.fileName)}, spec.fileName was ${JSON.stringify(jb.spec.fileName)}`, jb.key);
        continue;
      }
      // ---- rejected ----
      const code = o.code;
      if (!o.isError) add('CONTRACT', `${where}start() rejected with a non-Error value (${o.message})`, jb.key);
      if (!CODES.includes(code)) { add('CONTRACT', `${where}start() rejected with undocumented code ${JSON.stringify(code)}: ${o.message}`, jb.key); continue; }
      if (inst.expect === 'canceled') {
        if (code !== 'CANCELED') add('CONTRACT', `${where}after cancel()/remove() start() rejected with ${code}, not CANCELED`, jb.key);
        if (s && s.status !== 'canceled' && !(s.status === 'error' && code !== 'CANCELED')) add('CONTRACT', `${where}after cancel() status is '${s.status}' (expected 'canceled')`, jb.key);
        continue;
      }
      if (code === 'CANCELED') { add('CONTRACT', `${where}start() rejected with CANCELED although neither cancel() nor remove() was called`, jb.key); continue; }
      if (s && s.status !== 'error') add('CONTRACT', `${where}start() rejected with ${code} but status is '${s.status}'`, jb.key);
      else if (s && (!s.error || s.error.code !== code)) add('CONTRACT', `${where}state.error.code ${s.error && s.error.code} differs from the rejection code ${code}`, jb.key);
      const why = ev.plausible[code];
      if (!why) {
        // In a recoverable scenario the primary failure is not finishing; otherwise the code itself is wrong.
        add(A.recoverable ? 'LIVENESS' : 'CONTRACT', `${where}ended in ${code} ("${short(o.message)}")${A.recoverable ? ' in a recoverable scenario, and' : ' but'} nothing the server did explains that code (${ev.summary})`, jb.key);
        continue;
      }
      if (A.recoverable) {
        const ex = exonerate(code, ev, pol);
        if (ex) { notes.push(`${jb.key}: ${code} in a recoverable scenario explained by bad luck: ${ex}`); continue; }
        add('LIVENESS', `${where}ended in ${code} ("${short(o.message)}") in a recoverable scenario (${ev.summary})`, jb.key);
      }
    }

    // ---- old URL use after re-adding with a new URL ----
    // (skipped when a second tab holds the same id: it was added with the old URL)
    for (const u of obs.oldUrlUse.filter((x) => x.key === jb.key && !(obs.twoTabs && obs.twoTabs.key === jb.key))) {
      const old = srv.recs.filter((r) => r.t > u.since + 50 && (r.variant === 'a' || r.variant === 'rd') && r.method !== 'OPTIONS');
      // a redirect from b never goes to a, so any request to a/rd after the re-add is the old URL
      if (old.length) add('CONTRACT', `after dm.add() with a new URL, ${old.length} request(s) still went to the old URL (answered 403)`, jb.key);
    }

    // ---- efficiency ----
    const clean = rangesClean(sc, jb, pol, srv, cross);
    if (clean.ok) {
      const restores = obs.restores.filter((r) => r.key === jb.key);
      for (const r of restores) {
        // the library restores stored progress asynchronously: judge the first state it reports
        const fs0 = r.inst && r.inst.firstSub;
        const restored = fs0 && !['idle', 'queued'].includes(fs0.status) ? fs0 : null;
        if (!r.before || !restored) continue;
        if (restored.bytesDone < r.before.bytesDone) {
          add('EFFICIENCY', `after ${r.kind}, the re-added job first reported bytesDone=${fmt(restored.bytesDone)} (status ${restored.status}) although ${fmt(r.before.bytesDone)} had been reported as durably stored before`, jb.key);
        }
      }
      const wins = obs.windows.filter((w) => w.key === jb.key);
      for (let i = 0; i < wins.length; i++) {
        const w = wins[i];
        if (wins.slice(i + 1).some((x) => x.t >= w.t)) continue; // interrupted again; only the last window is judged
        const inst = w.inst;
        if (!inst || inst.abandoned || !inst.outcome || !inst.outcome.ok) continue;
        if (obs.twoTabs && obs.twoTabs.key === jb.key) continue;
        const after = srv.recs.filter((r, idx) => idx >= w.recFrom && r.method === 'GET');
        const served = after.reduce((s, r) => s + r.sent, 0);
        const wasted = after.filter((r) => r.fault || r.cut || r.closedEarly || r.tail).reduce((s, r) => s + r.sent, 0);
        const size = jb.V[srv.vIdx].size;
        const need = Math.max(0, size - w.B0);
        const allowance = 1 * MiB + 0.02 * size + wasted;
        if (served > need + allowance) {
          add('EFFICIENCY', `after ${w.kind}, ${fmt(served)} were downloaded to finish although only ${fmt(need)} were missing (${fmt(w.B0)} of ${fmt(size)} reported stored; allowance ${fmt(allowance)})`, jb.key);
        }
      }
      // whole run, no interruptions
      const interrupted = obs.windows.some((w) => w.key === jb.key) || obs.actionsDone.length > 0;
      const doneInst = insts.find((i) => i.outcome && i.outcome.ok);
      if (!interrupted && doneInst && doneInst.why === 'initial') {
        const gets = srv.recs.filter((r) => r.method === 'GET');
        const served = gets.reduce((s, r) => s + r.sent, 0);
        const wasted = gets.filter((r) => r.fault || r.cut || r.closedEarly || r.tail).reduce((s, r) => s + r.sent, 0);
        const size = jb.size;
        const allowance = 1 * MiB + 0.02 * size + wasted;
        if (served > size + allowance) add('EFFICIENCY', `downloaded ${fmt(served)} for a ${fmt(size)} file without any interruption (allowance for failed requests ${fmt(allowance)})`, jb.key);
      }
    }
    // ---- one writer per id ----
    if (obs.twoTabs && obs.twoTabs.key === jb.key && clean.ok && jb.size >= 2 * MiB && !obs.actionsDone.some((t) => ['reload', 'closeReopen', 'destroyRecreate', 'cancel', 'remove', 'newUrl'].includes(t))) {
      const gets = srv.recs.filter((r) => r.method === 'GET');
      const served = gets.reduce((s, r) => s + r.sent, 0);
      const wasted = gets.filter((r) => r.fault || r.cut || r.closedEarly).reduce((s, r) => s + r.sent, 0);
      if (served > 1.5 * jb.size + wasted + 2 * MiB) add('CONTRACT', `two tabs on the same id: ${fmt(served)} were downloaded for a ${fmt(jb.size)} file (guarantee 5: only one tab downloads)`, jb.key);
    }
  }
  return { fails: dedupeFails(fails), notes };
}

// Whether ranges work cleanly for this job, so guarantee 2 (no re-download) applies.
function rangesClean(sc, jb, pol, srv, cross) {
  const P = sc.personality;
  const r = [];
  if (P.ranges !== 'honor') r.push('ranges ignored');
  if (!(P.encoding === 'identity' || (P.encoding === 'opaque' && (pol.opaqueEncodings || []).includes('x-fuzz-opaque')))) r.push('encoding');
  if (P.crTotal !== 'size') r.push('CR total *');
  if (P.rangeAdjust !== 'exact') r.push('range adjust');
  if (P.acceptRanges === 'none') r.push('Accept-Ranges none');
  if (cross && P.cors !== 'full') r.push('CORS');
  if (P.etag === 'perRequest' || P.lastModified === 'perRequest') r.push('validators');
  if (P.head !== 'ok' || P.gone) r.push('head/gone');
  if (srv.changes.length) r.push('file changed');
  for (const f of jb.faults) if (FAULTS[f.kind].rangeBreak || FAULTS[f.kind].corrupt || FAULTS[f.kind].changeLike) r.push(f.kind);
  if (jb.truth.sizeWrong || jb.truth.shaWrong || jb.truth.chunksWrong) r.push('wrong spec');
  return { ok: r.length === 0, why: r };
}

// What happened at runtime that could explain each error code.
function evidence(sc, jb, pol, recs, obs, srv) {
  const P = sc.personality;
  const cross = P.host === 'cross' || P.redirect === 'cross302';
  const kinds = new Set(recs.map((r) => r.fault).filter(Boolean));
  const has = (...k) => k.some((x) => kinds.has(x));
  const errStatuses = recs.filter((r) => r.errStatus || r.status >= 400).map((r) => r.errStatus || r.status);
  const offline = obs.actionsDone.includes('offline');
  const netFault = recs.some((r) => r.fault && FAULTS[r.fault] && FAULTS[r.fault].net) || recs.some((r) => r.cut) || offline || (cross && P.cors === 'none') || has('clShort', 'short206', 'long206') ||
    recs.some((r) => r.range && r.enc && r.enc !== 'x-fuzz-opaque'); // Chromium fails compressed responses to Range requests
  const rangeBreak = recs.some((r) => r.fault && FAULTS[r.fault] && FAULTS[r.fault].rangeBreak) || recs.some((r) => r.range && r.status === 200) || recs.some((r) => r.ifRangeMismatch) ||
    P.ranges !== 'honor' || P.encoding !== 'identity' || P.crTotal !== 'size' || P.rangeAdjust !== 'exact' || P.acceptRanges !== 'bytes' || (cross && P.cors !== 'full') || jb.size === 0 || P.head !== 'ok' ||
    recs.some((r) => r.status === 416);
  const pra = pol.plainRequestAfter === undefined ? 2 : pol.plainRequestAfter;
  const preResponseRun = maxRun(recs.filter((r) => r.range), (r) => ['reset', 'garbage', 'stallHeaders'].includes(r.fault), (r) => r.status > 0);
  const plainFallback = pra > 0 && (preResponseRun >= pra || offline);
  const changed = srv.changes.length > 0;
  const changeLike = changed || has('validatorFlip', 'html', 'crTotalLie') || P.etag === 'perRequest' || P.lastModified === 'perRequest' || (P.etag === 'gzipSuffix' && P.encoding !== 'identity') || P.head === 'lie' || has('badCR', 'crStar', 'wrongLabel', 'long206', 'short206', 'clShort') || P.crTotal === 'star' || (P.etag === 'weak' && P.ifRange === 'ignore');
  const hasHash = !!(jb.spec.sha256 || jb.spec.chunks);
  const corruptish = has('crTotalLie', 'corrupt', 'crLie', 'wrongLabel', 'html', 'badCR', 'short206', 'long206', 'clShort', 'crStar', 'ignoreRange') || P.rangeAdjust !== 'exact' || (cross && P.cors !== 'full') || changed || P.ranges !== 'honor' || P.encoding !== 'identity';
  const sizeIssue = jb.truth.sizeWrong || (changed && jb.V.some((v) => v.size !== jb.spec.size)) || has('crTotalLie', 'html', 'clShort', 'short206', 'long206', 'badCR', 'crStar', 'wrongLabel', 'validatorFlip') || P.head === 'lie' || P.crTotal === 'star' || P.rangeAdjust !== 'exact';

  const plausible = {
    HTTP_ERROR: errStatuses.length ? `server sent status ${uniq(errStatuses).join('/')}` : P.head === '403' || P.head === '405' ? 'HEAD refused' : null,
    NETWORK: netFault ? 'network-level failures were injected' : null,
    NOT_RESUMABLE: pol.whenNotResumable === 'error' && (rangeBreak || plainFallback) ? 'ranges were unusable at least once' : null,
    INTEGRITY: hasHash && (jb.truth.shaWrong || jb.truth.chunksWrong || corruptish) ? 'hash given and data was corrupted/changed or hash wrong' : null,
    SIZE_MISMATCH: jb.spec.size !== undefined && sizeIssue ? 'spec.size given and the server size differed or was misreported' : null,
    FILE_CHANGED: changeLike ? 'file or its validators changed' : null,
    QUOTA: null,
    STORAGE: null,
    CANCELED: null,
  };
  const summary = [
    `faults seen: ${[...kinds].join(',') || 'none'}`,
    errStatuses.length ? `error statuses: ${uniq(errStatuses).join('/')}` : null,
    changed ? `file changed ${srv.changes.length}x` : null,
    offline ? 'offline' : null,
    `${recs.length} requests`,
  ].filter(Boolean).join('; ');
  // longest run of consecutive no-progress failures (arrival order)
  const failRun = maxRun(recs.filter((r) => r.method === 'GET' && !(r.status >= 300 && r.status < 400)), (r) => isNoProgressFail(r), (r) => r.sent >= 65536 || (r.finished && !r.fault));
  const errRun = maxRun(recs.filter((r) => r.method === 'GET' && !(r.status >= 300 && r.status < 400)), (r) => !!r.errStatus, (r) => r.sent >= 65536 || (r.finished && !r.fault));
  const otherErr = errStatuses.filter((c) => !statusRetryable(c, pol.retryStatuses)).length;
  return { plausible, summary, failRun, errRun, otherErr, offline, preResponseRun, pra };
}

function isNoProgressFail(r) {
  if (r.errStatus) return true;
  if (['reset', 'garbage', 'stallHeaders'].includes(r.fault)) return true;
  if ((r.cut || r.fault === 'clLong' || r.closedEarly) && r.sent < 65536) return true;
  return false;
}

// Longest stretch of `isFail` records not interrupted by an `isProgress` record.
function maxRun(list, isFail, isProgress) {
  let best = 0, cur = 0;
  for (const r of list) {
    if (isFail(r)) { cur++; best = Math.max(best, cur); } else if (isProgress(r)) cur = 0;
  }
  return best;
}

function exonerate(code, ev, pol) {
  if ((code === 'NETWORK' || code === 'HTTP_ERROR') && ev.failRun >= pol.maxRetries) return `${ev.failRun} consecutive failed requests >= maxRetries (${pol.maxRetries})`;
  if (code === 'HTTP_ERROR' && ev.otherErr >= pol.otherStatusAttempts) return `${ev.otherErr} non-retryable error statuses >= otherStatusAttempts (${pol.otherStatusAttempts})`;
  if (code === 'NETWORK' && ev.offline && pol.waitForOnline === false) return 'offline with waitForOnline=false';
  // documented: plainRequestAfter pre-response range failures in a row -> one plain request; if it works,
  // ranges count as unusable (NOT_RESUMABLE with whenNotResumable: 'error')
  if (code === 'NOT_RESUMABLE' && ev.pra > 0 && ev.preResponseRun >= ev.pra) return `${ev.preResponseRun} range requests in a row failed before any response (plainRequestAfter=${ev.pra})`;
  return null;
}

function injectedNote(sc) { return sc.injected ? ` [self-test: --inject ${sc.injected}]` : ''; }
const short = (m) => String(m || '').slice(0, 140);
function uniq(a) { return [...new Set(a)]; }
function dedupe(list) { const seen = new Set(); return list.filter((c) => { const k = c.key + c.msg; if (seen.has(k)) return false; seen.add(k); return true; }); }
function dedupeFails(list) { const seen = new Set(); return list.filter((f) => { const k = f.cls + f.msg; if (seen.has(k)) return false; seen.add(k); return true; }); }

module.exports = { evaluate, rangesClean };
