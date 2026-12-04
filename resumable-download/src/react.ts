// Optional React binding. The core library has no React dependency; this file only adapts
// job.subscribe/job.getState to React's external-store hook.
import { useSyncExternalStore } from 'react';
import type { DownloadJob, JobState } from './index';

const noopSubscribe = () => () => {};
const nullState = () => null;

/** Re-renders when the job's state changes. Pass null/undefined while there is no job. */
export function useDownload(job: DownloadJob | null | undefined): JobState | null {
  return useSyncExternalStore(
    job ? (cb) => job.subscribe(cb) : noopSubscribe,
    job ? () => job.getState() : nullState,
    nullState,
  );
}
