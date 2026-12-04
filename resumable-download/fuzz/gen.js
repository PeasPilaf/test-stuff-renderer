'use strict';
// Scenario generator: seed -> file(s), server personality, per-request fault table, library
// options, spec, client actions. Pure function of the seed (and CLI overrides).
const { Rng, hex } = require('./prng');
const { Version, hashes, MiB } = require('./content');
const KiB = 1024;

// ---------------------------------------------------------------------------
// Fault catalogue. `net`: network-level failure (counts towards NETWORK plausibility).
// `noProgress`: the request delivers no usable bytes. `needsHash`: corruption a library cannot
// detect without sha256/chunks, only injected when a correct hash is given (or with --inject).
// `range`: only applies to a response that would be a 206.
// `cls`: 'rec' recoverable under any whenNotResumable, 'whole' recoverable only with
// download-whole, 'hostile' may legitimately end in error.
// ---------------------------------------------------------------------------
const FAULTS = {
  reset:        { cls: 'rec', net: true, noProgress: true },
  garbage:      { cls: 'rec', net: true, noProgress: true },
  stallHeaders: { cls: 'rec', net: true, noProgress: true },
  delayHeaders: { cls: 'rec' },
  drop:         { cls: 'rec', net: true },
  stallBody:    { cls: 'rec', net: true },
  clLong:       { cls: 'rec', net: true },
  trickle:      { cls: 'rec' },
  status5xx:    { cls: 'rec', status: true, noProgress: true },
  status429:    { cls: 'rec', status: true, noProgress: true },
  status503ra:  { cls: 'rec', status: true, noProgress: true },
  status4xx:    { cls: 'hostile', status: true, noProgress: true },
  ignoreRange:  { cls: 'whole', range: true, rangeBreak: true },
  badCR:        { cls: 'whole', range: true, rangeBreak: true, framing: true },
  crStar:       { cls: 'whole', range: true, rangeBreak: true },
  short206:     { cls: 'whole', range: true, rangeBreak: true, framing: true },
  long206:      { cls: 'whole', range: true, rangeBreak: true, framing: true },
  clShort:      { cls: 'whole', range: true, rangeBreak: true, framing: true },
  crTotalLie:   { cls: 'hostile', range: true, rangeBreak: true, framing: true, changeLike: true },
  validatorFlip:{ cls: 'hostile', changeLike: true },
  wrongLabel:   { cls: 'hostile', range: true, needsHash: true, rangeBreak: true, framing: true, corrupt: true },
  crLie:        { cls: 'hostile', range: true, needsHash: true, corrupt: true },
  corrupt:      { cls: 'hostile', needsHash: true, corrupt: true },
  html:         { cls: 'hostile', needsHashOrSize: true, corrupt: true, changeLike: true },
};

const ALL_SIZES_CHUNK = [256 * KiB, 512 * KiB, 1 * MiB, 2 * MiB, 4 * MiB, 8 * MiB];

function pickSize(r, chunkSize) {
  return r.weighted([
    [10, () => r.pick([0, 1, 2, 15, 16, 17, 100, 1023, 1024, 4095])],
    [22, () => Math.max(0, r.int(1, 4) * chunkSize + r.pick([-1, 0, 1, -16, 16, 65535, 65536]))],
    [20, () => r.int(2 * KiB, 2 * MiB)],
    [33, () => r.int(2 * MiB, 24 * MiB)],
    [15, () => r.int(24 * MiB, 64 * MiB)],
  ])();
}

function pickChunkSize(r) {
  return r.weighted([
    [60, ALL_SIZES_CHUNK[r.int(0, ALL_SIZES_CHUNK.length - 1)]],
    [15, 8 * MiB],
    [10, r.pick([300000, 1000000, 3 * MiB + 7, 777777])],
    [15, r.pick([262144, 524288])],
  ]);
}

