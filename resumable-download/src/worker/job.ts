// One download job, running inside the worker.
import { createSHA256 } from 'hash-wasm';
import type { DownloadSpec, ErrorCode, JobState, JobStatus, ResolvedOptions } from '../types';
import { DownloadError, jobPolicy } from '../types';
import { deleteMeta, getMeta, metaKey, putMeta, type Meta } from './db';
import {
  BadRangeError,
  FileChangedError,
  HttpStatusError,
  RangeUnusableError,
  Req,
  SizeMismatchError,
  StallError,
  TruncatedError,
  contentLength,
  discard,
  etagCore,
  fileNameFrom,
  isEncoded,
  isStrongEtag,
  parseContentRange,
  pump,
  retryAfterMs,
  statusMatches,
} from './http';
import { IdbStore, OpfsStore, opfsSupported, type DataStore } from './store';
import { FairPool, childController, errMessage, sha256Hex, sleep } from './util';

export interface Engine {
  options: ResolvedOptions;
  pool: FairPool;
  emit(state: JobState): void;
  broadcast(state: JobState): void;
  /** The page's navigator.onLine, forwarded by the page; undefined until known. */
  pageOnline?: boolean;
}

/** Abort reasons for user actions. */
class Stop {
  constructor(readonly why: 'pause' | 'cancel' | 'shutdown') {}
}
/** Verification found bad chunks that were reset; download them again. */
class RepairNeeded extends Error {}
/** Whole-file hash mismatch without chunk hashes: start over once. */
class IntegrityRestart extends Error {}

const ACTIVE: JobStatus[] = ['queued', 'downloading', 'verifying'];

export class JobRunner {
  state: JobState;
  /** The manager's options with this job's spec.options applied. */
  private p: ReturnType<typeof jobPolicy>;
  private store: DataStore | null = null;
  private running: Promise<void> | null = null;
  private ac: AbortController | null = null;
  private lastEmit = 0;
  private emitTimer: ReturnType<typeof setTimeout> | undefined;
  // failure accounting
  private failStreak = 0;
  private hardStreak = 0;
  private failWindowUntil = 0;
  private lastFailure: unknown = null;
  private rangeTrouble = 0;
  private corrupt = new Map<number, number>();
  private allowedConns: number;
  private successesSinceCut = 0;
  /** Bytes asked for per request. Shrinks when connections keep getting cut, grows back on success. */
  private reqSize: number;
  private fullRequests = 0;
  /** Consecutive probe attempts that failed before any response arrived. */
  private probeNetFails = 0;
  /** Final URL after a redirect, used for later requests of this run (reuseRedirectTarget). */
  private target: string | null = null;
  /** Length at which the last whole-file body ended cleanly but short of spec.size. */
  private cleanEndAt: number | null = null;
  // speed
  private liveBytes = 0;
  private speedMark = { t: 0, bytes: 0 };
  private speedTimer: ReturnType<typeof setInterval> | undefined;
  // checkpointing
  private cpTimer: ReturnType<typeof setInterval> | undefined;
  private cpChain: Promise<void> = Promise.resolve();

  private constructor(
    private engine: Engine,
    public meta: Meta,
  ) {
    this.p = jobPolicy(engine.options, meta.spec.options);
    this.allowedConns = this.p.maxConnections;
    this.reqSize = meta.chunkSize;
    this.state = this.snapshot(meta.status);
  }

  // ---------------------------------------------------------------- lifecycle

  static async load(engine: Engine, spec: DownloadSpec & { id: string }): Promise<JobRunner> {
    const { namespace: ns } = engine.options;
    const key = metaKey(ns, spec.id);
    let meta = await getMeta(key);
    if (meta && !sameFile(meta, spec)) {
      await JobRunner.dropData(meta);
      meta = undefined;
    }
    if (!meta) meta = await JobRunner.freshMeta(engine, spec);
    else {
      meta.url = spec.url;
      meta.spec = pickSpec(spec);
      // A page that was closed mid-download left an "active" status behind.
      if (ACTIVE.includes(meta.status)) meta.status = 'paused';
    }
    await putMeta(meta);
    return new JobRunner(engine, meta);
  }

  private static async freshMeta(engine: Engine, spec: DownloadSpec & { id: string }): Promise<Meta> {
    const { namespace: ns, storage, chunkSize } = engine.options;
    const kind = storage === 'auto' ? (opfsSupported() ? 'opfs' : 'idb') : storage;
    return {
      key: metaKey(ns, spec.id),
      ns,
      id: spec.id,
      url: spec.url,
      spec: pickSpec(spec),
      fileKey: (await sha256Hex(`${ns}\u0000${spec.id}\u0000${Date.now()}\u0000${Math.random()}`)).slice(0, 32),
      storage: kind,
      status: 'idle',
      error: null,
      total: null,
      resumable: null,
      rangeHeaderHidden: false,
      etag: null,
      lastModified: null,
      etagUnreliable: false,
      contentType: null,
      fileName: spec.fileName ?? null,
      chunkSize: spec.chunks?.size ?? spec.options?.chunkSize ?? chunkSize,
      filled: [],
      verified: [],
      received: 0,
      resets: 0,
      integrityResets: 0,
      createdAt: Date.now(),
    };
  }

  private static makeStore(meta: Meta): DataStore {
    return meta.storage === 'opfs' ? new OpfsStore(meta.fileKey) : new IdbStore(meta.fileKey, meta.chunkSize);
  }

  private static async dropData(meta: Meta) {
    try {
      await JobRunner.makeStore(meta).destroy();
    } catch {}
  }

