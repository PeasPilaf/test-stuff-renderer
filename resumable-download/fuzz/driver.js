'use strict';
// Executes one generated scenario in a real browser and records what happened.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { materialize, assess } = require('./gen');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TERMINAL = ['done', 'error', 'canceled'];
const MiB = 1024 * 1024;

class HarnessError extends Error {}

class Tab {
  constructor(drv, name, page) {
    this.drv = drv; this.name = name; this.page = page; this.alive = true; this.gen = 0;
    page.on('pageerror', (e) => drv.obs.pageErrors.push(`[tab ${name}] ${String(e && e.message || e).split('\n')[0]}`));
    page.on('crash', () => drv.obs.notes.push(`tab ${name} crashed`));
    page.on('console', (m) => { if (drv.verbose && drv.console.length < 400) drv.console.push(`[${name}:${m.type()}] ${m.text()}`); });
  }
  async ev(fn, arg, timeoutMs = 30000) {
    let timer;
    try {
      return await Promise.race([
        this.page.evaluate(fn, arg),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new HarnessError(`page ${this.name} did not respond within ${timeoutMs / 1000}s`)), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }
}

class Driver {
  constructor(sc, env) {
    this.sc = sc; this.env = env; this.srv = env.srv; this.verbose = env.verbose;
    this.console = [];
    this.obs = {
      seed: sc.seed, pageErrors: [], violations: new Set(), contract: [], notes: [], actionsDone: [], actionsSkipped: [],
      instances: [], windows: [], restores: [], liveness: null, harness: null, invalidProbe: null, tabsRequests: {},
      oldUrlUse: [], twoTabs: null,
    };
    this.tabs = {};
    this.cur = {}; // `${tab}|${key}` -> instance
    this.specs = {};
  }

  log(m) { if (this.verbose) console.log(`    [${((Date.now() - this.t0) / 1000).toFixed(1)}s] ${m}`); }

  contract(msg, key) { this.obs.contract.push({ msg, key }); this.log('CONTRACT: ' + msg); }

  fileUrl(jb, variant, host) {
    const P = this.sc.personality;
    host = host || (P.host === 'cross' ? '127.0.0.1' : 'localhost');
    return `http://${host}:${this.srv.port}/r/${this.run.id}/f/${jb.key}/${variant}/${jb.name}`;
  }

  baseSpec(jb) {
    const s = { ...jb.spec, url: this.fileUrl(jb, jb.urlVariant) };
    if (jb.id) s.id = jb.id;
    return s;
  }

  async openTab(name) {
    const page = await this.ctx.newPage();
    const tab = new Tab(this, name, page);
    this.tabs[name] = tab;
    await this.loadPage(tab);
    return tab;
  }

  async loadPage(tab, reload = false) {
    const url = `http://localhost:${this.srv.port}/r/${this.run.id}/${this.sc.lib === 'global' ? 'global' : 'page'}.html`;
    if (reload) await tab.page.reload({ waitUntil: 'load', timeout: 30000 });
    else await tab.page.goto(url, { waitUntil: 'load', timeout: 30000 });
    tab.gen++;
    const ok = await tab.ev(() => window.F.ready);
    if (!ok) {
      const err = await tab.ev(() => window.F.loadError);
      throw new HarnessError('library failed to load: ' + String(err).split('\n')[0]);
    }
    const r = await tab.ev((o) => window.F.mgr(o), this.sc.options);
    if (!r.ok) {
      this.contract(`createDownloadManager() threw for valid options: ${r.name}: ${r.message}`);
      throw new HarnessError('createDownloadManager threw: ' + r.message);
    }
  }

  // Add (or re-add) a job in a tab and start it; creates a new instance record.
  async addStart(tab, jb, { method = 'start', why = 'initial' } = {}) {
    const spec = this.specs[jb.key];
    const r = await tab.ev(({ spec, label }) => window.F.add(spec, label), { spec, label: jb.key });
    if (r.threw) {
      this.contract(`dm.add() threw for a valid spec (${why}): ${r.message}`, jb.key);
      throw new HarnessError('dm.add threw: ' + r.message);
    }
    if (jb.id && r.id !== jb.id) this.contract(`job.id is '${r.id}', expected the spec id '${jb.id}'`, jb.key);
    if (!jb.id && r.id !== spec.url) this.obs.notes.push(`${jb.key}: default id is '${r.id}' (spec.url '${spec.url}')`);
    const inst = {
      key: jb.key, tab: tab.name, gen: tab.gen, why, startT: Date.now(), recFrom: this.run.jobs.get(jb.key).recs.length,
      outcome: null, state: r.state, initial: r.state, expect: 'normal', abandoned: false, verify: null, log: null,
    };
    const prev = this.cur[`${tab.name}|${jb.key}`];
    if (prev && !prev.outcome && !prev.abandoned && prev.gen === tab.gen && r.same) {
      // same job object in the same page: keep the instance
    } else {
      if (prev && !prev.outcome) prev.abandoned = true;
      this.cur[`${tab.name}|${jb.key}`] = inst;
      this.obs.instances.push(inst);
    }
    const s = await tab.ev(({ label, method }) => window.F.start(label, method), { label: jb.key, method });
    if (s.threw) this.contract(`job.${method}() threw synchronously: ${s.message}`, jb.key);
    if (s.notPromise) this.contract(`job.${method}() did not return a promise`, jb.key);
    return { add: r, start: s, inst: this.cur[`${tab.name}|${jb.key}`] };
  }

  async poll() {
    for (const tab of Object.values(this.tabs)) {
      if (!tab.alive) continue;
      let p;
      try { p = await tab.ev(() => window.F.poll(), undefined, 30000); } catch (e) {
        if (e instanceof HarnessError) throw e;
        throw new HarnessError(`poll failed on tab ${tab.name}: ${String(e.message).split('\n')[0]}`);
      }
      for (const v of p.violations) this.obs.violations.add(v);
      for (const e of p.errors) if (!this.obs.pageErrors.includes(`[tab ${tab.name}] ${e}`)) this.obs.pageErrors.push(`[tab ${tab.name}] ${e}`);
      for (const [key, j] of Object.entries(p.jobs)) {
        const inst = this.cur[`${tab.name}|${key}`];
        if (!inst || inst.gen !== tab.gen || inst.abandoned) continue;
        const prev = inst.state;
        inst.state = j.state;
        if (!inst.firstPoll) inst.firstPoll = j.state;
        if (!inst.firstSub && j.firstSub) inst.firstSub = j.firstSub;
        if (j.outcome && !inst.outcome) { inst.outcome = j.outcome; inst.outcomeT = Date.now(); this.log(`${tab.name}/${key} outcome ${j.outcome.ok ? 'done' : 'error ' + j.outcome.code}`); }
        if (j.state && (!prev || prev.bytesDone !== j.state.bytesDone || prev.status !== j.state.status)) this.progressT = Date.now();
      }
    }
  }

  live() { return this.obs.instances.filter((i) => !i.abandoned && !i.outcome); }

  primary(key) { return this.cur[`A|${key}`]; }

  // ---------------------------------------------------------------------------
  async run_() {
    const sc = this.sc;
    this.t0 = Date.now();
    this.run = this.srv.register(sc);
    this.obs.runId = this.run.id;
    for (const jb of sc.jobs) this.specs[jb.key] = this.baseSpec(jb);
    const dir = fs.mkdtempSync(path.join(this.env.tmpRoot, `run-${sc.seed}-`));
    this.dir = dir;
    try {
      this.ctx = await this.env.browserType.launchPersistentContext(dir, { headless: true });
      const blank = this.ctx.pages()[0];
      const A = await this.openTab('A');
      if (blank) await blank.close().catch(() => {});

      if (sc.invalidProbe) await this.probeInvalid(A, sc.invalidProbe);

      for (const jb of sc.jobs) await this.addStart(A, jb);
      this.startT = Date.now();
      this.progressT = Date.now();
      const pending = sc.actions.slice();
      const cap = this.hardCap();
      const idleLimit = this.idleLimit();
      this.obs.limits = { capMs: cap, idleMs: idleLimit };
      let capEnd = Date.now() + cap;
      for (;;) {
        await sleep(80);
        await this.poll();
        // actions
        while (pending.length) {
          const a = pending[0];
          const inst = this.primary(sc.jobs[a.job].key);
          const st = inst && inst.state;
          if (!inst || inst.outcome || (st && TERMINAL.includes(st.status))) {
            if (a.type === 'secondTab' || a.type === 'reload' || a.type === 'closeReopen' || a.type === 'destroyRecreate') {
              // these still make sense after completion: re-adding a finished job must restore it as done
            } else { this.obs.actionsSkipped.push(a.type); pending.shift(); continue; }
          }
          let due;
          if (a.trigger.time !== undefined) due = Date.now() - this.startT >= a.trigger.time;
          else {
            const total = (st && st.total) || sc.jobs[a.job].size || 1;
            due = (st && st.bytesDone >= a.trigger.progress * total) || (inst && inst.outcome);
          }
          if (!due) break;
          pending.shift();
          const ta = Date.now();
          await this.action(a);
          capEnd += Date.now() - ta + 3000;
          this.progressT = Date.now();
          await this.poll();
        }
        const live = this.live();
        if (!live.length) break;
        const now = Date.now();
        const idleFor = now - Math.max(this.run.lastActivity, this.progressT);
        if (idleFor > idleLimit) { this.obs.liveness = { reason: 'idle', ms: idleFor, states: live.map((i) => ({ key: i.key, tab: i.tab, state: i.state })) }; break; }
        if (now > capEnd) { this.obs.liveness = { reason: 'cap', ms: now - this.startT, states: live.map((i) => ({ key: i.key, tab: i.tab, state: i.state })) }; break; }
      }
      for (const a of pending) this.obs.actionsSkipped.push(a.type);
      // final collection
      await this.poll();
      for (const inst of this.obs.instances) {
        if (inst.abandoned) continue;
        const tab = this.tabs[inst.tab];
        if (!tab.alive || tab.gen !== inst.gen) continue;
        if (inst.outcome && inst.outcome.ok) {
          inst.verify = await tab.ev(({ label, url }) => window.F.verify(label, url, 60000), { label: inst.key, url: `/__verify/${this.run.id}/${inst.key}` }, 75000);
          await this.poll();
        }
        inst.log = await tab.ev((l) => window.F.logOf(l), inst.key).catch(() => null);
      }
      // two-tab: done instances in both tabs
    } catch (e) {
      this.obs.harness = String(e && (e.stack || e.message) || e).split('\n').slice(0, 4).join(' | ');
      if (!(e instanceof HarnessError) && this.verbose) console.log(e);
    } finally {
      this.obs.server = this.serverSummary();
      this.obs.endT = Date.now();
      try { await Promise.race([this.ctx && this.ctx.close(), sleep(15000)]); } catch {}
      try { execSync(`pkill -9 -f -- "${dir}"`, { stdio: 'ignore' }); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      this.srv.unregister(this.run);
    }
    return this.obs;
  }

  serverSummary() {
    const out = {};
    for (const [k, j] of this.run.jobs) {
      out[k] = { sent: j.sent, changes: j.changes, vIdx: j.vIdx, recs: j.recs, gone: j.gone, expired: [...j.expired] };
    }
    return out;
  }

  hardCap() {
    const sc = this.sc;
    const totalMiB = sc.jobs.reduce((s, j) => s + Math.max(...j.versions.map((v) => v.size)), 0) / MiB;
    const P = sc.personality;
    let ms = 45000 + totalMiB * 900;
    if (P.throttle) ms += (totalMiB * MiB / P.throttle) * 1000 * 1.6;
    const whole = sc.policy.whenNotResumable !== 'error';
    if (whole && (P.ranges === 'ignore' || P.encoding !== 'identity')) ms += totalMiB * 600; // whole-file restarts
    ms += sc.actions.length * 6000;
    if (sc.jobs.some((j) => j.change)) ms += 15000 + totalMiB * 500;
    // each stalled request costs about stallTimeout; estimate the request count generously
    const pStall = Math.max(0, ...sc.jobs.map((j) => j.faults.filter((f) => ['stallHeaders', 'stallBody'].includes(f.kind)).reduce((x, f) => x + f.p, 0)));
    if (pStall > 0) {
      const reqSize = Math.min(sc.options.chunkSize || 8 * MiB, P.rangeAdjust === 'shrink' ? P.shrinkCap : Infinity, 256 * 1024);
      const nReq = totalMiB * MiB / reqSize + 20;
      ms += 2 * nReq * pStall * sc.policy.stallTimeout + 20 * sc.policy.stallTimeout;
    }
    return Math.round(ms * (this.env.timeScale || 1));
  }

  idleLimit() {
    const pol = this.sc.policy;
    const ms = Math.max(15000, 3 * pol.stallTimeout + 3 * pol.backoffMax + 2 * Math.min(pol.maxRetryAfter || 60000, 3000) + 6000);
    return Math.round(ms * (this.env.timeScale || 1));
  }

  async probeInvalid(tab, probe) {
    let r;
    if (probe.where === 'manager') r = await tab.ev((o) => window.F.probeMgr(o), { ...this.sc.options, ...probe.opt });
    else {
      const jb = this.sc.jobs[0];
      r = await tab.ev((spec) => window.F.probeAdd(spec), { url: this.fileUrl(jb, 'a') + '?probe', id: 'probe-' + this.sc.seed, options: probe.opt });
    }
    this.obs.invalidProbe = { probe, r };
  }

  // ---------------------------------------------------------------------------
  async action(a) {
    const sc = this.sc;
    const jb = sc.jobs[a.job];
    const A = this.tabs.A;
    this.log(`action ${a.type} on ${jb.key}`);
    this.obs.actionsDone.push(a.type);
    const jsrv = this.run.jobs.get(jb.key);
    const stateOf = async (tabName, key) => (await this.tabs[tabName].ev((l) => window.F.poll().jobs[l], key)) || {};
    switch (a.type) {
      case 'pause': {
        const inst = this.primary(jb.key);
        const r = await A.ev(({ l }) => window.F.call(l, 'pause', 20000), { l: jb.key }, 30000);
        const s1 = await stateOf('A', jb.key);
        if (!r.ok) {
          if (!(s1.state && TERMINAL.includes(s1.state.status))) this.contract(r.timeout ? 'pause() did not resolve within 20s' : `pause() rejected: ${r.code || ''} ${r.message}`, jb.key);
          return;
        }
        if (s1.state && TERMINAL.includes(s1.state.status)) return;
        if (s1.state && s1.state.status !== 'paused') this.contract(`after pause() resolved, status is '${s1.state.status}' (expected 'paused')`, jb.key);
        const B0 = s1.state ? s1.state.bytesDone : 0;
        const tPaused = Date.now();
        await sleep(a.ms);
        const s2 = await stateOf('A', jb.key);
        const during = jsrv.recs.filter((x) => x.t > tPaused + 200 && x.method !== 'OPTIONS');
        const otherTab = this.obs.twoTabs && this.obs.twoTabs.key === jb.key; // tab B may legitimately take over
        if (during.length && !otherTab) this.contract(`${during.length} request(s) reached the server while the job was paused (pause() had resolved ${during[0].t - tPaused}ms earlier)`, jb.key);
        if (s2.state && s2.state.bytesDone !== B0 && !otherTab) this.contract(`bytesDone changed while paused (${B0} -> ${s2.state.bytesDone})`, jb.key);
        if (s2.outcome) this.contract(`start() settled while paused (${s2.outcome.ok ? 'resolved' : 'rejected ' + s2.outcome.code})`, jb.key);
        const st = await A.ev(({ l, m }) => window.F.start(l, m), { l: jb.key, m: a.via });
        if (st.threw) this.contract(`${a.via}() threw after pause: ${st.message}`, jb.key);
        else if (!st.same && !s2.outcome) this.contract(`${a.via}() after pause() returned a different promise than the pending start() promise`, jb.key);
        if (!st.same && inst) { inst.outcome = null; }
        this.obs.windows.push({ kind: 'pause', key: jb.key, tab: 'A', B0, t: Date.now(), recFrom: jsrv.recs.length, inst });
        return;
      }
      case 'reload':
      case 'closeReopen':
      case 'destroyRecreate': {
        const before = {};
        const p = await A.ev(() => window.F.poll());
        for (const j of sc.jobs) before[j.key] = p.jobs[j.key] ? p.jobs[j.key].state : null;
        for (const j of sc.jobs) { const inst = this.primary(j.key); if (inst && !inst.outcome) inst.abandoned = true; }
        if (a.type === 'reload') await this.loadPage(A, true);
        else if (a.type === 'closeReopen') {
          // open the replacement first: in Firefox, closing the last page closes the window
          A.alive = false;
          const nt = await this.openTab('A');
          nt.gen = A.gen + 1;
          await A.page.close({ runBeforeUnload: false }).catch(() => {});
        } else {
          const r = await A.ev(() => window.F.dmCall('destroy'));
          if (!r.ok) this.contract(`dm.destroy() threw: ${r.message}`);
          await sleep(100);
          const m = await A.ev((o) => window.F.mgr(o), sc.options);
          if (!m.ok) { this.contract(`createDownloadManager() threw after destroy(): ${m.message}`); return; }
          A.gen++;
        }
        const tab = this.tabs.A;
        for (const j of sc.jobs) {
          const prevInst = this.obs.instances.filter((i) => i.key === j.key && i.tab === 'A' && !i.dropped).pop();
          if (prevInst && prevInst.outcome && !prevInst.outcome.ok) continue; // errored / canceled: leave it
          const res = await this.addStart(tab, j, { why: a.type });
          const b = before[j.key];
          this.obs.restores.push({ key: j.key, kind: a.type, before: b, inst: res.inst, t: Date.now(), wasDone: !!(prevInst && prevInst.outcome && prevInst.outcome.ok) });
          this.obs.windows.push({ kind: a.type, key: j.key, tab: 'A', B0: b ? b.bytesDone : 0, t: Date.now(), recFrom: res.inst.recFrom, inst: res.inst });
        }
        return;
      }
      case 'offline': {
        const s = await stateOf('A', jb.key);
        const B0 = s.state ? s.state.bytesDone : 0;
        await this.ctx.setOffline(true);
        await sleep(a.ms);
        await this.ctx.setOffline(false);
        this.obs.windows.push({ kind: 'offline', key: jb.key, tab: 'A', B0, t: Date.now(), recFrom: jsrv.recs.length, inst: this.primary(jb.key) });
        return;
      }
      case 'newUrl': {
        const r = await A.ev(({ l }) => window.F.call(l, 'pause', 20000), { l: jb.key }, 30000);
        const s1 = await stateOf('A', jb.key);
        if (!r.ok && !(s1.state && TERMINAL.includes(s1.state.status))) { this.contract(r.timeout ? 'pause() did not resolve within 20s' : `pause() rejected: ${r.message}`, jb.key); return; }
        if (s1.state && TERMINAL.includes(s1.state.status)) return;
        const B0 = s1.state ? s1.state.bytesDone : 0;
        jsrv.expired.add('a'); jsrv.expired.add('rd');
        const newSpec = { ...this.specs[jb.key], url: this.fileUrl(jb, 'b') };
        this.specs[jb.key] = newSpec;
        const tNew = Date.now();
        const ad = await A.ev(({ spec, label }) => window.F.add(spec, label), { spec: newSpec, label: jb.key });
        if (ad.threw) { this.contract(`dm.add() with a new URL for an existing id threw: ${ad.message}`, jb.key); return; }
        if (!ad.same) this.contract('dm.add() with an existing id (new URL) did not return the existing job object', jb.key);
        let inst = this.primary(jb.key);
        if (!ad.same) {
          if (inst && !inst.outcome) inst.abandoned = true;
          inst = (await this.addStart(A, jb, { why: 'newUrl' })).inst;
        } else {
          const st = await A.ev(({ l }) => window.F.start(l, 'start'), { l: jb.key });
          if (!st.same && inst) inst.outcome = null;
        }
        this.obs.oldUrlUse.push({ key: jb.key, since: tNew });
        this.obs.windows.push({ kind: 'newUrl', key: jb.key, tab: 'A', B0, t: Date.now(), recFrom: jsrv.recs.length, inst });
        return;
      }
      case 'cancel':
      case 'remove': {
        const inst = this.primary(jb.key);
        let r;
        await A.ev((l) => window.F.markCanceled(l), jb.key);
        if (a.type === 'cancel') r = await A.ev(({ l }) => window.F.call(l, 'cancel', 20000), { l: jb.key }, 30000);
        else r = await A.ev((id) => window.F.dmCall('remove', id, 20000), jb.id, 30000);
        if (!r.ok) this.contract(`${a.type}() ${r.timeout ? 'did not resolve within 20s' : 'rejected: ' + r.message}`, jb.key);
        if (inst) { inst.expect = 'canceled'; inst.canceledAt = Date.now(); inst.cancelPageT = r.t0; }
        for (let k = 0; k < 40; k++) { await sleep(100); await this.poll(); if (!inst || inst.outcome) break; }
        if (a.readd) {
          await this.loadPage(A, true);
          for (const j of sc.jobs) { const i2 = this.primary(j.key); if (i2 && !i2.outcome) i2.abandoned = true; }
          for (const j of sc.jobs) {
            const prevInst = this.obs.instances.filter((i) => i.key === j.key && i.tab === 'A').pop();
            if (j !== jb && prevInst && prevInst.outcome && !prevInst.outcome.ok) continue;
            const res = await this.addStart(A, j, { why: j === jb ? a.type + '+re-add' : 'reload' });
            if (j === jb && !(this.obs.twoTabs && this.obs.twoTabs.key === jb.key)) {
              await sleep(300); await this.poll();
              const st = res.inst.firstSub || res.inst.state;
              const servedSince = jsrv.recs.slice(res.inst.recFrom).reduce((x, r) => x + r.sent, 0);
              if (st && st.bytesDone > servedSince) this.contract(`after ${a.type}() and a reload, the re-added job reported status '${st.status}', bytesDone=${st.bytesDone} with only ${servedSince} B served since (stored data should have been deleted)`, jb.key);
            }
          }
        }
        return;
      }
      case 'secondTab': {
        const B = await this.openTab('B');
        const res = await this.addStart(B, jb, { why: 'secondTab' });
        this.obs.twoTabs = { key: jb.key, t: Date.now(), recFrom: res.inst.recFrom };
        return;
      }
      case 'doubleStart': {
        const s = await stateOf('A', jb.key);
        if (s.outcome || (s.state && TERMINAL.includes(s.state.status))) return;
        const st = await A.ev(({ l }) => window.F.start(l, 'start'), { l: jb.key });
        if (!st.same) this.contract('calling start() again while pending returned a different promise', jb.key);
        return;
      }
      default: throw new Error('unknown action ' + a.type);
    }
  }
}

async function runScenario(sc, env) {
  if (!sc.jobs[0].V) materialize(sc);
  const d = new Driver(sc, env);
  const obs = await d.run_();
  obs.console = d.console;
  obs.assess = Object.fromEntries(sc.jobs.map((jb) => [jb.key, assess(sc, jb)]));
  return obs;
}

module.exports = { runScenario };