// ---------------------------------------------------------------------------
function generate(seed, over = {}) {
  const r = new Rng('scenario', seed);
  const mode = over.mode || (r.chance(0.6) ? 'recoverable' : 'hostile');
  const sc = { seed, mode, lib: r.chance(0.7) ? 'esm' : 'global' };

  // ---- manager options -------------------------------------------------
  const o = {};
  const chunkSize = pickChunkSize(r);
  if (r.chance(0.85)) o.chunkSize = chunkSize;
  const effChunk = o.chunkSize || 8 * MiB;
  o.connections = r.weighted([[15, 1], [25, 2], [20, 3], [25, 4], [10, 6], [5, 8]]);
  if (r.chance(0.3)) o.maxConnectionsPerJob = r.int(1, o.connections);
  o.storage = r.weighted([[40, 'auto'], [30, 'opfs'], [30, 'idb']]);
  if (r.chance(0.3)) o.requestPersistence = r.chance(0.5);
  if (r.chance(0.4)) o.scheduling = r.pick(['fair', 'fifo']);
  if (r.chance(0.3)) o.namespace = 'ns-' + hex(seed).slice(0, 6);

  // policy options (some go to the manager, some to spec.options)
  const pol = {};
  pol.maxRetries = mode === 'recoverable' ? r.int(6, 10) : r.weighted([[30, r.int(1, 3)], [70, r.int(4, 10)]]);
  pol.stallTimeout = r.int(700, 2500);
  if (r.chance(0.3)) pol.retryStatuses = r.pick([['5xx', 408, 425, 429], ['5xx', 429], [500, 502, 503, 504, 429, 408], ['5xx', '4xx']]);
  if (mode === 'hostile' && r.chance(0.15)) pol.retryStatuses = r.pick([[503], ['4xx'], [500, 502]]);
  pol.otherStatusAttempts = r.int(1, 4);
  pol.backoffInitial = r.int(5, 150);
  pol.backoffMax = pol.backoffInitial + r.int(0, 800);
  pol.backoffMultiplier = r.pick([1, 1.5, 2, 3]);
  pol.backoffJitter = r.pick([0, 0.25, 0.5, 1]);
  if (r.chance(0.5)) pol.respectRetryAfter = r.chance(0.7);
  pol.maxRetryAfter = r.pick([500, 1000, 2000, 3000]);
  if (r.chance(0.5)) pol.waitForOnline = r.chance(0.7);
  pol.whenNotResumable = r.chance(0.72) ? 'download-whole' : 'error';
  if (r.chance(0.5)) pol.plainRequestAfter = r.int(0, 3);
  if (r.chance(0.5)) pol.maxBadRangeResponses = r.int(1, 6);
  if (r.chance(0.5)) pol.allowHiddenContentRange = r.chance(0.6);
  if (r.chance(0.2)) pol.compareETag = r.chance(0.5);
  if (r.chance(0.2)) pol.compareLastModified = r.chance(0.5);
  if (r.chance(0.3)) pol.sendIfRange = r.chance(0.5);
  pol.maxFileChanges = r.weighted([[15, 0], [35, 1], [30, 2], [20, 4]]);
  if (r.chance(0.5)) pol.maxIntegrityRestarts = r.int(0, 2);
  if (r.chance(0.5)) pol.maxChunkRepairs = r.int(0, 3);
  if (r.chance(0.3)) pol.adaptiveRequestSize = r.chance(0.6);
  if (r.chance(0.4)) pol.minRequestSize = r.pick([16 * KiB, 64 * KiB, 128 * KiB]);
  if (r.chance(0.3)) pol.requestSizeShrink = r.int(2, 8);
  if (r.chance(0.3)) pol.requestSizeGrowAfter = r.int(1, 5);
  if (r.chance(0.3)) pol.adaptiveConnections = r.chance(0.6);
  if (r.chance(0.5)) pol.checkpointInterval = r.pick([20, 100, 250, 1000]);
  if (r.chance(0.3)) pol.checkQuota = r.chance(0.5);
  if (r.chance(0.3)) pol.preallocate = r.chance(0.5);
  if (r.chance(0.5)) pol.progressInterval = r.pick([16, 50, 100, 300]);
  if (r.chance(0.15)) pol.fetchOptions = r.pick([{ priority: 'low' }, { priority: 'high' }, { referrerPolicy: 'no-referrer' }, { credentials: 'omit' }]);

  // ---- personality (shared by all jobs of the run) -----------------------
  const P = {};
  P.ranges = r.weighted([[85, 'honor'], [15, 'ignore']]);
  P.acceptRanges = r.weighted([[70, 'bytes'], [20, 'omit'], [10, 'none']]);
  P.etag = r.weighted([[40, 'strong'], [15, 'weak'], [20, 'none'], [8, 'constant'], [7, 'gzipSuffix'], [10, 'perRequest']]);
  P.lastModified = r.weighted([[60, 'fixed'], [20, 'none'], [10, 'constant'], [10, 'perRequest']]);
  P.clMode = r.weighted([[75, 'normal'], [12, 'chunked'], [13, 'chunked200']]);
  P.encoding = r.weighted([[70, 'identity'], [10, 'gzipNeg'], [5, 'brNeg'], [8, 'gzipAlways'], [7, 'opaque']]);
  P.crTotal = r.weighted([[92, 'size'], [8, 'star']]);
  P.rangeAdjust = r.weighted([[86, 'exact'], [7, 'expand'], [7, 'shrink']]);
  P.shrinkCap = r.pick([128 * KiB, 256 * KiB, 1 * MiB]); // 'shrink': server caps each range response
  P.ifRange = r.weighted([[80, 'honor'], [20, 'ignore']]);
  P.emptyRange = r.pick(['416', '200']);
  P.redirect = r.weighted([[75, 'none'], [8, '302'], [5, '307'], [4, '301'], [8, 'cross302']]);
  P.host = r.weighted([[78, 'same'], [22, 'cross']]);
  P.cors = P.host === 'cross' || P.redirect === 'cross302' ? r.weighted([[60, 'full'], [32, 'noexpose'], [8, 'none']]) : 'full';
  P.throttle = r.chance(0.25) ? r.pick([2, 4, 8, 16, 32]) * MiB : null;
  P.maxConcurrent = r.chance(0.1) ? r.int(1, 3) : null;
  P.cacheControl = r.pick(['no-cache', 'public, max-age=600', 'private', null]);
  P.disposition = r.chance(0.25) ? `attachment; filename="cd-${hex(seed).slice(0, 5)}.bin"` : null;
  P.head = r.weighted([[80, 'ok'], [8, '405'], [7, '403'], [5, 'lie']]);
  P.gone = mode === 'hostile' && r.chance(0.07) ? { at: r.range(0.1, 0.8) } : null;

  // In recoverable runs, tame the personality to what the contract says must still finish.
  const whole = pol.whenNotResumable === 'download-whole';
  if (mode === 'recoverable') {
    if (P.cors === 'none') P.cors = 'full';
    if (P.etag === 'perRequest') P.etag = 'strong';
    if (P.lastModified === 'perRequest') P.lastModified = 'fixed';
    if (P.head === 'lie' || P.head === '403' || P.head === '405') P.head = 'ok';
    P.gone = null;
    if (!whole) {
      P.ranges = 'honor'; P.crTotal = 'size'; P.rangeAdjust = 'exact';
      if (P.acceptRanges === 'none') P.acceptRanges = 'bytes';
      if (P.encoding !== 'identity' && !(P.encoding === 'opaque')) P.encoding = 'identity';
      if (P.cors === 'noexpose') P.cors = 'full';
    }
    if (P.encoding === 'gzipAlways' && !((pol.plainRequestAfter === undefined ? 2 : pol.plainRequestAfter) >= 1)) pol.plainRequestAfter = 2;
    // the 429 limiter and Retry-After need retryable 429
    if (pol.retryStatuses && !(pol.retryStatuses.includes(429) && (pol.retryStatuses.includes('5xx') || pol.retryStatuses.includes(503)))) pol.retryStatuses = ['5xx', 408, 425, 429];
  }
  if (P.encoding === 'opaque' && r.chance(0.6)) pol.opaqueEncodings = ['x-fuzz-opaque'];
  if (mode === 'recoverable' && P.encoding === 'opaque' && !whole) pol.opaqueEncodings = ['x-fuzz-opaque'];
  // rangeAdjust with an unreadable Content-Range would make a blind library write misaligned
  // data; that combination is excluded to keep the oracle unambiguous.
  if (P.cors === 'noexpose' && (P.host === 'cross' || P.redirect === 'cross302')) P.rangeAdjust = 'exact';

  // ---- jobs ----------------------------------------------------------------
  const nJobs = over.jobs || r.weighted([[72, 1], [20, 2], [8, 3]]);
  const jobs = [];
  for (let j = 0; j < nJobs; j++) jobs.push(genJob(r.fork('job', j), sc, j, effChunk, pol, P, mode, over));

  // ---- split policy options between manager and spec.options ---------------
  const specOpt = {};
  for (const k of Object.keys(pol)) {
    if (r.chance(0.25)) specOpt[k] = pol[k]; else o[k] = pol[k];
  }
  for (const jb of jobs) {
    if (Object.keys(specOpt).length) jb.spec.options = { ...(jb.spec.options || {}), ...specOpt };
    if (r.chance(0.15)) jb.spec.options = { ...(jb.spec.options || {}), maxConnections: r.int(1, 4) };
    if (r.chance(0.1)) jb.spec.options = { ...(jb.spec.options || {}), chunkSize: pickChunkSize(r) };
  }
  sc.options = o;
  sc.policy = pol; // effective policy (for the oracle)
  sc.personality = P;
  sc.jobs = jobs;

  // ---- actions ------------------------------------------------------------
  sc.actions = over.noActions ? [] : genActions(r.fork('actions'), sc);
  // Local transfers are very fast; with client actions, slow the server down so the download
  // spans a few seconds and the actions land mid-transfer.
  if (sc.actions.length) {
    const biggest = Math.max(...jobs.map((j) => j.size));
    const want = Math.min(64 * MiB, Math.max(256 * KiB, Math.floor(biggest / r.range(2.5, 7))));
    if (!P.throttle || P.throttle > want) P.throttle = want;
  }
  if (sc.actions.some((a) => a.type === 'secondTab')) { o.crossTabLock = true; }
  else if (r.chance(0.15)) o.crossTabLock = r.chance(0.5);

  // ---- invalid-option probe (contract: TypeError synchronously) -------------
  sc.invalidProbe = r.chance(0.2) ? r.pick([
    { where: 'manager', opt: { connections: -1 } },
    { where: 'manager', opt: { connections: 'four' } },
    { where: 'manager', opt: { chunkSize: -5 } },
    { where: 'manager', opt: { storage: 'floppy' } },
    { where: 'manager', opt: { scheduling: 'random' } },
    { where: 'manager', opt: { whenNotResumable: 'sometimes' } },
    { where: 'manager', opt: { maxRetries: -1 } },
    { where: 'manager', opt: { stallTimeout: 'soon' } },
    { where: 'spec', opt: { notARealOption: 1 } },
    { where: 'spec', opt: { whenNotResumable: 'sometimes' } },
    { where: 'spec', opt: { maxRetries: -3 } },
  ]) : null;

  if (over.inject) applyInject(sc, over.inject);
  return sc;
}