  /** Called when dm.add() is repeated: a new URL keeps progress; a different file resets. */
  async update(spec: DownloadSpec & { id: string }) {
    if (!sameFile(this.meta, spec)) {
      if (this.running) await this.stop('cancel');
      await JobRunner.dropData(this.meta);
      this.meta = await JobRunner.freshMeta(this.engine, spec);
      await putMeta(this.meta);
      this.setStatus('idle');
      return;
    }
    this.meta.spec = pickSpec(spec);
    this.p = jobPolicy(this.engine.options, this.meta.spec.options);
    if (spec.url !== this.meta.url || spec.headers !== undefined || spec.options !== undefined) {
      if (spec.url !== this.meta.url) this.target = null;
      this.meta.url = spec.url;
      if (!this.running) await putMeta(this.meta);
      this.state = { ...this.state, url: spec.url };
      this.emitNow();
    }
  }

  start() {
    if (this.running) return;
    if (this.meta.status === 'done') {
      this.emitNow();
      return;
    }
    this.running = this.run().finally(() => {
      this.running = null;
    });
  }

  async pause() {
    if (this.running) await this.stop('pause');
    else if (this.meta.status !== 'done' && this.meta.status !== 'canceled') {
      this.meta.status = 'paused';
      await putMeta(this.meta);
      this.setStatus('paused');
    }
  }

  async shutdown() {
    if (this.running) await this.stop('shutdown');
  }

  async cancel() {
    if (this.running) await this.stop('cancel');
    await this.withLockIfFree(async () => {
      await JobRunner.dropData(this.meta);
      await deleteMeta(this.meta.key);
    });
    const fresh = await JobRunner.freshMeta(this.engine, { ...this.meta.spec, url: this.meta.url, id: this.meta.id });
    fresh.status = 'canceled';
    this.meta = fresh;
    this.setStatus('canceled', { code: 'CANCELED', message: 'canceled' });
  }

  async getFile(): Promise<File> {
    if (this.meta.status !== 'done' || this.meta.total == null) throw new DownloadError('NOT_DONE', 'download is not finished');
    const store = JobRunner.makeStore(this.meta);
    try {
      await store.open();
      return await store.file(this.meta.fileName ?? 'download', this.meta.contentType ?? '', this.meta.total);
    } catch (e) {
      throw new DownloadError('STORAGE', `stored file unavailable: ${errMessage(e)}`);
    } finally {
      if (store.kind === 'opfs') await store.close().catch(() => {});
    }
  }

  private async stop(why: Stop['why']) {
    this.ac?.abort(new Stop(why));
    await this.running?.catch(() => {});
  }

  // ---------------------------------------------------------------- run

  private async run() {
    const ac = (this.ac = new AbortController());
    const signal = ac.signal;
    this.resetCounters();
    this.setStatus('queued');
    try {
      await this.withLock(signal, async () => {
        await this.reloadMeta();
        if (this.meta.status === 'done') {
          this.setStatus('done');
          return;
        }
        this.store = JobRunner.makeStore(this.meta);
        await this.openStore();
        this.startTimers();
        await this.download(signal);
        await this.finish();
      });
    } catch (e) {
      await this.stopTimers();
      if (e instanceof Stop || (signal.aborted && signal.reason instanceof Stop)) {
        const why = (e instanceof Stop ? e : (signal.reason as Stop)).why;
        await this.checkpoint().catch(() => {});
        if (why !== 'cancel') {
          this.meta.status = 'paused';
          await putMeta(this.meta).catch(() => {});
          this.setStatus('paused');
        }
      } else {
        // A storage failure aborts the run with its own reason; report that, not the AbortError.
        const err = toDownloadError(signal.aborted && signal.reason instanceof DownloadError ? signal.reason : e);
        await this.checkpoint().catch(() => {});
        this.meta.status = 'error';
        this.meta.error = { code: err.code, message: err.message };
        await putMeta(this.meta).catch(() => {});
        this.setStatus('error', this.meta.error);
      }
    } finally {
      await this.stopTimers();
      await this.store?.close().catch(() => {});
      this.store = null;
      this.ac = null;
    }
  }

  private async openStore() {
    try {
      await this.store!.open();
    } catch (e) {
      // OPFS can be present but unusable (e.g. private browsing). Fall back if nothing is stored yet.
      const nothingStored = this.bytesDurable() === 0;
      if (this.meta.storage === 'opfs' && this.engine.options.storage === 'auto' && nothingStored) {
        this.meta.storage = 'idb';
        this.store = JobRunner.makeStore(this.meta);
        await this.store.open();
      } else throw storageError(e);
    }
  }

