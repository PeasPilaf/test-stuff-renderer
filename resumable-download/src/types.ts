export type JobStatus =
  | 'idle'
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'verifying'
  | 'done'
  | 'error'
  | 'canceled';

export type ErrorCode =
  | 'NOT_RESUMABLE'
  | 'HTTP_ERROR'
  | 'NETWORK'
  | 'INTEGRITY'
  | 'SIZE_MISMATCH'
  | 'QUOTA'
  | 'FILE_CHANGED'
  | 'STORAGE'
  | 'CANCELED'
  | 'NOT_DONE';

export interface JobState {
  id: string;
  url: string;
  status: JobStatus;
  /** Bytes durably stored so far. */
  bytesDone: number;
  /** File size when known. */
  total: number | null;
  /** Bytes per second, smoothed; 0 when not downloading. */
  speed: number;
  /** Whether the server supports byte ranges; null until known. */
  resumable: boolean | null;
  fileName: string | null;
  error: { code: string; message: string } | null;
}

export interface ChunkHashes {
  /** Chunk size in bytes. The last chunk may be shorter. */
  size: number;
  /** Lowercase hex SHA-256 of each chunk, in order. */
  sha256: string[];
}

/** A status code, or a whole class written as '4xx' / '5xx'. */
export type StatusMatcher = number | '4xx' | '5xx';

/**
 * Behaviour the library would otherwise have to assume. Every field has a default and can be set
 * per manager (createDownloadManager) and overridden per job (spec.options).
 */
export interface DownloadPolicy {
  // --- retries -----------------------------------------------------------------------------
  /** Consecutive failed attempts with no progress before a job errors. Default 8. */
  maxRetries: number;
  /** Ms without receiving any bytes (headers included) before a request is aborted and retried. Default 30000. */
  stallTimeout: number;
  /** Error statuses that are retried up to maxRetries. Default ['5xx', 408, 425, 429]. */
  retryStatuses: StatusMatcher[];
  /** Attempts allowed for any other error status (404, 403, 401...) before the job errors. 1 = fail at once. Default 3. */
  otherStatusAttempts: number;
  /** Backoff before attempt n: min(backoffMax, backoffInitial * backoffMultiplier^(n-1)), ± backoffJitter (0..1). */
  backoffInitial: number; // default 250
  backoffMax: number; // default 15000
  backoffMultiplier: number; // default 2
  backoffJitter: number; // default 0.5
  /** Wait as long as a Retry-After header says (capped by maxRetryAfter). Default true. */
  respectRetryAfter: boolean;
  /** Longest Retry-After wait honoured, ms. Default 60000. */
  maxRetryAfter: number;
  /** Do not send requests while navigator.onLine is false. Default true. */
  waitForOnline: boolean;

  // --- servers and byte ranges --------------------------------------------------------------
  /**
   * What to do when byte ranges cannot be used (server ignores them, compresses on the fly, or
   * answers ranges wrongly): 'download-whole' fetches the file in one request (an interruption
   * restarts it from 0); 'error' fails the job with NOT_RESUMABLE. Default 'download-whole'.
   */
  whenNotResumable: 'download-whole' | 'error';
  /**
   * Range requests that fail before any response arrives, in a row, before one request without
   * Range is tried. (Chromium fails any compressed response to a Range request this way.)
   * 0 = never try a request without Range. Default 2.
   */
  plainRequestAfter: number;
  /** Wrong answers to range requests in a row (200, wrong Content-Range...) before ranges count as unusable. Default 4. */
  maxBadRangeResponses: number;
  /**
   * Content-Encoding values to treat as plain bytes: the browser does not decode them, so byte
   * ranges over them are consistent. Any other non-identity encoding makes ranges unusable. Default [].
   */
  opaqueEncodings: string[];
  /** Accept 206 responses whose Content-Range is unreadable (CORS) when spec.size is given. Default true. */
  allowHiddenContentRange: boolean;
  /**
   * After a redirect, send later requests of the same run straight to the final URL, and go back to
   * the original URL if it answers 401, 403, 404 or 410 (an expired signed URL). Saves a round trip
   * per request, and Firefox does not close the connection of an aborted request that followed a
   * redirect, which can use up its connections per host. Default true.
   */
  reuseRedirectTarget: boolean;

  // --- detecting a changed file -----------------------------------------------------------
  /** Treat a different ETag as a changed file. Default true. */
  compareETag: boolean;
  /** Treat a different Last-Modified as a changed file (only when there are no ETags). Default true. */
  compareLastModified: boolean;
  /** Send If-Range with a strong ETag. Default true. */
  sendIfRange: boolean;
  /** Restarts after the file changed on the server before the job errors with FILE_CHANGED. 0 = error at once. Default 3. */
  maxFileChanges: number;

  // --- integrity ----------------------------------------------------------------------------
  /** Full re-downloads after a whole-file sha256 mismatch before INTEGRITY. Default 1. */
  maxIntegrityRestarts: number;
  /** Re-downloads of one chunk failing its spec.chunks hash before INTEGRITY. Default 2. */
  maxChunkRepairs: number;