function genJob(r, sc, j, effChunk, pol, P, mode, over) {
  const key = 'j' + j;
  const size = over.size !== undefined ? over.size : pickSize(r, effChunk);
  const jb = { key, size, idx: j };
  jb.explicitId = r.chance(0.8);
  jb.id = jb.explicitId ? `fz-${sc.seed}-${j}` : undefined;
  jb.name = r.pick(['data.bin', 'model%20v2.bin', 'file', 'archive.tar.gz', 'weights.safetensors']);
  jb.urlVariant = P.redirect !== 'none' ? 'rd' : 'a';

  // versions & change
  const versions = [{ size, keyParts: [sc.seed, key, 'v0'], patches: [], idx: 0 }];
  jb.change = null;
  if (r.chance(mode === 'recoverable' ? 0.15 : 0.3) && size > 0) {
    const count = r.weighted([[80, 1], [20, 2]]);
    const at = [];
    for (let i = 0; i < count; i++) {
      const prev = versions[versions.length - 1];
      const kind = r.weighted([[40, 'patch'], [30, 'resize'], [30, 'new']]);
      let nv;
      if (kind === 'patch') {
        const patches = [];
        const n = r.int(1, 6);
        for (let k = 0; k < n; k++) patches.push({ off: r.int(0, Math.max(0, prev.size - 1)), xor: r.int(1, 255) });
        nv = { size: prev.size, keyParts: prev.keyParts, patches: prev.patches.concat(patches), idx: i + 1, kind };
      } else if (kind === 'resize') {
        const ns = Math.max(1, prev.size + r.pick([-1, 1, -4096, 4096, r.int(-prev.size + 1, prev.size)]));
        nv = { size: ns, keyParts: prev.keyParts, patches: prev.patches.filter((p) => p.off < ns), idx: i + 1, kind };
      } else {
        nv = { size: prev.size, keyParts: [sc.seed, key, 'v' + (i + 1)], patches: [], idx: i + 1, kind };
      }
      versions.push(nv);
      at.push(r.range(0.1, 0.9) * size);
    }
    jb.change = { at: at.sort((a, b) => a - b).map(Math.floor), kinds: versions.slice(1).map((v) => v.kind) };
  }
  jb.versions = versions;

  // spec
  const spec = {};
  const truth = { sizeWrong: false, shaWrong: false, chunksWrong: false };
  if (r.chance(0.4)) { spec.size = size; if (mode === 'hostile' && r.chance(0.2)) { spec.size = size + r.pick([1, -1, 4096, 1000000]); if (spec.size < 0) spec.size = size + 1; truth.sizeWrong = true; } }
  if (r.chance(0.3)) { spec.sha256 = 'pending'; if (mode === 'hostile' && r.chance(0.2)) truth.shaWrong = true; }
  if (r.chance(0.25)) {
    spec.chunks = { size: r.pick([64 * KiB, 256 * KiB, 1 * MiB, 3 * MiB + 1, effChunk, 8 * MiB]), sha256: 'pending' };
    if (mode === 'hostile' && r.chance(0.2) && size > 0) truth.chunksWrong = true;
  }
  if (r.chance(0.15)) spec.headers = { 'X-Fuzz-Token': 'tok-' + hex(sc.seed, key).slice(0, 8) };
  if (r.chance(0.2)) spec.fileName = `named-${j}.bin`;
  jb.spec = spec;
  jb.truth = truth;
  const hasHash = !!(spec.sha256 || spec.chunks);
  const hashOk = hasHash && !truth.shaWrong && !truth.chunksWrong;

  // per-request faults
  const faults = [];
  const chaos = over.calm ? 0 : r.weighted([[22, 0], [45, 1], [33, 2]]);
  if (chaos > 0) {
    const nKinds = chaos === 1 ? r.int(1, 2) : r.int(2, 5);
    let menu = Object.keys(FAULTS);
    menu = menu.filter((k) => {
      const f = FAULTS[k];
      if (f.needsHash && !hashOk) return false;
      if (f.needsHashOrSize && !(hashOk || (spec.size !== undefined && !truth.sizeWrong))) return false;
      if (mode === 'recoverable') {
        if (f.cls === 'hostile') return false;
        if (f.cls === 'whole' && pol.whenNotResumable !== 'download-whole') return false;
      }
      return true;
    });
    const picked = r.shuffle(menu).slice(0, nKinds);
    for (const kind of picked) {
      const f = FAULTS[kind];
      let p = chaos === 1 ? r.range(0.02, 0.08) : r.range(0.04, 0.18);
      if (mode === 'recoverable' && (f.noProgress || f.net || f.status)) p = Math.min(p, 0.07);
      const fx = { kind, p };
      if (kind === 'status5xx') fx.codes = r.pick([[500], [502, 503, 504], [500, 502, 503, 504, 408]]);
      if (kind === 'status429' || kind === 'status503ra') fx.retryAfter = r.pick([null, '0', '1', 'date']);
      if (kind === 'status4xx') fx.codes = r.pick([[404], [403], [410], [404, 403]]);
      if (kind === 'trickle') fx.rate = r.pick([256, 512, 1024]) * KiB;
      faults.push(fx);
    }
  }
  if (mode === 'recoverable') {
    const netP = faults.filter((f) => FAULTS[f.kind].net || FAULTS[f.kind].status || FAULTS[f.kind].noProgress).reduce((s, f) => s + f.p, 0);
    if (netP > 0.14) for (const f of faults) if (FAULTS[f.kind].net || FAULTS[f.kind].status || FAULTS[f.kind].noProgress) f.p *= 0.14 / netP;
  }
  jb.faults = faults;
  return jb;
}

