// File data storage. OPFS (random-access writes through a sync access handle) or IndexedDB
// (append-only pieces keyed by offset). Both run inside the worker.
import { openDb, partBlob, partSize, reqP, tx, type Part } from './db';
import { sleep } from './util';

export interface DataStore {
  readonly kind: 'opfs' | 'idb';
  open(): Promise<void>;
  /** Make the stored length exactly n bytes (preallocate or cut). */
  setSize(n: number): Promise<void>;
  write(offset: number, data: Uint8Array): Promise<void>;
  /** Make every write so far durable. */
  flush(): Promise<void>;
  read(offset: number, length: number): Promise<Uint8Array>;
  /**
   * Forget data in [start, end) at or after `keepUntil` (bytes before keepUntil are kept).
   * Used when a chunk is reset or when resuming a partly written chunk.
   */
  trim(start: number, end: number, keepUntil: number): Promise<void>;
  close(): Promise<void>;
  file(name: string, type: string, total: number): Promise<File>;
  destroy(): Promise<void>;
}

// Minimal typings: the DOM lib does not include the worker-only sync access handle.
interface SyncHandle {
  read(buf: Uint8Array, opts?: { at?: number }): number;
  write(buf: Uint8Array, opts?: { at?: number }): number;
  truncate(n: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
}

export function opfsSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    !!navigator.storage &&
    typeof navigator.storage.getDirectory === 'function' &&
    typeof (globalThis as any).FileSystemSyncAccessHandle !== 'undefined'
  );
}

async function opfsDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('resumable-download', { create: true });
}

export class OpfsStore implements DataStore {
  readonly kind = 'opfs' as const;
  private fh: FileSystemFileHandle | null = null;
  private h: SyncHandle | null = null;
  constructor(private fileKey: string) {}

  private get name() {
    return this.fileKey + '.part';
  }

  async open() {
    if (this.h) return;
    const dir = await opfsDir();
    this.fh = await dir.getFileHandle(this.name, { create: true });
    // Another context may still hold the exclusive handle for a moment (e.g. a closing tab).
    for (let i = 0; ; i++) {
      try {
        this.h = (await (this.fh as any).createSyncAccessHandle()) as SyncHandle;
        return;
      } catch (e) {
        // Chromium and Firefox say NoModificationAllowedError, WebKit says InvalidStateError.
        const name = (e as DOMException)?.name;
        if (i >= 20 || (name !== 'NoModificationAllowedError' && name !== 'InvalidStateError')) throw e;
        await sleep(250);
      }
    }
  }
  private handle(): SyncHandle {
    if (!this.h) throw new DOMException('store not open', 'InvalidStateError');
    return this.h;
  }
  async setSize(n: number) {
    const h = this.handle();
    if (h.getSize() !== n) h.truncate(n);
  }
  async write(offset: number, data: Uint8Array) {
    const h = this.handle();
    let done = 0;
    while (done < data.byteLength) {
      const n = h.write(data.subarray(done), { at: offset + done });
      if (n <= 0) throw new DOMException('short write', 'InvalidStateError');
      done += n;
    }
  }
  async flush() {
    this.h?.flush();
  }
  async read(offset: number, length: number) {
    const h = this.handle();
    const buf = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      const n = h.read(buf.subarray(done), { at: offset + done });
      if (n <= 0) break;
      done += n;
    }
    return done === length ? buf : buf.subarray(0, done);
  }
  async trim() {
    // Random-access file: stale bytes are simply overwritten later.
  }
  async close() {
    if (this.h) {
      try {
        this.h.flush();
      } catch {}
      this.h.close();
      this.h = null;
    }
  }
  async file(name: string, type: string, total: number) {
    await this.close();
    const dir = await opfsDir();
    const fh = await dir.getFileHandle(this.name);
    const f = await fh.getFile();
    if (f.size !== total) throw new DOMException(`stored size ${f.size} != ${total}`, 'NotReadableError');
    return new File([f], name, { type, lastModified: f.lastModified });
  }
  async destroy() {
    await this.close();
    try {
      await (await opfsDir()).removeEntry(this.name);
    } catch (e) {
      if ((e as DOMException)?.name !== 'NotFoundError') throw e;
    }
  }
}

/**
 * IndexedDB backend. Writes are buffered into contiguous segments and stored as Blob
 * records keyed by [fileKey, offset]. A segment never crosses a multiple of `boundary`
 * (the chunk size), so a chunk's data can be reset without touching its neighbours.
 */
export class IdbStore implements DataStore {
  readonly kind = 'idb' as const;
  private segs: Array<{ start: number; parts: Uint8Array[]; len: number }> = [];
  private flushing: Promise<void> = Promise.resolve();
  private static SEG_MAX = 4 * 1024 * 1024;
  /** Whether this engine stores Blobs in IndexedDB; null until the first write. */
  private static blobs: boolean | null = null;
  constructor(
    private fileKey: string,
    private boundary: number,
  ) {}

