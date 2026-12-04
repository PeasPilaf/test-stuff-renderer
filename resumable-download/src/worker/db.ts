// IndexedDB: job metadata ("jobs") and, for the IndexedDB storage backend, file pieces ("parts").
import type { ChunkHashes, JobOptions, JobStatus } from '../types';

export interface Meta {
  key: string; // `${namespace}\u0000${id}`
  ns: string;
  id: string;
  url: string;
  spec: { size?: number; sha256?: string; chunks?: ChunkHashes; headers?: Record<string, string>; fileName?: string; options?: JobOptions };
  fileKey: string;
  storage: 'opfs' | 'idb';
  status: JobStatus;
  error: { code: string; message: string } | null;
  total: number | null;
  resumable: boolean | null;
  /** Content-Range is not readable (CORS); trust 206 bodies by length instead. */
  rangeHeaderHidden: boolean;
  etag: string | null;
  lastModified: string | null;
  /** Different servers return different ETags for the same file; stop relying on ETag. */
  etagUnreliable: boolean;
  contentType: string | null;
  fileName: string | null;
  chunkSize: number;
  /** Range mode: durable bytes per chunk. */
  filled: number[];
  /** Range mode with spec.chunks: chunk hash verified. */
  verified: boolean[];
  /** Whole-file mode: durable bytes from the start. */
  received: number;
  resets: number;
  integrityResets: number;
  createdAt: number;
}

export interface Part {
  fileKey: string;
  offset: number;
  /** A Blob, or an ArrayBuffer where the engine refuses Blobs (WebKit private sessions). */
  blob: Blob | ArrayBuffer;
}

export const partSize = (p: Part) => (p.blob instanceof Blob ? p.blob.size : p.blob.byteLength);
export const partBlob = (p: Part) => (p.blob instanceof Blob ? p.blob : new Blob([p.blob]));

const DB_NAME = 'resumable-download';
let dbPromise: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('jobs')) d.createObjectStore('jobs', { keyPath: 'key' });
      if (!d.objectStoreNames.contains('parts')) d.createObjectStore('parts', { keyPath: ['fileKey', 'offset'] });
    };
    r.onsuccess = () => {
      const d = r.result;
      d.onversionchange = () => {
        d.close();
        dbPromise = null;
      };
      resolve(d);
    };
    r.onerror = () => {
      dbPromise = null;
      reject(r.error);
    };
  });
  return dbPromise;
}

export function reqP<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export async function tx<T>(
  stores: string | string[],
  mode: IDBTransactionMode,
  fn: (t: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  const d = await openDb();
  const t = d.transaction(stores, mode, { durability: 'strict' } as IDBTransactionOptions);
  // A failed request can leave t.error null (WebKit), so keep the request's own error, and never
  // reject with null: callers classify errors by their DOMException name.
  let reqError: DOMException | null = null;
  const fail = () => t.error ?? reqError ?? new DOMException('IndexedDB transaction failed', 'UnknownError');
  const done = new Promise<void>((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = (ev) => {
      reqError = ((ev.target as IDBRequest | null)?.error as DOMException | null) ?? reqError;
      reject(fail());
    };
    t.onabort = () => reject(fail());
  });
  const value = await fn(t);
  await done;
  return value;
}

export const metaKey = (ns: string, id: string) => `${ns}\u0000${id}`;

export const getMeta = (key: string) =>
  tx('jobs', 'readonly', (t) => reqP(t.objectStore('jobs').get(key) as IDBRequest<Meta | undefined>));

export const putMeta = (m: Meta) => tx('jobs', 'readwrite', (t) => void t.objectStore('jobs').put(m));

export const deleteMeta = (key: string) => tx('jobs', 'readwrite', (t) => void t.objectStore('jobs').delete(key));

export async function listMeta(ns: string): Promise<Meta[]> {
  const all = await tx('jobs', 'readonly', (t) => reqP(t.objectStore('jobs').getAll() as IDBRequest<Meta[]>));
  return all.filter((m) => m.ns === ns);
}