function genActions(r, sc) {
  const acts = [];
  const n = r.weighted([[35, 0], [35, 1], [20, 2], [10, 3]]);
  const types = [
    [20, 'pause'], [14, 'reload'], [9, 'closeReopen'], [10, 'offline'], [7, 'destroyRecreate'],
    [8, 'newUrl'], [7, 'cancel'], [4, 'remove'], [10, 'secondTab'], [6, 'doubleStart'],
  ];
  for (let i = 0; i < n; i++) {
    const type = r.weighted(types);
    const job = r.int(0, sc.jobs.length - 1);
    const jb = sc.jobs[job];
    if ((type === 'newUrl' || type === 'remove') && !jb.explicitId) continue;
    if (type === 'secondTab' && acts.some((a) => a.type === 'secondTab')) continue;
    if ((type === 'cancel' || type === 'remove') && acts.some((a) => a.type === 'cancel' || a.type === 'remove')) continue;
    const a = { type, job };
    a.trigger = r.chance(0.75) ? { progress: r.range(0.03, 0.85) } : { time: r.int(0, 1500) };
    if (type === 'pause') { a.ms = r.int(50, 1500); a.via = r.pick(['resume', 'start']); }
    if (type === 'offline') a.ms = r.int(200, 2500);
    if (type === 'cancel' || type === 'remove') a.readd = r.chance(0.6);
    if (type === 'secondTab' && r.chance(0.3)) a.trigger = { time: 0 };
    acts.push(a);
  }
  // keep cancel/remove last so later actions still have something to act on
  acts.sort((a, b) => (['cancel', 'remove'].includes(a.type) ? 1 : 0) - (['cancel', 'remove'].includes(b.type) ? 1 : 0));
  return acts;
}

