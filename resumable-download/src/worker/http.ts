// HTTP helpers: per-request abort/stall control, body pumping, header parsing.

/** Transient: no bytes arrived within stallTimeout. */
export class StallError extends Error {
  constructor() {
    super('connection stalled');
    this.name = 'StallError';
  }
}

/** Transient or hard depending on status. */
export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number | null,
  ) {
    super(`HTTP ${status}`);
    this.name = 'HttpStatusError';
  }
}

/** The file on the server is not the file we were downloading. Progress must be discarded. */
export class FileChangedError extends Error {
  constructor(why: string) {
    super(`file changed on server: ${why}`);
    this.name = 'FileChangedError';
  }
}

/** The server answered a range request with something other than the requested range. */
export class BadRangeError extends Error {
  constructor(why: string) {
    super(`unusable range response: ${why}`);
    this.name = 'BadRangeError';
  }
}

/** Byte ranges cannot be used with this server; fall back to whole-file download. */
export class RangeUnusableError extends Error {
  constructor(why: string) {
    super(`byte ranges unusable: ${why}`);
    this.name = 'RangeUnusableError';
  }
}

/** The response body ended before the expected length. Transient. */
export class TruncatedError extends Error {
  constructor(got: number, want: number) {
    super(`response truncated: got ${got} of ${want} bytes`);
    this.name = 'TruncatedError';
  }
}

/** Reported size differs from spec.size. Counts as a hard failure. */
export class SizeMismatchError extends Error {
  constructor(got: number, want: number) {
    super(`server size ${got} differs from expected size ${want}`);
    this.name = 'SizeMismatchError';
  }
}

/** One request: aborts with the job, and aborts itself when no bytes arrive for stallMs. */
export class Req {
  private ac = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  reason: unknown = undefined;
  private onParent = () => this.abort(this.parent.reason);

  constructor(
    private parent: AbortSignal,
    private stallMs: number,
  ) {
    if (parent.aborted) this.abort(parent.reason);
    else parent.addEventListener('abort', this.onParent, { once: true });
    this.touch();
  }
  get signal() {
    return this.ac.signal;
  }
  touch() {
    clearTimeout(this.timer);
    if (!this.ac.signal.aborted) this.timer = setTimeout(() => this.abort(new StallError()), this.stallMs);
  }
  abort(reason: unknown) {
    if (this.reason === undefined) this.reason = reason;
    clearTimeout(this.timer);
    this.ac.abort(reason);
  }
  /**
   * Done with this request. Also aborts it: cancelling only the body stream leaves the connection
   * open in Firefox, which then keeps receiving a response nobody reads. Aborting a request whose
   * body was fully read changes nothing.
   */
  dispose() {
    clearTimeout(this.timer);
    this.parent.removeEventListener('abort', this.onParent);
    if (!this.ac.signal.aborted) this.ac.abort(new DOMException('request no longer needed', 'AbortError'));
  }
  /** The real cause of a failure: our abort reason if we aborted, else the thrown error. */
  cause(e: unknown): unknown {
    return this.reason !== undefined ? this.reason : e;
  }
}

/**
 * Reads the body, calling onData for each piece. onData returns false to stop reading
 * (the rest of the body is discarded and the connection dropped).
 */
export async function pump(
  res: Response,
  req: Req,
  onData: (d: Uint8Array) => boolean | Promise<boolean>,
): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      req.touch();
      if (!value || value.byteLength === 0) continue;
      if (!(await onData(value))) {
        reader.cancel().catch(() => {});
        return;
      }
    }
  } catch (e) {
    throw req.cause(e);
  } finally {
    req.dispose();
  }
}

export function discard(res: Response) {
  res.body?.cancel().catch(() => {});
}

export interface ContentRange {
  start: number;
  end: number;
  total: number | null;
}

/** Parses `bytes 0-99/1000`, `bytes 0-99/*`, `bytes *\/1000` (start=-1). */
export function parseContentRange(h: string | null): ContentRange | null {
  if (!h) return null;
  let m = /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(h);
  if (m) return { start: +m[1], end: +m[2], total: m[3] === '*' ? null : +m[3] };
  m = /^\s*bytes\s+\*\/(\d+)\s*$/i.exec(h);
  if (m) return { start: -1, end: -1, total: +m[1] };
  return null;
}

export function retryAfterMs(res: Response): number | null {
  const h = res.headers.get('retry-after');
  if (!h) return null;
  const s = Number(h);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const d = Date.parse(h);
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : null;
}

/** True when the body is transformed (gzip, br...), so byte offsets don't match the file. */
export function isEncoded(res: Response, opaque: string[] = []): boolean {
  const ce = res.headers.get('content-encoding');
  if (!ce) return false;
  // "gzip, br" lists every coding applied; all of them must be harmless.
  return ce
    .split(',')
    .map((c) => c.trim().toLowerCase())
    .some((c) => c && c !== 'identity' && !opaque.some((o) => o.toLowerCase() === c));
}

/** Does `status` match any of '4xx', '5xx' or exact codes? */
export function statusMatches(status: number, list: Array<number | '4xx' | '5xx'>): boolean {
  return list.some((m) => (m === '4xx' ? status >= 400 && status < 500 : m === '5xx' ? status >= 500 && status < 600 : m === status));
}

export function isStrongEtag(etag: string | null): etag is string {
  return !!etag && !/^\s*W\//.test(etag) && /^\s*".*"\s*$/.test(etag);
}

export function etagCore(etag: string): string {
  return etag.trim().replace(/^W\//, '');
}

export function contentLength(res: Response): number | null {
  const h = res.headers.get('content-length');
  if (h == null || !/^\s*\d+\s*$/.test(h)) return null;
  return +h;
}

export function fileNameFrom(res: Response | null, url: string): string {
  const cd = res?.headers.get('content-disposition');
  if (cd) {
    const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(cd);
    if (star) {
      try {
        return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
      } catch {}
    }
    const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/.exec(cd);
    if (plain) {
      const v = (plain[2] ?? plain[1]).trim();
      if (v) return v;
    }
  }
  try {
    const p = new URL(url).pathname.split('/').filter(Boolean).pop();
    if (p) return decodeURIComponent(p);
  } catch {}
  return 'download';
}
