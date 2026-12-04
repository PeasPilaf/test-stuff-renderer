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

export interface DownloadSpec {
  url: string;
  id?: string;
  size?: number;
  sha256?: string;
  chunks?: ChunkHashes;
  headers?: Record<string, string>;
  fileName?: string;
}

export interface ManagerOptions {
  /** Max parallel HTTP requests across all jobs of this manager. Default 4. */
  connections?: number;
  /** Bytes per range request. Default 8 MiB. */
  chunkSize?: number;
  /** Consecutive failed attempts with no progress before a job errors. Default 8. */
  maxRetries?: number;
  /** Ms without receiving bytes before a request is aborted and retried. Default 30000. */
  stallTimeout?: number;
  /** Where file data is kept. Default 'auto' (OPFS when usable, else IndexedDB). */
  storage?: 'auto' | 'opfs' | 'idb';
  /** Call navigator.storage.persist() before the first download. Default true. */
  requestPersistence?: boolean;
  /** URL of dist/worker.js. Default: the worker is built from a blob: URL. */
  workerUrl?: string | URL;
  /** Separates stored data of independent managers on one origin. Default 'default'. */
  namespace?: string;
}

export type ResolvedOptions = Required<Omit<ManagerOptions, 'workerUrl'>>;

export const DEFAULT_OPTIONS: ResolvedOptions = {
  connections: 4,
  chunkSize: 8 * 1024 * 1024,
  maxRetries: 8,
  stallTimeout: 30000,
  storage: 'auto',
  requestPersistence: true,
  namespace: 'default',
};

export class DownloadError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'DownloadError';
    this.code = code;
  }
}