// Self-test: force a fault the oracle must catch.
function applyInject(sc, inject) {
  for (const jb of sc.jobs) {
    if (inject === 'corrupt') {
      jb.faults = [{ kind: 'corrupt', p: 0.5 }];
      delete jb.spec.sha256; delete jb.spec.chunks; jb.truth.shaWrong = jb.truth.chunksWrong = false;
      if (jb.size < 4096) jb.size = jb.versions[0].size = 3 * MiB + 5;
      if (jb.spec.size !== undefined) jb.spec.size = jb.size;
      jb.truth.sizeWrong = false;
      jb.change = null; jb.versions = jb.versions.slice(0, 1);
    } else if (inject === 'crLie') {
      jb.faults = [{ kind: 'crLie', p: 0.5 }];
      delete jb.spec.sha256; delete jb.spec.chunks;
      if (jb.size < 4096) jb.size = jb.versions[0].size = 3 * MiB + 5;
      if (jb.spec.size !== undefined) jb.spec.size = jb.size;
      jb.truth.sizeWrong = jb.truth.shaWrong = jb.truth.chunksWrong = false;
      jb.change = null; jb.versions = jb.versions.slice(0, 1);
      Object.assign(sc.personality, { ranges: 'honor', acceptRanges: 'bytes', encoding: 'identity', crTotal: 'size', rangeAdjust: 'exact', etag: 'strong', lastModified: 'fixed', host: 'same', redirect: 'none', cors: 'full', head: 'ok', gone: null });
      sc.options.chunkSize = 256 * KiB;
      if (jb.spec.options) delete jb.spec.options.chunkSize;
    }
  }
  sc.injected = inject;
}