  private async withLock(signal: AbortSignal, fn: () => Promise<void>) {
    const locks = (navigator as any).locks as LockManager | undefined;
    if (!locks || !this.engine.options.crossTabLock) return fn();
    const name = `resumable-download:${this.meta.key}`;
    const got = await locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) return false;
      await fn();
      return true;
    });
    if (got) return;
    // Another tab is downloading this id: stay queued until it lets go.
    await locks.request(name, { signal }, async () => {
      await fn();
    });
  }

  private async withLockIfFree(fn: () => Promise<void>) {
    const locks = (navigator as any).locks as LockManager | undefined;
    if (!locks) return fn();
    await locks.request(`resumable-download:${this.meta.key}`, { ifAvailable: true }, async (lock) => {
      if (lock) await fn();
    });
  }

  private async reloadMeta() {
    const m = await getMeta(this.meta.key);
    if (m) {
      // Keep this page's URL/headers (may be a refreshed signed URL).
      m.url = this.meta.url;
      m.spec = this.meta.spec;
      if (m.status !== 'done') m.status = 'downloading';
      this.meta = m;
    }
    this.p = jobPolicy(this.engine.options, this.meta.spec.options);
    this.meta.error = null;
    this.state = this.snapshot(this.state.status);
  }

  private async download(signal: AbortSignal) {
    for (;;) {
      try {
        let first: { res: Response; req: Req; release: () => void } | null = null;
        // Probe when range support is unknown, or ranges work but the size is unknown. Once ranges
        // proved unusable (resumable === false), download whole without probing again: a server
        // can answer the first range correctly and later ones wrongly.
        if (this.meta.resumable === null || (this.meta.resumable && this.meta.total === null)) first = await this.probe(signal);
        if (this.meta.total === 0) return;
        if (this.meta.resumable) await this.rangeDownload(signal);
        else await this.wholeDownload(signal, first);
        await this.verify(signal);
        return;
      } catch (e) {
        if (signal.aborted) throw signal.reason;
        if (e instanceof RepairNeeded) continue;
        if (this.readFailedOffline(e)) {
          // Verification could not read stored data while offline: wait (or, with waitForOnline
          // off, count it as a failed attempt), then verify again.
          await this.handleFailure(e, signal, true);
          continue;
        }
        if (e instanceof FileChangedError || e instanceof IntegrityRestart) {
          if (e instanceof FileChangedError && ++this.meta.resets > this.p.maxFileChanges)
            throw new DownloadError('FILE_CHANGED', 'the file kept changing on the server during the download');
          await this.resetAll();
          continue;
        }
        if (e instanceof RangeUnusableError) {
          this.notResumable(e.message);
          await this.resetAll();
          this.meta.resumable = false;
          continue;
        }
        throw e;
      }
    }
  }

  // ---------------------------------------------------------------- requests

  private async open(
    range: [number, number] | null,
    signal: AbortSignal,
  ): Promise<{ res: Response; req: Req; ifRange: string | null }> {
    await this.waitOnline(signal);
    const req = new Req(signal, this.p.stallTimeout);
    const headers = new Headers(this.meta.spec.headers ?? {});
    let ifRange: string | null = null;
    if (range) {
      headers.set('Range', `bytes=${range[0]}-${range[1]}`);
      if (this.p.sendIfRange && this.p.compareETag && isStrongEtag(this.meta.etag)) headers.set('If-Range', (ifRange = this.meta.etag));
    }
    const url = (this.p.reuseRedirectTarget && this.target) || this.meta.url;
    try {
      const res = await fetch(url, { ...this.p.fetchOptions, headers, signal: req.signal } as RequestInit);
      req.touch();
      if (url !== this.meta.url && [401, 403, 404, 410].includes(res.status)) {
        // The redirect target expired or went away: ask the original URL again.
        discard(res);
        req.dispose();
        this.target = null;
        return this.open(range, signal);
      }
      if (this.p.reuseRedirectTarget && res.redirected && res.url) this.target = res.url;
      return { res, req, ifRange };
    } catch (e) {
      req.dispose();
      throw req.cause(e);
    }
  }

  /**
   * WebKit (at least under Playwright's offline emulation) fails every Blob read while offline,
   * even of in-memory Blobs. Such a read failure is not a storage failure: retry once online.
   */
  private readFailedOffline(e: unknown): boolean {
    return this.offline() && e instanceof DOMException && e.name === 'NotReadableError';
  }

  /** Offline by the worker's own navigator.onLine or by the page's (which Firefox keeps accurate). */
  private offline(): boolean {
    return navigator.onLine === false || this.engine.pageOnline === false;
  }

  private async waitOnline(signal: AbortSignal) {
    if (!this.p.waitForOnline || !this.offline()) return;
    await new Promise<void>((resolve, reject) => {
      const on = () => {
        self.removeEventListener('online', on);
        signal.removeEventListener('abort', ab);
        resolve();
      };
      const ab = () => {
        self.removeEventListener('online', on);
        reject(signal.reason);
      };
      self.addEventListener('online', on);
      signal.addEventListener('abort', ab, { once: true });
      // onLine can be wrong; check again periodically.
      setTimeout(on, 5000);
    });
  }

  /** Throws for an error status. */
  private assertStatus(res: Response) {
    if (res.status === 200 || res.status === 206) return;
    discard(res);
    throw new HttpStatusError(res.status, retryAfterMs(res));
  }

  /**
   * Compares the response's validators with the stored ones. Throws FileChangedError on a change.
   * A different ETag always counts as a change (Last-Modified has 1 s resolution, so an equal
   * Last-Modified proves nothing). Last-Modified is only compared when there are no ETags.
   */
  private checkValidators(res: Response) {
    const m = this.meta;
    const et = res.headers.get('etag');
    const lm = res.headers.get('last-modified');
    if (this.p.compareETag && m.etag && et) {
      if (etagCore(m.etag) !== etagCore(et)) throw new FileChangedError(`ETag ${m.etag} -> ${et}`);
      return;
    }
    if (this.p.compareLastModified && m.lastModified && lm && lm !== m.lastModified) throw new FileChangedError(`Last-Modified ${m.lastModified} -> ${lm}`);
  }

  // ---------------------------------------------------------------- probe

  /**
   * First request: asks for the first chunk as a range. Learns size, validators and range support.
   * Returns a 200 response (ranges ignored) to be used as the whole-file download, else null.
   */
  private async probe(signal: AbortSignal): Promise<{ res: Response; req: Req; release: () => void } | null> {
    const m = this.meta;
    for (;;) {
      let release: (() => void) | null = null;
      try {
        release = await this.engine.pool.acquire(this.meta.key, signal);
        this.setStatus('downloading');
        const want = m.spec.size != null ? Math.min(this.reqSize, Math.max(1, m.spec.size)) : this.reqSize;
        // Range requests that keep failing before any response arrives can be a server that
        // compresses on the fly (Chromium rejects an encoded 206 outright). Try a plain request.
        const plain = this.p.plainRequestAfter > 0 && this.probeNetFails >= this.p.plainRequestAfter;
        let opened: { res: Response; req: Req };
        try {
          opened = await this.open(plain ? null : [0, want - 1], signal);
          this.probeNetFails = 0;
        } catch (e) {
          if (e instanceof TypeError) this.probeNetFails++;
          throw e;
        }
        const { res, req } = opened;
        if (plain && res.ok && res.status !== 206) {
          this.assertStatus(res);
          this.notResumable('byte-range requests fail but a request without Range works', res, req);
          m.fileName = m.spec.fileName ?? fileNameFrom(res, m.url);
          m.contentType = res.headers.get('content-type');
          this.learnValidators(res);
          m.resumable = false;
          const r = { res, req, release };
          release = null;
          return r;
        }
        if (res.status === 416) {
          const cr = parseContentRange(res.headers.get('content-range'));
          discard(res);
          req.dispose();
          if (cr?.total === 0 || (cr === null && m.spec.size === 0)) {
            if (m.spec.size != null && m.spec.size !== 0) throw new SizeMismatchError(0, m.spec.size);
            this.learnValidators(res);
            m.total = 0;
            m.resumable = true;
            m.fileName ??= fileNameFrom(res, m.url);
            await this.store!.setSize(0);
            return null;
          }
          throw new HttpStatusError(416, null);
        }
        this.assertStatus(res);
        m.fileName = m.spec.fileName ?? fileNameFrom(res, m.url);
        m.contentType = res.headers.get('content-type');
        this.learnValidators(res);

        if (res.status === 200 || this.encoded(res) || /multipart\/byteranges/i.test(res.headers.get('content-type') ?? '')) {
          this.notResumable(
            res.status === 200 ? 'the server ignores byte ranges' : this.encoded(res) ? `the response is ${res.headers.get('content-encoding')}-encoded` : 'multipart range response',
            res,
            req,
          );
          m.resumable = false;
          if (res.status === 200) {
            this.successesSinceCut++;
            const r = { res, req, release };
            release = null;
            return r; // reuse this body (and its connection slot) as the whole-file download
          }
          discard(res);
          req.dispose();
          return null;
        }

        // 206
        const cr = parseContentRange(res.headers.get('content-range'));
        let total: number;
        if (cr && cr.start === 0 && cr.total !== null) total = cr.total;
        else if (!cr && m.spec.size != null && this.p.allowHiddenContentRange) {
          // Content-Range unreadable (cross-origin without Access-Control-Expose-Headers).
          total = m.spec.size;
          m.rangeHeaderHidden = true;
        } else {
          discard(res);
          req.dispose();
          if (cr && cr.start !== 0) throw new BadRangeError(`asked for 0-, got ${cr.start}-`);
          this.notResumable('the file size is not readable from Content-Range');
          m.resumable = false; // no usable total: download the whole file
          return null;
        }
        if (m.spec.size != null && total !== m.spec.size) {
          discard(res);
          req.dispose();
          throw new SizeMismatchError(total, m.spec.size);
        }
        if (m.spec.chunks && m.spec.chunks.sha256.length !== Math.ceil(total / m.spec.chunks.size)) {
          discard(res);
          req.dispose();
          throw new DownloadError('INTEGRITY', `chunk list has ${m.spec.chunks.sha256.length} hashes, file needs ${Math.ceil(total / m.spec.chunks.size)}`);
        }
        m.total = total;
        m.resumable = true;
        const n = Math.ceil(total / m.chunkSize);
        m.filled = new Array(n).fill(0);
        m.verified = new Array(n).fill(false);
        await this.ensureSpace(total);
        this.state = this.snapshot('downloading');
        await this.consumeRange(0, 0, res, req, 0, cr ? cr.end + 1 : want);
        this.onSuccess();
        return null;
      } catch (e) {
        if (e instanceof DownloadError) throw e;
        await this.handleFailure(e, signal);
        // The first range was accepted before the failure: keep it and continue in range mode.
        if (m.resumable === true && m.total != null) return null;
      } finally {
        release?.();
      }
    }
  }

  private learnValidators(res: Response) {
    this.meta.etag = res.headers.get('etag');
    this.meta.lastModified = res.headers.get('last-modified');
    this.meta.etagUnreliable = false;
  }

  private async ensureSpace(total: number) {
    const store = this.store!;
    if (this.p.checkQuota && navigator.storage?.estimate) {
      try {
        const est = await navigator.storage.estimate();
        const have = this.bytesDurable();
        const need = total - have;
        if (est.quota != null && est.usage != null && need > est.quota - est.usage)
          throw new DownloadError('QUOTA', `needs ${need} more bytes, ${est.quota - est.usage} available`);
      } catch (e) {
        if (e instanceof DownloadError) throw e;
      }
    }
    try {
      if (store.kind === 'opfs' && this.p.preallocate) await store.setSize(total);
    } catch (e) {
      throw storageError(e);
    }
  }

  /** Byte ranges cannot be used. Continue with a whole-file download, or fail, as configured. */
  private notResumable(why: string, res?: Response, req?: Req) {
    if (this.p.whenNotResumable !== 'error') return;
    if (res) discard(res);
    req?.dispose();
    throw new DownloadError('NOT_RESUMABLE', `cannot resume: ${why}`);
  }

  private encoded(res: Response): boolean {
    return isEncoded(res, this.p.opaqueEncodings);
  }

  // ---------------------------------------------------------------- range mode

  private chunkBounds(i: number): [number, number] {
    const start = i * this.meta.chunkSize;
    return [start, Math.min(start + this.meta.chunkSize, this.meta.total!)];
  }

  private async rangeDownload(signal: AbortSignal) {
    const m = this.meta;
    const n = m.filled.length;
    // Drop bytes that were written but never recorded as durable (crash between write and checkpoint).
    for (let i = 0; i < n; i++) {
      const [s, e] = this.chunkBounds(i);
      if (m.filled[i] < e - s) await this.store!.trim(s, e, s + m.filled[i]);
    }
    const inflight = new Set<number>();
    const pick = () => {
      for (let i = 0; i < n; i++) {
        const [s, e] = this.chunkBounds(i);
        if (!inflight.has(i) && m.filled[i] < e - s) return i;
      }
      return -1;
    };
    const unfinished = () => {
      for (let i = 0; i < n; i++) {
        const [s, e] = this.chunkBounds(i);
        if (m.filled[i] < e - s) return true;
      }
      return false;
    };
    const { ac: phase, dispose } = childController(signal);
    const worker = async (k: number) => {
      for (;;) {
        if (phase.signal.aborted) throw phase.signal.reason;
        if (!unfinished()) return;
        const i = k < this.allowedConns ? pick() : -1;
        if (i === -1) {
          // Nothing to take right now (connection budget cut, or the rest is in flight elsewhere).
          await sleep(200, phase.signal);
          continue;
        }
        inflight.add(i);
        let release: (() => void) | null = null;
        try {
          release = await this.engine.pool.acquire(this.meta.key, phase.signal);
          this.setStatus('downloading');
          await this.fetchChunk(i, phase.signal);
        } catch (e) {
          if (phase.signal.aborted) throw phase.signal.reason;
          if (e instanceof DownloadError || e instanceof FileChangedError || e instanceof RangeUnusableError) throw e;
          await this.handleFailure(e, phase.signal);
        } finally {
          release?.();
          inflight.delete(i);
        }
      }
    };
    const workers = Array.from({ length: this.p.maxConnections }, (_, k) => worker(k));
    try {
      await Promise.all(workers);
    } catch (e) {
      phase.abort(e);
      await Promise.allSettled(workers);
      throw signal.aborted ? signal.reason : e;
    } finally {
      dispose();
    }
  }

  private async fetchChunk(i: number, signal: AbortSignal) {
    const m = this.meta;
    const [cs, ce] = this.chunkBounds(i);
    const start = cs + m.filled[i];
    const end = Math.min(ce, start + this.reqSize); // exclusive
    const { res, req, ifRange } = await this.open([start, end - 1], signal);
    let handedOff = false;
    try {
      if (res.status === 200) {
        discard(res);
        // A 200 to If-Range usually means the file changed (checkValidators throws then).
        this.checkValidators(res);
        throw this.rangeProblem(ifRange ? 'If-Range was not honoured' : 'server ignored the range and sent the whole file');
      }
      if (res.status === 416) {
        const cr = parseContentRange(res.headers.get('content-range'));
        discard(res);
        if (cr?.total != null && cr.total !== m.total) throw new FileChangedError(`size ${m.total} -> ${cr.total}`);
        throw new HttpStatusError(416, null);
      }
      this.assertStatus(res);
      if (this.encoded(res)) {
        discard(res);
        throw new RangeUnusableError(`range response is ${res.headers.get('content-encoding')}-encoded`);
      }
      if (/multipart\/byteranges/i.test(res.headers.get('content-type') ?? '')) {
        discard(res);
        throw this.rangeProblem('multipart range response');
      }
      const cr = parseContentRange(res.headers.get('content-range'));
      if (cr) {
        if (cr.total !== null && cr.total !== m.total) {
          discard(res);
          throw new FileChangedError(`size ${m.total} -> ${cr.total}`);
        }
        // A 206 may start earlier than asked (servers that align ranges): skip the extra bytes.
        // One that starts later, or ends before the start, does not contain what was asked.
        if (cr.start > start || cr.end < start) {
          discard(res);
          throw this.rangeProblem(`asked for ${start}-, got ${cr.start}-${cr.end}`);
        }
      } else if (!m.rangeHeaderHidden) {
        discard(res);
        throw this.rangeProblem('206 without Content-Range');
      } else {
        const len = contentLength(res);
        if (len != null && len > end - start) {
          discard(res);
          throw this.rangeProblem(`206 body of ${len} bytes for a ${end - start} byte range`);
        }
      }
      this.checkValidators(res);
      handedOff = true;
      // Store only what Content-Range vouches for: bytes past its end (inside a longer body) are not
      // the file's. Without a readable Content-Range, only what was asked for.
      const limit = Math.min(ce, cr ? cr.end + 1 : end);
      const got = await this.consumeRange(i, start, res, req, cr ? start - cr.start : 0, limit);
      if (got === 0) throw new TruncatedError(0, end - start);
      this.rangeTrouble = 0;
      if (got >= end - start) this.onFullRequest();
      this.onSuccess();
      if (m.filled[i] === ce - cs && m.spec.chunks) await this.verifyChunk(i);
    } finally {
      if (!handedOff) req.dispose();
    }
  }

  private rangeProblem(why: string): Error {
    // A server that keeps answering ranges wrongly cannot be resumed against.
    if (++this.rangeTrouble >= Math.max(1, this.p.maxBadRangeResponses)) return new RangeUnusableError(why);
    return new BadRangeError(why);
  }

  /** Streams a 206 body into chunk i starting at absolute offset `start`. Returns bytes stored. */
  private async consumeRange(i: number, start: number, res: Response, req: Req, skip = 0, limit?: number): Promise<number> {
    const m = this.meta;
    const ce = Math.min(this.chunkBounds(i)[1], limit ?? Infinity);
    let pos = start;
    const store = this.store!;
    await pump(res, req, async (d) => {
      if (skip > 0) {
        // Leading bytes before the requested start (a 206 that starts earlier than asked).
        const n = Math.min(skip, d.byteLength);
        skip -= n;
        d = d.subarray(n);
        if (d.byteLength === 0) return true;
      }
      const room = ce - pos;
      const piece = d.byteLength > room ? d.subarray(0, room) : d;
      try {
        await store.write(pos, piece);
      } catch (e) {
        throw storageError(e);
      }
      pos += piece.byteLength;
      m.filled[i] += piece.byteLength;
      this.liveBytes += piece.byteLength;
      if (piece.byteLength) this.onProgress();
      return pos < ce;
    });
    return pos - start;
  }

  private async verifyChunk(i: number) {
    const m = this.meta;
    const [s, e] = this.chunkBounds(i);
    await this.store!.flush();
    const data = await this.store!.read(s, e - s);
    const h = await createSHA256();
    h.init();
    h.update(data);
    if (data.byteLength === e - s && h.digest('hex') === m.spec.chunks!.sha256[i].toLowerCase()) {
      m.verified[i] = true;
      return;
    }
    const c = (this.corrupt.get(i) ?? 0) + 1;
    this.corrupt.set(i, c);
    m.filled[i] = 0;
    m.verified[i] = false;
    await this.store!.trim(s, e, s);
    if (c > this.p.maxChunkRepairs) throw new DownloadError('INTEGRITY', `chunk ${i} failed its hash ${c} times`);
  }

  // ---------------------------------------------------------------- whole-file mode

  private async wholeDownload(signal: AbortSignal, first: { res: Response; req: Req; release: () => void } | null) {
    const m = this.meta;
    let attempts = 0;
    for (;;) {
      let release: (() => void) | null = null;
      let req: Req | null = null;
      try {
        // No ranges: every attempt starts from byte 0.
        m.received = 0;
        m.filled = [];
        m.verified = [];
        await this.store!.setSize(0);
        await this.checkpoint();
        let res: Response;
        if (first) {
          ({ res, req, release } = first);
          first = null;
        } else {
          release = await this.engine.pool.acquire(this.meta.key, signal);
          this.setStatus('downloading');
          ({ res, req } = await this.open(null, signal));
        }
        this.assertStatus(res);
        if (res.status === 206) {
          discard(res);
          throw new BadRangeError('206 to a request without Range');
        }
        const prevEtag = m.etag;
        const prevLm = m.lastModified;
        this.learnValidators(res);
        if (attempts > 0 && ((prevEtag && m.etag && etagCore(prevEtag) !== etagCore(m.etag)) || (prevLm && m.lastModified && prevLm !== m.lastModified))) {
          // The file changed between attempts; harmless here since we restart from 0.
        }
        m.contentType = res.headers.get('content-type');
        m.fileName = m.spec.fileName ?? fileNameFrom(res, m.url);
        const len = this.encoded(res) ? null : contentLength(res);
        if (len != null && m.spec.size != null && len !== m.spec.size) {
          discard(res);
          throw new SizeMismatchError(len, m.spec.size);
        }
        m.total = len ?? m.spec.size ?? null;
        if (m.total != null) await this.ensureSpace(m.total);
        this.state = this.snapshot('downloading');
        const limit = m.spec.size ?? len ?? Infinity;
        let pos = 0;
        let overflow = false;
        const r = req;
        req = null; // pump disposes it
        await pump(res, r, async (d) => {
          if (pos + d.byteLength > limit) {
            overflow = true;
            return false;
          }
          try {
            await this.store!.write(pos, d);
          } catch (e) {
            throw storageError(e);
          }
          pos += d.byteLength;
          m.received = pos;
          this.liveBytes += d.byteLength;
          this.onProgress();
          return true;
        });
        if (overflow) throw new SizeMismatchError(pos + 1, limit);
        if (len != null && pos !== len) throw new TruncatedError(pos, len);
        if (m.spec.size != null && pos !== m.spec.size) {
          // The body ended cleanly. With a Content-Length (even of an encoded body) or chunked
          // framing, the browser has checked that the response is complete, so the file simply has
          // another size. Without either (a body that ends when the connection closes), a cut looks
          // the same as a clean end: only the same length twice in a row counts as the real size.
          const framed = res.headers.has('content-length') || /chunked/i.test(res.headers.get('transfer-encoding') ?? '');
          if (framed || this.cleanEndAt === pos) throw new SizeMismatchError(pos, m.spec.size);
          this.cleanEndAt = pos;
          throw new TruncatedError(pos, m.spec.size);
        }
        m.total = pos;
        if (this.store!.kind === 'opfs') await this.store!.setSize(pos);
        this.onSuccess();
        return;
      } catch (e) {
        req?.dispose();
        if (signal.aborted) throw signal.reason;
        if (e instanceof DownloadError) throw e;
        attempts++;
        // Progress does not carry over between attempts, so cap attempts directly.
        if (attempts > this.p.maxRetries) throw toDownloadError(e);
        await this.handleFailure(e, signal, true);
      } finally {
        release?.();
      }
    }
  }

  // ---------------------------------------------------------------- verification

  private async verify(signal: AbortSignal) {
    const m = this.meta;
    this.setStatus('verifying');
    await this.store!.flush();
    const total = m.total!;
    if (m.spec.size != null && total !== m.spec.size) throw new DownloadError('SIZE_MISMATCH', `got ${total} bytes, expected ${m.spec.size}`);
    if (m.spec.chunks) {
      const n = Math.ceil(total / m.spec.chunks.size);
      if (m.spec.chunks.sha256.length !== n)
        throw new DownloadError('INTEGRITY', `chunk list has ${m.spec.chunks.sha256.length} hashes, file needs ${n}`);
      if (!m.resumable) {
        // Whole-file mode: chunk hashes are checked after the fact; any failure means start over.
        for (let i = 0; i < n; i++) {
          if (signal.aborted) throw signal.reason;
          const s = i * m.spec.chunks.size;
          const e = Math.min(s + m.spec.chunks.size, total);
          const data = await this.store!.read(s, e - s);
          const h = await createSHA256();
          h.init();
          h.update(data);
          if (h.digest('hex') !== m.spec.chunks.sha256[i].toLowerCase()) return this.integrityFailure();
        }
      } else {
        let repaired = false;
        for (let i = 0; i < m.filled.length; i++) {
          if (signal.aborted) throw signal.reason;
          if (!m.verified[i]) {
            await this.verifyChunk(i);
            if (!m.verified[i]) repaired = true;
          }
        }
        if (repaired) {
          this.setStatus('downloading');
          throw new RepairNeeded();
        }
      }
    }
    if (m.spec.sha256) {
      const h = await createSHA256();
      h.init();
      const block = 8 * 1024 * 1024;
      for (let off = 0; off < total; off += block) {
        if (signal.aborted) throw signal.reason;
        const data = await this.store!.read(off, Math.min(block, total - off));
        if (data.byteLength === 0) break;
        h.update(data);
      }
      if (h.digest('hex') !== m.spec.sha256.toLowerCase()) {
        if (m.spec.chunks) throw new DownloadError('INTEGRITY', 'every chunk matched but the whole-file SHA-256 did not; the hashes given are inconsistent');
        return this.integrityFailure();
      }
    }
  }

  private integrityFailure(): never {
    if (++this.meta.integrityResets > this.p.maxIntegrityRestarts)
      throw new DownloadError('INTEGRITY', 'downloaded data does not match the expected SHA-256, even after downloading again');
    throw new IntegrityRestart();
  }

  private async finish() {
    const m = this.meta;
    await this.store!.flush();
    if (m.total == null) m.total = m.received;
    m.status = 'done';
    m.error = null;
    await this.stopTimers();
    await this.checkpoint();
    this.setStatus('done');
  }

  // ---------------------------------------------------------------- failures

  private resetCounters() {
    this.failStreak = 0;
    this.hardStreak = 0;
    this.failWindowUntil = 0;
    this.rangeTrouble = 0;
    this.corrupt.clear();
    this.p = jobPolicy(this.engine.options, this.meta.spec.options);
    this.allowedConns = this.p.maxConnections;
    this.reqSize = this.meta.chunkSize;
    this.fullRequests = 0;
    this.probeNetFails = 0;
    this.target = null;
    this.cleanEndAt = null;
  }

  private async resetAll() {
    const m = this.meta;
    m.total = null;
    m.resumable = null;
    m.rangeHeaderHidden = false;
    m.etag = null;
    m.lastModified = null;
    m.etagUnreliable = false;
    m.filled = [];
    m.verified = [];
    m.received = 0;
    this.rangeTrouble = 0;
    this.corrupt.clear();
    await this.store!.setSize(0);
    await this.checkpoint();
    this.state = this.snapshot('downloading');
    this.emitNow();
  }

  private onProgress() {
    this.failStreak = 0;
    this.hardStreak = 0;
  }

  private onFullRequest() {
    if (this.reqSize < this.meta.chunkSize && ++this.fullRequests >= this.p.requestSizeGrowAfter) {
      this.reqSize = Math.min(this.meta.chunkSize, this.reqSize * 2);
      this.fullRequests = 0;
    }
  }

  private onSuccess() {
    if (++this.successesSinceCut >= 2 && this.allowedConns < this.p.maxConnections) {
      this.allowedConns++;
      this.successesSinceCut = 0;
    }
  }

  /** Waits before the next attempt, or throws if the job should give up. */
  private async handleFailure(e: unknown, signal: AbortSignal, noCoalesce = false) {
    if (signal.aborted) throw signal.reason;
    if (e instanceof DownloadError || e instanceof FileChangedError || e instanceof RangeUnusableError || e instanceof Stop) throw e;
    if (isQuota(e)) throw new DownloadError('QUOTA', errMessage(e));
    const p = this.p;
    const offlineRead = this.readFailedOffline(e);
    if (offlineRead && p.waitForOnline) {
      await this.waitOnline(signal);
      return;
    }
    // Otherwise a read that failed only because the browser is offline counts like a network failure.
    if (!offlineRead && e instanceof DOMException && e.name !== 'AbortError' && e.name !== 'NetworkError') throw storageError(e);
    if (p.waitForOnline && this.offline() && !(e instanceof HttpStatusError)) {
      // A failure while offline says nothing about the server: wait for the network and try again
      // without counting it against maxRetries.
      this.lastFailure = e;
      await this.waitOnline(signal);
      return;
    }
    const now = Date.now();
    this.lastFailure = e;
    let hard = false;
    let wait: number | null = null;
    if (e instanceof HttpStatusError) {
      if (p.respectRetryAfter && e.retryAfterMs != null) wait = Math.min(p.maxRetryAfter, e.retryAfterMs);
      if (!statusMatches(e.status, p.retryStatuses)) hard = true;
    }
    if (e instanceof SizeMismatchError) hard = true;
    if (p.adaptiveRequestSize && (e instanceof TypeError || e instanceof StallError || e instanceof TruncatedError)) {
      // Something cuts long transfers (proxy, flaky link): ask for less per request.
      this.reqSize = Math.max(Math.min(p.minRequestSize, this.meta.chunkSize), Math.floor(this.reqSize / p.requestSizeShrink));
      this.fullRequests = 0;
    }
    // Several connections failing at once count as one failure.
    if (noCoalesce || now >= this.failWindowUntil) {
      this.failStreak++;
      if (hard) this.hardStreak++;
      if (p.adaptiveConnections) this.allowedConns = Math.max(1, Math.floor(this.allowedConns / 2));
      this.successesSinceCut = 0;
    }
    if (this.failStreak > p.maxRetries || this.hardStreak >= p.otherStatusAttempts)
      throw offlineRead ? new DownloadError('NETWORK', `offline: ${errMessage(e)}`) : toDownloadError(e);
    const base = Math.min(p.backoffMax, p.backoffInitial * p.backoffMultiplier ** (this.failStreak - 1));
    const backoff = base * (1 - p.backoffJitter / 2 + Math.random() * p.backoffJitter);
    const delay = Math.max(wait ?? 0, backoff);
    this.failWindowUntil = Math.max(this.failWindowUntil, now + delay);
    await sleep(this.failWindowUntil - now, signal);
  }

  // ---------------------------------------------------------------- state & persistence

  private bytesDurable(): number {
    const m = this.meta;
    return m.resumable ? m.filled.reduce((a, b) => a + b, 0) : m.received;
  }

  private snapshot(status: JobStatus, error: JobState['error'] = this.meta.error): JobState {
    const m = this.meta;
    return {
      id: m.id,
      url: m.url,
      status,
      bytesDone: m.status === 'done' ? (m.total ?? 0) : this.bytesDurable(),
      total: m.total ?? m.spec.size ?? null,
      speed: status === 'downloading' ? Math.round(this.state?.speed ?? 0) : 0,
      resumable: m.resumable,
      fileName: m.fileName,
      error: status === 'error' || status === 'canceled' ? error : null,
    };
  }

  setStatus(status: JobStatus, error: JobState['error'] = null) {
    if (status === this.state.status && !error) return;
    if (status === 'downloading' && this.state.status === 'downloading') return;
    this.state = this.snapshot(status, error ?? this.meta.error);
    this.emitNow();
  }

  /** Mirror of another tab's progress for a job we are queued on. */
  mirror(other: JobState) {
    if (this.state.status !== 'queued') return;
    this.state = { ...this.state, bytesDone: other.bytesDone, total: other.total ?? this.state.total };
    this.emitThrottled();
  }

  private emitNow() {
    clearTimeout(this.emitTimer);
    this.emitTimer = undefined;
    this.lastEmit = Date.now();
    this.engine.emit(this.state);
    if (this.state.status === 'downloading' || this.state.status === 'done') this.engine.broadcast(this.state);
  }

  private emitThrottled() {
    const wait = this.p.progressInterval - (Date.now() - this.lastEmit);
    if (wait <= 0) this.emitNow();
    else if (!this.emitTimer) this.emitTimer = setTimeout(() => this.emitNow(), wait);
  }

  private startTimers() {
    this.speedMark = { t: Date.now(), bytes: this.liveBytes };
    this.speedTimer = setInterval(() => {
      const now = Date.now();
      const rate = ((this.liveBytes - this.speedMark.bytes) * 1000) / Math.max(1, now - this.speedMark.t);
      this.speedMark = { t: now, bytes: this.liveBytes };
      const prev = this.state.speed;
      const speed = this.state.status === 'downloading' ? (prev ? prev * 0.6 + rate * 0.4 : rate) : 0;
      if (Math.round(speed) !== prev) {
        this.state = { ...this.state, speed: Math.round(speed) };
        this.emitThrottled();
      }
    }, 500);
    this.cpTimer = setInterval(
      () =>
        void this.checkpoint().catch((e) => {
          // Storage failed under a running download: stop it rather than keep downloading bytes
          // that cannot be stored (the data and its progress stay consistent either way).
          if (!this.ac?.signal.aborted) this.ac?.abort(storageError(e));
        }),
      Math.max(10, this.p.checkpointInterval),
    );
  }

  private async stopTimers() {
    clearInterval(this.speedTimer);
    clearInterval(this.cpTimer);
    this.speedTimer = this.cpTimer = undefined;
    await this.cpChain;
  }

  /** Flush data, then record progress. Progress is never recorded ahead of durable data. */
  checkpoint(): Promise<void> {
    const run = async () => {
      const snap = structuredClone(this.meta);
      await this.store?.flush();
      await putMeta(snap);
      const durable = snap.resumable ? snap.filled.reduce((a, b) => a + b, 0) : snap.received;
      const bytesDone = snap.status === 'done' ? (snap.total ?? durable) : durable;
      const total = snap.total ?? snap.spec.size ?? null;
      if (bytesDone !== this.state.bytesDone || total !== this.state.total || snap.resumable !== this.state.resumable || snap.fileName !== this.state.fileName) {
        this.state = { ...this.state, bytesDone, total, resumable: snap.resumable, fileName: snap.fileName };
        this.emitThrottled();
      }
    };
    const p = this.cpChain.then(run, run);
    this.cpChain = p.catch(() => {});
    return p;
  }
}