  async open() {
    await openDb();
  }
  private range(lo: number, hi: number) {
    return IDBKeyRange.bound([this.fileKey, lo], [this.fileKey, hi], false, true);
  }
  async setSize(n: number) {
    if (n === 0) {
      this.segs = [];
      await this.flushing;
      await tx('parts', 'readwrite', (t) => void t.objectStore('parts').delete(this.range(0, Infinity)));
    }
    // Growing needs no preallocation; shrinking only happens to 0.
  }
  async write(offset: number, data: Uint8Array) {
    const copy = data.slice(); // the stream may reuse its buffer
    let seg = this.segs.find((s) => s.start + s.len === offset);
    const crosses = seg && Math.floor(seg.start / this.boundary) !== Math.floor(offset / this.boundary);
    if (!seg || crosses) {
      seg = { start: offset, parts: [], len: 0 };
      this.segs.push(seg);
    }
    seg.parts.push(copy);
    seg.len += copy.byteLength;
    if (seg.len >= IdbStore.SEG_MAX) {
      this.segs.splice(this.segs.indexOf(seg), 1);
      this.segs.push({ start: seg.start + seg.len, parts: [], len: 0 });
      await this.putSegs([seg]);
    }
  }
  private putSegs(segs: Array<{ start: number; parts: Uint8Array[]; len: number }>) {
    const full = segs.filter((s) => s.len > 0);
    if (!full.length) return this.flushing;
    const put = (asBlob: boolean) =>
      tx('parts', 'readwrite', (t) => {
        const st = t.objectStore('parts');
        for (const s of full) st.put({ fileKey: this.fileKey, offset: s.start, blob: asBlob ? new Blob(s.parts as BlobPart[]) : concat(s.parts, s.len) } satisfies Part);
      });
    const write = async () => {
      if (IdbStore.blobs === false) return put(false);
      try {
        await put(true);
        IdbStore.blobs = true;
      } catch (e) {
        // WebKit private sessions refuse Blobs in IndexedDB but take ArrayBuffers. Another store
        // may have found that out meanwhile (blobs already false), so retry here too.
        if (IdbStore.blobs === true || isQuotaError(e)) throw e;
        await put(false);
        IdbStore.blobs = false;
      }
    };
    const p = this.flushing.then(write).catch((e) => {
      // Keep the bytes so a later flush can store them: the caller has not recorded them yet.
      this.segs.push(...full);
      throw e;
    });
    this.flushing = p.catch(() => {});
    return p;
  }
  async flush() {
    const segs = this.segs;
    this.segs = segs.filter((s) => s.len === 0);
    // Keep empty "continuation" segments so contiguous writes still coalesce.
    for (const s of segs) if (s.len > 0) this.segs.push({ start: s.start + s.len, parts: [], len: 0 });
    await this.putSegs(segs);
  }
  private async parts(lo: number, hi: number): Promise<Part[]> {
    return tx('parts', 'readonly', (t) => reqP(t.objectStore('parts').getAll(this.range(lo, hi)) as IDBRequest<Part[]>));
  }
  /** The piece that starts at or before `offset` (it may cover it), whatever its size. */
  private async partBefore(offset: number): Promise<Part | null> {
    return tx('parts', 'readonly', (t) => {
      const range = IDBKeyRange.bound([this.fileKey, 0], [this.fileKey, offset]);
      return new Promise<Part | null>((resolve, reject) => {
        const c = t.objectStore('parts').openCursor(range, 'prev');
        c.onsuccess = () => resolve((c.result?.value as Part | undefined) ?? null);
        c.onerror = () => reject(c.error);
      });
    });
  }
  async read(offset: number, length: number) {
    await this.flush();
    // Pieces can be any size (one stream read can be many MB), so find the piece covering
    // `offset` exactly instead of looking back a fixed distance.
    const first = await this.partBefore(offset);
    // Pieces after `offset` (none when the read is 1 byte: that key range would be empty).
    const rest = length > 1 ? await this.parts(offset + 1, offset + length) : [];
    const parts = first ? [first, ...rest.filter((p) => p.offset !== first.offset)] : rest;
    const out = new Uint8Array(length);
    let got = 0;
    for (const p of parts) {
      const a = Math.max(offset, p.offset);
      const b = Math.min(offset + length, p.offset + partSize(p));
      if (b <= a) continue;
      const bytes = p.blob instanceof Blob ? new Uint8Array(await p.blob.slice(a - p.offset, b - p.offset).arrayBuffer()) : new Uint8Array(p.blob, a - p.offset, b - a);
      out.set(bytes, a - offset);
      got += bytes.byteLength;
    }
    return got === length ? out : out.subarray(0, got);
  }
  async trim(start: number, end: number, keepUntil: number) {
    await this.flush();
    this.segs = this.segs.filter((s) => s.start < start || s.start >= end);
    await this.flushing;
    const parts = await this.parts(start, end);
    await tx('parts', 'readwrite', (t) => {
      const st = t.objectStore('parts');
      for (const p of parts) {
        if (p.offset >= keepUntil) st.delete([this.fileKey, p.offset]);
        else if (p.offset + partSize(p) > keepUntil) st.put({ ...p, blob: p.blob.slice(0, keepUntil - p.offset) });
      }
    });
  }
  async close() {
    await this.flush();
  }
  async file(name: string, type: string, total: number) {
    await this.flush();
    const parts = await this.parts(0, Infinity);
    const blobs: Blob[] = [];
    let pos = 0;
    for (const p of parts) {
      if (p.offset !== pos) throw new DOMException(`gap or overlap at ${pos}`, 'NotReadableError');
      blobs.push(partBlob(p));
      pos += partSize(p);
    }
    if (pos !== total) throw new DOMException(`stored size ${pos} != ${total}`, 'NotReadableError');
    return new File(blobs, name, { type });
  }
  async destroy() {
    this.segs = [];
    await this.flushing;
    await tx('parts', 'readwrite', (t) => void t.objectStore('parts').delete(this.range(0, Infinity)));
  }
}

function concat(parts: Uint8Array[], len: number): ArrayBuffer {
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out.buffer;
}

function isQuotaError(e: unknown): boolean {
  return e instanceof DOMException && (e.name === 'QuotaExceededError' || e.code === 22);
}