// Minimization knobs for a failing seed (run.js --override JSON).
//   noHash, noSize, noFaults, noActions, onlyJob: n, faults: [...], personality: {...},
//   options: {...} (manager options), policy: {...} (policy options, applied to the manager), size: n
function applyOverride(sc, ov) {
  if (ov.onlyJob !== undefined) {
    const n = ov.onlyJob;
    sc.jobs = [sc.jobs[n]]; sc.jobs[0].key = 'j0'; sc.jobs[0].idx = 0;
    sc.actions = sc.actions.filter((a) => a.job === n).map((a) => ({ ...a, job: 0 }));
  }
  for (const j of sc.jobs) {
    if (ov.noHash) { delete j.spec.sha256; delete j.spec.chunks; j.truth.shaWrong = j.truth.chunksWrong = false; }
    if (ov.noSize) { delete j.spec.size; j.truth.sizeWrong = false; }
    if (ov.noFaults) j.faults = [];
    if (ov.faults) j.faults = ov.faults;
    if (ov.size !== undefined) { j.size = ov.size; j.versions = [{ ...j.versions[0], size: ov.size }]; j.change = null; if (j.spec.size !== undefined) j.spec.size = ov.size; }
  }
  if (ov.noActions) sc.actions = [];
  if (ov.personality) Object.assign(sc.personality, ov.personality);
  if (ov.options) Object.assign(sc.options, ov.options);
  if (ov.policy) { Object.assign(sc.options, ov.policy); Object.assign(sc.policy, ov.policy); }
  sc.override = ov;
  return sc;
}