  // --- adapting to the network --------------------------------------------------------------
  /** Shrink the bytes asked per request when transfers keep getting cut; grow back on success. Default true. */
  adaptiveRequestSize: boolean;
  /** Smallest request size, bytes. Default 131072. */
  minRequestSize: number;
  /** Divide the request size by this after a cut transfer. Default 4. */
  requestSizeShrink: number;
  /** Full-size successes in a row before the request size doubles again. Default 3. */
  requestSizeGrowAfter: number;
  /** Halve this job's connections after a failure; add one back after 2 successes. Default true. */
  adaptiveConnections: boolean;

  // --- storage and events -----------------------------------------------------------------
  /** Ms between durable progress checkpoints. Lower = less re-downloaded after a crash. Default 250. */
  checkpointInterval: number;
  /** Check navigator.storage.estimate() before starting and fail early with QUOTA. Default true. */
  checkQuota: boolean;
  /** Reserve the full file size in OPFS up front. Default true. */
  preallocate: boolean;
  /** Minimum ms between progress events. Default 100. */
  progressInterval: number;

  // --- HTTP ---------------------------------------------------------------------------------
  /** Passed to fetch(). Default { cache: 'no-store', credentials: 'same-origin', redirect: 'follow' }. */
  fetchOptions: Pick<RequestInit, 'cache' | 'credentials' | 'redirect' | 'referrerPolicy' | 'mode'> & {
    priority?: 'high' | 'low' | 'auto';
  };
}

/** Per-job options: any policy field, plus per-job sizing. */
export interface JobOptions extends Partial<DownloadPolicy> {
  /** Bytes per chunk for this job (fixed once the job has stored data). Default: the manager's chunkSize. */
  chunkSize?: number;
  /** Most connections this job may use at once. Default: the manager's maxConnectionsPerJob. */
  maxConnections?: number;
}

export interface DownloadSpec {
  url: string;
  id?: string;
  size?: number;
  sha256?: string;
  chunks?: ChunkHashes;
  headers?: Record<string, string>;
  fileName?: string;
  /** Overrides of the manager's options for this job. */
  options?: JobOptions;
}

export interface ManagerOptions extends Partial<DownloadPolicy> {
  /** Max parallel HTTP requests across all jobs of this manager. Default 4. */
  connections?: number;
  /** Max parallel requests per job. Default: same as connections. */
  maxConnectionsPerJob?: number;
  /** Bytes per range request. Default 8 MiB. */
  chunkSize?: number;
  /** Where file data is kept. 'auto': OPFS when usable, else IndexedDB. Default 'auto'. */
  storage?: 'auto' | 'opfs' | 'idb';
  /** Call navigator.storage.persist() before the first download. Default true. */
  requestPersistence?: boolean;
  /** How a freed connection is handed out: 'fair' (to the job holding fewest) or 'fifo'. Default 'fair'. */
  scheduling?: 'fair' | 'fifo';
  /** Use a Web Lock so only one tab downloads a given id. Default true. */
  crossTabLock?: boolean;
  /** URL of dist/worker.js. Default: the worker is built from a blob: URL. */
  workerUrl?: string | URL;
  /** Separates stored data of independent managers on one origin. Default 'default'. */
  namespace?: string;
}

export type ResolvedOptions = DownloadPolicy & {
  connections: number;
  maxConnectionsPerJob: number;
  chunkSize: number;
  storage: 'auto' | 'opfs' | 'idb';
  requestPersistence: boolean;
  scheduling: 'fair' | 'fifo';
  crossTabLock: boolean;
  namespace: string;
};

export const DEFAULT_POLICY: DownloadPolicy = {
  maxRetries: 8,
  stallTimeout: 30000,
  retryStatuses: ['5xx', 408, 425, 429],
  otherStatusAttempts: 3,
  backoffInitial: 250,
  backoffMax: 15000,
  backoffMultiplier: 2,
  backoffJitter: 0.5,
  respectRetryAfter: true,
  maxRetryAfter: 60000,
  waitForOnline: true,
  whenNotResumable: 'download-whole',
  plainRequestAfter: 2,
  maxBadRangeResponses: 4,
  opaqueEncodings: [],
  allowHiddenContentRange: true,
  reuseRedirectTarget: true,
  compareETag: true,
  compareLastModified: true,
  sendIfRange: true,
  maxFileChanges: 3,
  maxIntegrityRestarts: 1,
  maxChunkRepairs: 2,
  adaptiveRequestSize: true,
  minRequestSize: 128 * 1024,
  requestSizeShrink: 4,
  requestSizeGrowAfter: 3,
  adaptiveConnections: true,
  checkpointInterval: 250,
  checkQuota: true,
  preallocate: true,
  progressInterval: 100,
  fetchOptions: { cache: 'no-store', credentials: 'same-origin', redirect: 'follow' },
};

