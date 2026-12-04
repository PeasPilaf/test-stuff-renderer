// Messages between the page (index.ts) and the worker (worker/main.ts).
import type { DownloadSpec, JobState, ResolvedOptions } from './types';

export type ToWorker =
  | { t: 'init'; options: ResolvedOptions }
  | { t: 'add'; rid: number; spec: DownloadSpec & { id: string } }
  | { t: 'start'; rid: number; id: string }
  | { t: 'pause'; rid: number; id: string }
  | { t: 'cancel'; rid: number; id: string }
  | { t: 'getFile'; rid: number; id: string }
  | { t: 'list'; rid: number }
  | { t: 'remove'; rid: number; id: string }
  | { t: 'shutdown'; rid: number }
  /** The page's online status (Firefox does not update navigator.onLine inside workers). */
  | { t: 'online'; online: boolean };

export type FromWorker =
  | { t: 'state'; state: JobState }
  | { t: 'reply'; rid: number; ok: true; value?: unknown }
  | { t: 'reply'; rid: number; ok: false; error: { code: string; message: string } };