// ---------------------------------------------------------------------------
// Materialize: build Version objects and fill hashes into the spec.
function materialize(sc) {
  for (const jb of sc.jobs) {
    jb.V = jb.versions.map((d, i) => new Version({ size: d.size, keyParts: d.keyParts, patches: d.patches, idx: i, tag: hex(sc.seed, jb.key, 'tag', i).slice(0, 16) }));
    const v0 = jb.V[0];
    const cs = jb.spec.chunks ? [jb.spec.chunks.size] : [];
    const h = hashes(v0, cs);
    if (jb.spec.sha256) jb.spec.sha256 = jb.truth.shaWrong ? hex('wrong', sc.seed, jb.key) : h.sha256;
    if (jb.spec.chunks) {
      const list = h.chunks[jb.spec.chunks.size].slice();
      if (jb.truth.chunksWrong && list.length) { const i = Math.floor(list.length / 2); list[i] = hex('wrongchunk', i); }
      jb.spec.chunks = { size: jb.spec.chunks.size, sha256: list };
    }
    jb.versionHashes = jb.V.map((v) => hashes(v, []).sha256);
  }
  return sc;
}

// ---------------------------------------------------------------------------
// Assessment: is the job's scenario recoverable (must reach done) and which error codes are
// plausible from the scenario alone. The oracle adds runtime evidence on top.
function assess(sc, jb) {
  const pol = { ...sc.policy, ...(jb.spec.options || {}) };
  const P = sc.personality;
  const whole = pol.whenNotResumable !== 'error';
  const hostile = [];
  const why = (s) => hostile.push(s);
  const fk = jb.faults.map((f) => f.kind);
  const cross = P.host === 'cross' || P.redirect === 'cross302';
  const hasHash = !!(jb.spec.sha256 || jb.spec.chunks);
  const compareETag = pol.compareETag !== false;
  const compareLM = pol.compareLastModified !== false;

  if (P.cors === 'none' && cross) why('cross-origin without CORS');
  if (P.etag === 'perRequest' && compareETag) why('ETag changes on every response');
  if (P.lastModified === 'perRequest' && compareLM) why('Last-Modified changes on every response');
  if (P.etag === 'gzipSuffix' && compareETag && P.encoding !== 'identity' && P.encoding !== 'opaque') why('ETag differs between compressed and identity responses');
  if (P.head !== 'ok') why('HEAD ' + P.head);
  if (P.gone) why('file disappears (404) mid-download');
  if (!whole) {
    if (P.ranges === 'ignore') why('ranges ignored + whenNotResumable=error');
    if (P.encoding !== 'identity' && !(P.encoding === 'opaque' && (pol.opaqueEncodings || []).includes('x-fuzz-opaque'))) why(`encoding ${P.encoding} + whenNotResumable=error`);
    if (P.crTotal === 'star') why('Content-Range total * + whenNotResumable=error');
    if (P.rangeAdjust !== 'exact') why(`range ${P.rangeAdjust} + whenNotResumable=error`);
    if (P.acceptRanges === 'none') why('Accept-Ranges: none + whenNotResumable=error');
    if (cross && P.cors === 'noexpose') why('hidden Content-Range + whenNotResumable=error');
    if (jb.size === 0) why('empty file + whenNotResumable=error');
  }
  if (P.encoding === 'gzipAlways' && !((pol.plainRequestAfter === undefined ? 2 : pol.plainRequestAfter) >= 1)) why('compressed range responses with plainRequestAfter=0');
  for (const f of jb.faults) {
    const d = FAULTS[f.kind];
    if (d.cls === 'hostile') why('fault ' + f.kind);
    if (d.cls === 'whole' && !whole) why(`fault ${f.kind} + whenNotResumable=error`);
    if (d.status) {
      const codes = f.kind === 'status5xx' ? f.codes : f.kind === 'status429' ? [429] : f.kind === 'status503ra' ? [503] : f.codes;
      if (!codes.every((c) => statusRetryable(c, pol.retryStatuses))) why(`fault ${f.kind} not in retryStatuses`);
    }
  }
  const netP = jb.faults.filter((f) => FAULTS[f.kind].net || FAULTS[f.kind].status || FAULTS[f.kind].noProgress).reduce((s, f) => s + f.p, 0);
  if (netP > 0.15 || (netP > 0 && pol.maxRetries < 6)) why(`network/status fault rate ${netP.toFixed(2)} with maxRetries=${pol.maxRetries}`);
  if (P.maxConcurrent && (!statusRetryable(429, pol.retryStatuses) || pol.maxRetries < 6)) why('connection limit (429) not retryable enough');
  if (jb.truth.sizeWrong) why('wrong spec.size');
  if (jb.truth.shaWrong) why('wrong spec.sha256');
  if (jb.truth.chunksWrong) why('wrong spec.chunks');
  // file changes
  const changeDetectable = changeIsDetectable(sc, jb, pol);
  if (jb.change) {
    if (hasHash) why('file changes while a hash of the old version is given');
    if (jb.spec.size !== undefined && jb.V.some((v) => v.size !== jb.spec.size)) why('file changes size while spec.size is given');
    if (changeDetectable && pol.maxFileChanges < jb.change.at.length) why(`file changes ${jb.change.at.length}x with maxFileChanges=${pol.maxFileChanges}`);
  }
  for (const a of sc.actions) {
    if (a.type === 'offline' && pol.waitForOnline === false) why('offline with waitForOnline=false');
  }
  return { recoverable: hostile.length === 0, hostile, changeDetectable, pol };
}

function statusRetryable(code, list) {
  list = list || ['5xx', 408, 425, 429];
  return list.some((x) => x === code || (x === '5xx' && code >= 500 && code <= 599) || (x === '4xx' && code >= 400 && code <= 499));
}

// Could a correct library notice the change (guarantee 3: ETag / Last-Modified / size)?
function changeIsDetectable(sc, jb, pol) {
  if (!jb.change) return true;
  const P = sc.personality;
  const compareETag = pol.compareETag !== false;
  const compareLM = pol.compareLastModified !== false;
  if (jb.V.some((v) => v.size !== jb.V[0].size)) return true;
  const etagVaries = ['strong', 'weak', 'gzipSuffix', 'perRequest'].includes(P.etag);
  if (compareETag && etagVaries) return true;
  const hasEtags = P.etag !== 'none';
  // Last-Modified is only consulted when there are no ETags (API.md), so only count it then.
  if (compareLM && !hasEtags && ['fixed', 'perRequest'].includes(P.lastModified)) return true;
  return false;
}

module.exports = { generate, applyOverride, materialize, assess, FAULTS, statusRetryable, changeIsDetectable };