// ------------------------------------------------------------------ helpers

function pickSpec(spec: DownloadSpec): Meta['spec'] {
  const { size, sha256, chunks, headers, fileName, options } = spec;
  return { size, sha256: sha256?.toLowerCase(), chunks, headers, fileName, options };
}

/**
 * Same expected file? Only a value that contradicts an earlier one (a different size, sha256 or
 * chunk list) means a different file. Adding a value that was not given before keeps the stored
 * data; verification still checks it at the end.
 */
function sameFile(meta: Meta, spec: DownloadSpec): boolean {
  const a = meta.spec;
  if (a.size != null && spec.size != null && a.size !== spec.size) return false;
  if (a.sha256 && spec.sha256 && a.sha256 !== spec.sha256.toLowerCase()) return false;
  if (a.chunks && spec.chunks && JSON.stringify(a.chunks) !== JSON.stringify(spec.chunks)) return false;
  return true;
}

function isQuota(e: unknown): boolean {
  return e instanceof DOMException && (e.name === 'QuotaExceededError' || e.code === 22);
}

function storageError(e: unknown): DownloadError {
  if (e instanceof DownloadError) return e;
  if (isQuota(e)) return new DownloadError('QUOTA', errMessage(e));
  return new DownloadError('STORAGE', errMessage(e));
}

function toDownloadError(e: unknown): DownloadError {
  if (e instanceof DownloadError) return e;
  if (e instanceof Stop) return new DownloadError('CANCELED', 'stopped');
  if (isQuota(e)) return new DownloadError('QUOTA', errMessage(e));
  if (e instanceof SizeMismatchError) return new DownloadError('SIZE_MISMATCH', e.message);
  if (e instanceof FileChangedError) return new DownloadError('FILE_CHANGED', e.message);
  if (e instanceof HttpStatusError) return new DownloadError('HTTP_ERROR', `server kept answering ${e.message}`);
  if (e instanceof StallError || e instanceof TruncatedError || e instanceof BadRangeError || e instanceof TypeError)
    return new DownloadError('NETWORK', errMessage(e));
  if (e instanceof DOMException && (e.name === 'AbortError' || e.name === 'NetworkError')) return new DownloadError('NETWORK', errMessage(e));
  if (e instanceof DOMException) return new DownloadError('STORAGE', errMessage(e));
  return new DownloadError('NETWORK', errMessage(e));
}

export type { ErrorCode };
