// Worker entry: owns all jobs of one manager.
import type { FromWorker, ToWorker } from '../protocol';
import type { DownloadSpec, JobState, ResolvedOptions } from '../types';
import { DownloadError } from '../types';
import { deleteMeta, listMeta, metaKey, type Meta } from './db';
import { JobRunner, type Engine } from './job';
import { IdbStore, OpfsStore } from './store';
import { FairPool, errMessage } from './util';

const scope = self as unknown as {
  postMessage(m: FromWorker): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
};

let engine: Engine | null = null;
let channel: BroadcastChannel | null = null;
const runners = new Map<string, Promise<JobRunner>>();

function post(m: FromWorker) {
  scope.postMessage(m);
}

function init(options: ResolvedOptions) {
  engine = {
    options,
    pool: new FairPool(options.connections, options.scheduling),
    emit: (state) => post({ t: 'state', state }),
    broadcast: (state) => channel?.postMessage(state),
  };
  if (typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(`resumable-download:${options.namespace}`);
    channel.onmessage = async (e: MessageEvent<JobState>) => {
      const r = runners.get(e.data.id);
      if (r) (await r).mirror(e.data);
    };
  }
}

async function runner(id: string): Promise<JobRunner> {
  const r = runners.get(id);
  if (!r) throw new DownloadError('STORAGE', `unknown job ${id}`);
  return r;
}

function add(spec: DownloadSpec & { id: string }): Promise<JobRunner> {
  const existing = runners.get(spec.id);
  if (existing) {
    const p = existing.then(async (r) => {
      await r.update(spec);
      return r;
    });
    runners.set(spec.id, p);
    return p;
  }
  const p = JobRunner.load(engine!, spec);
  runners.set(spec.id, p);
  p.catch(() => runners.delete(spec.id));
  return p;
}

function stateOf(m: Meta): JobState {
  const durable = m.resumable ? m.filled.reduce((a, b) => a + b, 0) : m.received;
  return {
    id: m.id,
    url: m.url,
    status: ['queued', 'downloading', 'verifying'].includes(m.status) ? 'paused' : m.status,
    bytesDone: m.status === 'done' ? (m.total ?? durable) : durable,
    total: m.total ?? m.spec.size ?? null,
    speed: 0,
    resumable: m.resumable,
    fileName: m.fileName,
    error: m.status === 'error' ? m.error : null,
  };
}

async function handle(m: ToWorker): Promise<unknown> {
  switch (m.t) {
    case 'init':
      return init(m.options);
    case 'add': {
      const r = await add(m.spec);
      return r.state;
    }
    case 'start': {
      const r = await runner(m.id);
      r.start();
      return r.state;
    }
    case 'pause':
      return (await runner(m.id)).pause();
    case 'cancel':
      return (await runner(m.id)).cancel();
    case 'getFile':
      return (await runner(m.id)).getFile();
    case 'list': {
      const metas = await listMeta(engine!.options.namespace);
      const out: JobState[] = [];
      for (const meta of metas) {
        const r = runners.get(meta.id);
        out.push(r ? (await r).state : stateOf(meta));
      }
      return out;
    }
    case 'remove': {
      const r = runners.get(m.id);
      if (r) {
        await (await r).cancel();
        runners.delete(m.id);
      } else {
        const key = metaKey(engine!.options.namespace, m.id);
        const meta = (await listMeta(engine!.options.namespace)).find((x) => x.key === key);
        if (meta) {
          const store = meta.storage === 'opfs' ? new OpfsStore(meta.fileKey) : new IdbStore(meta.fileKey, meta.chunkSize);
          await store.destroy().catch(() => {});
          await deleteMeta(key);
        }
      }
      return;
    }
    case 'online':
      if (engine) engine.pageOnline = m.online;
      if (m.online) self.dispatchEvent(new Event('online')); // wakes jobs waiting in waitOnline
      return;
    case 'shutdown': {
      await Promise.all([...runners.values()].map(async (p) => (await p).shutdown().catch(() => {})));
      channel?.close();
      return;
    }
  }
}

scope.onmessage = (e) => {
  const m = e.data;
  const p = handle(m);
  if (!('rid' in m)) return;
  p.then(
    (value) => post({ t: 'reply', rid: m.rid, ok: true, value }),
    (err) =>
      post({
        t: 'reply',
        rid: m.rid,
        ok: false,
        error: { code: err instanceof DownloadError ? err.code : 'STORAGE', message: errMessage(err) },
      }),
  );
};