export const DEFAULT_OPTIONS: Omit<ResolvedOptions, 'maxConnectionsPerJob'> & { maxConnectionsPerJob?: number } = {
  ...DEFAULT_POLICY,
  connections: 4,
  chunkSize: 8 * 1024 * 1024,
  storage: 'auto',
  requestPersistence: true,
  scheduling: 'fair',
  crossTabLock: true,
  namespace: 'default',
};

const POLICY_KEYS = Object.keys(DEFAULT_POLICY) as (keyof DownloadPolicy)[];

/** Validates and fills in defaults. Throws TypeError for invalid values. */
export function resolveOptions(o: ManagerOptions): ResolvedOptions {
  const { workerUrl: _w, ...rest } = o;
  const r = { ...DEFAULT_OPTIONS, ...definedOnly(rest) } as ResolvedOptions;
  r.fetchOptions = { ...DEFAULT_POLICY.fetchOptions, ...(o.fetchOptions ?? {}) };
  r.maxConnectionsPerJob ??= r.connections;
  checkPolicy(r, 'options');
  positiveInt(r.connections, 'connections');
  positiveInt(r.maxConnectionsPerJob, 'maxConnectionsPerJob');
  positiveInt(r.chunkSize, 'chunkSize');
  oneOf(r.storage, ['auto', 'opfs', 'idb'], 'storage');
  oneOf(r.scheduling, ['fair', 'fifo'], 'scheduling');
  return r;
}

/** Merges per-job options over the manager's. */
export function jobPolicy(base: ResolvedOptions, o: JobOptions | undefined): ResolvedOptions & { maxConnections: number } {
  const merged = { ...base, ...definedOnly(o ?? {}) } as ResolvedOptions & { maxConnections: number };
  merged.fetchOptions = { ...base.fetchOptions, ...(o?.fetchOptions ?? {}) };
  merged.maxConnections = Math.min(o?.maxConnections ?? base.maxConnectionsPerJob, base.connections);
  return merged;
}

export function validateJobOptions(o: JobOptions | undefined) {
  if (!o) return;
  const known = new Set<string>([...POLICY_KEYS, 'chunkSize', 'maxConnections']);
  for (const k of Object.keys(o)) if (!known.has(k)) throw new TypeError(`unknown job option '${k}'`);
  checkPolicy({ ...DEFAULT_POLICY, ...definedOnly(o) } as DownloadPolicy, 'spec.options');
  if (o.chunkSize !== undefined) positiveInt(o.chunkSize, 'spec.options.chunkSize');
  if (o.maxConnections !== undefined) positiveInt(o.maxConnections, 'spec.options.maxConnections');
}

function checkPolicy(p: DownloadPolicy, where: string) {
  for (const k of ['maxRetries', 'otherStatusAttempts', 'plainRequestAfter', 'maxBadRangeResponses', 'maxFileChanges', 'maxIntegrityRestarts', 'maxChunkRepairs', 'requestSizeGrowAfter'] as const)
    nonNegInt(p[k], `${where}.${k}`);
  for (const k of ['stallTimeout', 'backoffInitial', 'backoffMax', 'maxRetryAfter', 'checkpointInterval', 'progressInterval', 'minRequestSize'] as const)
    nonNeg(p[k], `${where}.${k}`);
  if (!(p.backoffMultiplier >= 1)) throw new TypeError(`${where}.backoffMultiplier must be >= 1`);
  if (!(p.requestSizeShrink >= 1)) throw new TypeError(`${where}.requestSizeShrink must be >= 1`);
  if (!(p.backoffJitter >= 0 && p.backoffJitter <= 1)) throw new TypeError(`${where}.backoffJitter must be between 0 and 1`);
  if (p.otherStatusAttempts < 1) throw new TypeError(`${where}.otherStatusAttempts must be at least 1`);
  oneOf(p.whenNotResumable, ['download-whole', 'error'], `${where}.whenNotResumable`);
  if (!Array.isArray(p.retryStatuses) || !p.retryStatuses.every((s) => s === '4xx' || s === '5xx' || (Number.isInteger(s) && (s as number) >= 100)))
    throw new TypeError(`${where}.retryStatuses must contain status numbers, '4xx' or '5xx'`);
  if (!Array.isArray(p.opaqueEncodings) || !p.opaqueEncodings.every((s) => typeof s === 'string'))
    throw new TypeError(`${where}.opaqueEncodings must be an array of strings`);
}

function definedOnly<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
function positiveInt(v: number, name: string) {
  if (!Number.isInteger(v) || v < 1) throw new TypeError(`${name} must be a positive integer`);
}
function nonNegInt(v: number, name: string) {
  if (!Number.isInteger(v) || v < 0) throw new TypeError(`${name} must be a non-negative integer`);
}
function nonNeg(v: number, name: string) {
  if (typeof v !== 'number' || !(v >= 0)) throw new TypeError(`${name} must be a non-negative number`);
}
function oneOf(v: string, ok: string[], name: string) {
  if (!ok.includes(v)) throw new TypeError(`${name} must be one of ${ok.map((x) => `'${x}'`).join(', ')}`);
}

export class DownloadError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'DownloadError';
    this.code = code;
  }
}
