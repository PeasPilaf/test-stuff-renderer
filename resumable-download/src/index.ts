// Page-side API. No framework dependency: plain objects, promises and subscribe().
import type { FromWorker, ToWorker } from './protocol';
import {
  DownloadError,
  resolveOptions,
  validateJobOptions,
  type DownloadSpec,
  type ErrorCode,
  type JobState,
  type ManagerOptions,
  type ResolvedOptions,
} from './types';

export { DownloadError };
export { DEFAULT_POLICY } from './types';
export type { ChunkHashes, DownloadPolicy, DownloadSpec, ErrorCode, JobOptions, JobState, JobStatus, ManagerOptions, StatusMatcher } from './types';

declare const __WORKER_SOURCE__: string;

type Listener = (state: JobState) => void;
type Distributive<T> = T extends unknown ? Omit<T, 'rid'> : never;

export interface DownloadManager {
  add(spec: DownloadSpec): DownloadJob;
  get(id: string): DownloadJob | undefined;
  list(): Promise<JobState[]>;
  remove(id: string): Promise<void>;
  destroy(): void;
}

export function createDownloadManager(options: ManagerOptions = {}): DownloadManager {
  return new Manager(options);
}

function makeWorker(workerUrl?: string | URL): Worker {
  if (workerUrl) return new Worker(workerUrl);
  const url = URL.createObjectURL(new Blob([__WORKER_SOURCE__], { type: 'text/javascript' }));
  try {
    return new Worker(url);
  } finally {
    // The worker has fetched its script once construction returns in all engines we target;
    // revoke lazily to be safe.
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}

class Manager implements DownloadManager {
  private worker: Worker;
  private rid = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  private jobs = new Map<string, DownloadJob>();
  private opts: ResolvedOptions;
  private persisted = false;
  private dead = false;

  constructor(options: ManagerOptions) {
    this.opts = resolveOptions(options);
    this.worker = makeWorker(options.workerUrl);
    this.worker.onmessage = (e: MessageEvent<FromWorker>) => this.onMessage(e.data);
    this.worker.onerror = (e) => {
      const err = new DownloadError('STORAGE', `download worker failed: ${e.message || 'unknown error'}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
    this.post({ t: 'init', options: this.opts });
    // Forward the page's online status: Firefox keeps navigator.onLine true inside workers.
    if (typeof window !== 'undefined' && typeof navigator !== 'undefined' && 'onLine' in navigator) {
      this.post({ t: 'online', online: navigator.onLine });
      window.addEventListener('online', this.onOnline);
      window.addEventListener('offline', this.onOnline);
    }
  }

  private onOnline = () => {
    if (!this.dead) this.post({ t: 'online', online: navigator.onLine });
  };

  private post(m: ToWorker) {
    if (this.dead) throw new DownloadError('STORAGE', 'download manager was destroyed');
    this.worker.postMessage(m);
  }

  /** @internal */
  call<T>(m: Distributive<ToWorker>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const rid = ++this.rid;
      this.pending.set(rid, { resolve: resolve as (v: unknown) => void, reject });
      try {
        this.post({ ...m, rid } as ToWorker);
      } catch (e) {
        this.pending.delete(rid);
        reject(e);
      }
    });
  }

  private onMessage(m: FromWorker) {
    if (m.t === 'state') {
      this.jobs.get(m.state.id)?._setState(m.state);
      return;
    }
    const p = this.pending.get(m.rid);
    if (!p) return;
    this.pending.delete(m.rid);
    if (m.ok) p.resolve(m.value);
    else p.reject(new DownloadError(m.error.code as ErrorCode, m.error.message));
  }

  /** @internal */
  async requestPersistence() {
    if (this.persisted || !this.opts.requestPersistence) return;
    this.persisted = true;
    try {
      if (!(await navigator.storage?.persisted?.())) await navigator.storage?.persist?.();
    } catch {}
  }

  add(spec: DownloadSpec): DownloadJob {
    if (!spec || typeof spec.url !== 'string' || !spec.url) throw new TypeError('add() needs a url');
    validateJobOptions(spec.options);
    const base = typeof location !== 'undefined' ? location.href : undefined;
    const url = new URL(spec.url, base).href;
    const id = spec.id ?? url;
    const full = { ...stripUndefined(spec), url, id };
    let job = this.jobs.get(id);
    if (!job) {
      job = new DownloadJob(this, id, url);
      this.jobs.set(id, job);
    } else if (job.getState().url !== url) {
      job._setState({ ...job.getState(), url });
    }
    void this.call<JobState>({ t: 'add', spec: full }).then(
      (state) => job!._setState(state),
      () => {},
    );
    return job;
  }

  get(id: string) {
    return this.jobs.get(id);
  }

  list() {
    return this.call<JobState[]>({ t: 'list' });
  }

  async remove(id: string) {
    await this.call<void>({ t: 'remove', id });
    this.jobs.get(id)?._removed();
    this.jobs.delete(id);
  }

  destroy() {
    if (this.dead) return;
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onOnline);
      window.removeEventListener('offline', this.onOnline);
    }
    const done = () => {
      this.dead = true;
      this.worker.terminate();
      const err = new DownloadError('STORAGE', 'download manager was destroyed');
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
    const timer = setTimeout(done, 3000);
    this.call({ t: 'shutdown' })
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer);
        done();
      });
  }
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (e: unknown) => void;
  armed: boolean;
}

export class DownloadJob {
  readonly id: string;
  private state: JobState;
  private listeners = new Set<Listener>();
  private run: Deferred | null = null;

  /** @internal */
  constructor(
    private manager: Manager,
    id: string,
    url: string,
  ) {
    this.id = id;
    this.state = {
      id,
      url,
      status: 'idle',
      bytesDone: 0,
      total: null,
      speed: 0,
      resumable: null,
      fileName: null,
      error: null,
    };
  }

  getState(): JobState {
    return this.state;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  start(): Promise<void> {
    if (this.run) {
      // Still pending (e.g. paused): ask the worker to continue, keep the same promise.
      void this.manager.requestPersistence();
      this.manager.call<JobState>({ t: 'start', id: this.id }).then(() => this.settle(), (e) => this.run && this.finish(this.run, e));
      return this.run.promise;
    }
    let resolve!: () => void, reject!: (e: unknown) => void;
    const promise = new Promise<void>((a, b) => {
      resolve = a;
      reject = b;
    });
    const d: Deferred = { promise, resolve, reject, armed: false };
    this.run = d;
    void this.manager.requestPersistence();
    this.manager.call<JobState>({ t: 'start', id: this.id }).then(
      () => {
        // States that arrived before the worker took this start() belong to an earlier run.
        d.armed = true;
        this.settle();
      },
      (e) => this.finish(d, e),
    );
    return promise;
  }

  resume(): Promise<void> {
    return this.start();
  }

  pause(): Promise<void> {
    return this.manager.call<void>({ t: 'pause', id: this.id });
  }

  cancel(): Promise<void> {
    return this.manager.call<void>({ t: 'cancel', id: this.id });
  }

  getFile(): Promise<File> {
    return this.manager.call<File>({ t: 'getFile', id: this.id });
  }

  /** @internal */
  _setState(s: JobState) {
    this.state = s;
    this.settle();
    for (const fn of [...this.listeners]) {
      try {
        fn(s);
      } catch (e) {
        setTimeout(() => {
          throw e;
        });
      }
    }
  }

  /** @internal */
  _removed() {
    if (this.state.status !== 'canceled')
      this._setState({ ...this.state, status: 'canceled', speed: 0, error: { code: 'CANCELED', message: 'removed' } });
  }

  private settle() {
    const d = this.run;
    if (!d || !d.armed) return;
    const s = this.state;
    if (s.status === 'done') this.finish(d);
    else if (s.status === 'error')
      this.finish(d, new DownloadError((s.error?.code ?? 'NETWORK') as ErrorCode, s.error?.message));
    else if (s.status === 'canceled') this.finish(d, new DownloadError('CANCELED', 'download canceled'));
  }

  private finish(d: Deferred, err?: unknown) {
    if (this.run === d) this.run = null;
    if (err) d.reject(err);
    else d.resolve();
  }
}

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}
