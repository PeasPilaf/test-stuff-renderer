import { useMemo, useRef, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createDownloadManager } from '../../src/index';
import { useDownload } from '../../src/react';

const fmt = (n) => (n == null ? '?' : n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : (n / 1e6).toFixed(1) + ' MB');
const files = JSON.parse(new URLSearchParams(location.search).get('files') || '[]');
const dm = createDownloadManager({ namespace: 'demo-react' });

function Job({ spec }) {
  const job = useMemo(() => dm.add(spec), [spec]);
  const s = useDownload(job);
  const [log, setLog] = useState([]);
  const last = useRef('');
  const logRef = useRef(null);
  useEffect(() => {
    if (!s) return;
    const line = `${s.status}${s.error && s.status === 'error' ? ' ' + s.error.code : ''}`;
    if (line !== last.current) {
      last.current = line;
      setLog((l) => [...l, `${new Date().toLocaleTimeString()} ${line} @ ${fmt(s.bytesDone)}`]);
    }
  }, [s]);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = 1e9; }, [log]);
  if (!s) return null;
  const active = ['downloading', 'queued', 'verifying'].includes(s.status);
  return (
    <div className="job">
      <div className="row">
        <span className="label">{spec.label || spec.url}</span>
        <span className={'pill ' + s.status}>{s.status}</span>
        <button disabled={active || s.status === 'done'} onClick={() => job.start().catch(() => {})}>Start</button>
        <button disabled={!['downloading', 'queued'].includes(s.status)} onClick={() => job.pause()}>Pause</button>
        <button onClick={() => job.cancel()}>Cancel</button>
      </div>
      {s.total == null && s.status !== 'done' ? <progress /> : <progress max={s.total || 1} value={s.status === 'done' ? s.total || 1 : s.bytesDone} />}
      <div className="meta">
        {fmt(s.bytesDone)} / {fmt(s.total)} · {(s.speed / 1e6).toFixed(1)} MB/s · ranges: {String(s.resumable ?? '?')}
        {s.status === 'done' && spec.sha256 ? ' · SHA-256 verified ✓' : ''}
      </div>
      {s.status === 'error' && s.error && <div className="err">{s.error.code}: {s.error.message}</div>}
      <div className="log" ref={logRef}>{log.map((l, i) => <div key={i}>{l}</div>)}</div>
    </div>
  );
}

function App() {
  return (
    <>
      <h1>React demo</h1>
      <p className="sub">The same core library; React only adds the <code>useDownload</code> hook.</p>
      <div className="bar">
        <button id="all" onClick={() => files.forEach((f) => dm.get(f.id ?? new URL(f.url, location.href).href)?.start().catch(() => {}))}>Start all</button>
        <button id="pauseAll" onClick={() => files.forEach((f) => dm.get(f.id ?? new URL(f.url, location.href).href)?.pause())}>Pause all</button>
        <button id="reload" onClick={() => location.reload()}>Reload page</button>
      </div>
      {files.map((f) => <Job key={f.id ?? f.url} spec={f} />)}
    </>
  );
}

window.demo = { dm };
createRoot(document.getElementById('root')).render(<App />);
