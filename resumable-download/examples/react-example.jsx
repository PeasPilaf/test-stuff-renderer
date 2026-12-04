// React: the core is framework-free; resumable-download/react only adds a hook.
import { useMemo } from 'react';
import { createDownloadManager } from 'resumable-download';
import { useDownload } from 'resumable-download/react';

const dm = createDownloadManager(); // one per app

export function ModelDownload({ url, sha256 }) {
  const job = useMemo(() => dm.add({ url, sha256 }), [url, sha256]);
  const s = useDownload(job);
  if (!s) return null;
  return (
    <div>
      <progress max={s.total ?? 1} value={s.bytesDone} /> {s.status}
      {s.status === 'downloading' ? <button onClick={() => job.pause()}>Pause</button>
        : s.status !== 'done' ? <button onClick={() => job.start().catch(() => {})}>Start</button> : null}
      {s.error && <p>{s.error.code}: {s.error.message}</p>}
    </div>
  );
}
