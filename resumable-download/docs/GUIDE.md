# Usage guide

How to use `resumable-download` in an app: setup, the server side, integrity, UI, errors, options
and browser support. [API.md](../API.md) is the exact contract; this guide shows how to use it.

![Plain HTML demo, downloading four files from a misbehaving server](screenshots/html-chromium-1-downloading.png)

## Contents

1. [When to use it](#1-when-to-use-it)
2. [Install](#2-install)
3. [First download](#3-first-download)
4. [Check your server](#4-check-your-server)
5. [Integrity: sha256 and chunks](#5-integrity-sha256-and-chunks)
6. [Showing progress](#6-showing-progress)
7. [Resume after a reload](#7-resume-after-a-reload)
8. [Using the downloaded file](#8-using-the-downloaded-file)
9. [Errors](#9-errors)
10. [Options recipes](#10-options-recipes)
11. [Storage, quotas and eviction](#11-storage-quotas-and-eviction)
12. [Browser support](#12-browser-support)
13. [Testing](#13-testing)

## 1. When to use it

Use it when a web app must download large files (hundreds of MB to several GB) into browser
storage, and losing progress on a dropped connection or a closed tab is not acceptable. Typical
cases: AI model weights (GGUF, ONNX, safetensors), game or emulator assets, offline datasets.

You may not need it:

- **Small files.** If every file is under a few tens of MB, a plain `fetch` and the Cache API are
  enough: restarting a small file costs little.
- **You control the files and can split them.** Many small shards plus per-file resume is simpler.
  This library helps most when you cannot split the file, for example a model hosted by someone else.
- **The server does not support byte ranges.** Nothing on the client can resume then. The library
  still downloads the file and verifies it, but an interruption restarts it from 0.

## 2. Install

The package is not on npm yet. Build it and copy or pack it:

```sh
cd resumable-download
npm install
npm run build        # dist/index.js, dist/index.global.js, dist/react.js, dist/worker.js
npm pack             # resumable-download-0.1.0.tgz, installable with npm install ./resumable-download-0.1.0.tgz
```

| You use | Load |
|---|---|
| A bundler (Vite, webpack, esbuild, Next.js) | `import { createDownloadManager } from 'resumable-download'` |
| Plain HTML, ES modules | `import { createDownloadManager } from './dist/index.js'` |
| Plain HTML, classic script | `<script src="dist/index.global.js">`, then `ResumableDownload.createDownloadManager()` |
| React | also `import { useDownload } from 'resumable-download/react'` |

The page must be a secure context (`https://` or `http://localhost`).

**Content Security Policy.** By default the library starts its Web Worker from a `blob:` URL. If
your CSP forbids that (`worker-src` without `blob:`), serve `dist/worker.js` yourself and pass its URL:

```js
createDownloadManager({ workerUrl: '/assets/resumable-download-worker.js' });
```

## 3. First download

```js
import { createDownloadManager } from 'resumable-download';

const dm = createDownloadManager();          // one per app (or per namespace)
const job = dm.add({
  url: 'https://cdn.example.com/models/model-q4.gguf',
  sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  size: 2147483648,                          // optional; lets the quota check run before any request
});

job.subscribe((s) => console.log(s.status, s.bytesDone, '/', s.total));
await job.start();                           // resolves when the file is complete and verified
const file = await job.getFile();            // a File backed by browser storage
```

- `start()` resolves at `done` and rejects with a `DownloadError` at `error` or `canceled`. While a
  job is paused, the promise stays pending, and `resume()` continues the same promise.
- `pause()` resolves once every received byte is stored. `cancel()` deletes the stored data.
- The job's `id` defaults to the URL. Give an explicit `id` when the URL can change (signed URLs).

## 4. Check your server

Resuming needs the server's cooperation. Paste this into the browser console on your app's page:

```js
const url = 'https://cdn.example.com/models/model-q4.gguf';
const r = await fetch(url, { headers: { Range: 'bytes=0-0' } });
console.log(r.status, r.headers.get('content-range'), r.headers.get('etag'), r.headers.get('content-encoding'));
r.body?.cancel();
```

| You see | Meaning |
|---|---|
| `206 bytes 0-0/2147483648 "abc123" null` | Ideal: ranges work, the size is known, a strong ETag detects file changes |
| `200 ...` | The server ignores ranges: downloads work, but an interruption restarts from 0 |
| `206 null ...` on another origin | CORS hides `Content-Range`: add it to `Access-Control-Expose-Headers`, or pass `size` |
| ETag starting with `W/` | A weak ETag: `If-Range` cannot use it, but the library still compares it to notice a changed file |
| `gzip`, `br` or similar | Compression on the fly breaks ranges (see below) |
| `TypeError: Failed to fetch` in Chromium | Often the same compression problem: Chromium fails compressed responses to Range requests |

What to configure on servers you control:

- **Byte ranges.** Nginx, Apache, Caddy, S3, R2, GCS and most CDNs support them for static files.
- **Do not compress large binaries on the fly.** In nginx, keep `gzip_types` to text types. Already
  compressed formats (models, archives, media) gain nothing from it anyway.
- **CORS** for cross-origin files:
  `Access-Control-Allow-Origin: https://your.app`,
  `Access-Control-Allow-Headers: Range, If-Range` (preflight for the Range header) and
  `Access-Control-Expose-Headers: Content-Range, ETag, Last-Modified, Content-Disposition`.
  On S3, R2 and GCS these are the `AllowedHeaders` and `ExposeHeaders` of the bucket's CORS rules.
- **Redirects** (Hugging Face `resolve` URLs, signed CDN URLs) are followed. After the first
  redirect, later requests of the same run go straight to the final URL, and back to the original URL
  if that answers 401, 403, 404 or 410 (`reuseRedirectTarget`). Besides saving a round trip, this
  avoids a Firefox problem: aborting a request that followed a redirect does not close its
  connection, and stalled connections then use up Firefox's 6 connections per host.
- **Signed URLs that expire.** Use a stable `id` and add the job again with a fresh URL: the stored
  progress is kept as long as the file is the same.

```js
const job = dm.add({ id: 'model-q4', url: await getSignedUrl('model-q4.gguf') });
// later, after the URL expired:
dm.add({ id: 'model-q4', url: await getSignedUrl('model-q4.gguf') });
await job.start();
```

## 5. Integrity: sha256 and chunks

Without a hash, the library still checks size, `Content-Range`, ETag and `Last-Modified`, which catches
most server mistakes. A hash makes `done` mean the bytes match exactly.

- `sha256`: hash of the whole file. Checked at the end. A mismatch downloads the file again
  (`maxIntegrityRestarts`, default 1), then fails with `INTEGRITY`.
- `chunks`: one hash per chunk, checked as each chunk lands. Only a bad chunk is downloaded again.
  Better for multi-GB files: a corrupted byte costs one chunk, not the whole file.

Generate chunk hashes when you publish the file (Node):

```js
// node chunk-hashes.mjs model.gguf > model.gguf.chunks.json
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';

const CHUNK = 8 * 1024 * 1024;
const hashes = [];
const whole = createHash('sha256');
let h = createHash('sha256'), filled = 0;
for await (let buf of createReadStream(process.argv[2], { highWaterMark: 1 << 20 })) {
  whole.update(buf);
  while (buf.length) {
    const take = Math.min(CHUNK - filled, buf.length);
    h.update(buf.subarray(0, take));
    filled += take;
    buf = buf.subarray(take);
    if (filled === CHUNK) { hashes.push(h.digest('hex')); h = createHash('sha256'); filled = 0; }
  }
}
if (filled) hashes.push(h.digest('hex'));
console.log(JSON.stringify({ sha256: whole.digest('hex'), chunks: { size: CHUNK, sha256: hashes } }));
```

```js
const meta = await (await fetch('/models/model.gguf.chunks.json')).json();
dm.add({ url: '/models/model.gguf', sha256: meta.sha256, chunks: meta.chunks });
```

Hugging Face shows each LFS file's SHA-256 on its file page, so `sha256` works for hosted models
without computing anything.

## 6. Showing progress

`job.subscribe(fn)` calls `fn(state)` on every change, at most about 10 times a second for progress.
`job.getState()` returns the current state synchronously.

```js
{ id, url, status, bytesDone, total, speed, resumable, fileName, error }
// status: idle | queued | downloading | paused | verifying | done | error | canceled
```

- `total` is `null` until the size is known (for example a compressed response without
  `Content-Length`). Show an indeterminate bar then.
- `queued` means waiting for a connection slot, or for another tab that downloads the same `id`.
- `verifying` is hashing at the end. For multi-GB files it takes a few seconds.

**React**

```jsx
import { useMemo } from 'react';
import { createDownloadManager } from 'resumable-download';
import { useDownload } from 'resumable-download/react';

const dm = createDownloadManager(); // module level: one per app

function ModelDownload({ url, sha256 }) {
  const job = useMemo(() => dm.add({ url, sha256 }), [url, sha256]);
  const s = useDownload(job);
  if (!s) return null;
  return (
    <div>
      <progress max={s.total ?? 1} value={s.bytesDone} /> {s.status}
      {s.status === 'downloading'
        ? <button onClick={() => job.pause()}>Pause</button>
        : s.status !== 'done' && <button onClick={() => job.start().catch(() => {})}>Start</button>}
      {s.error && <p>{s.error.code}: {s.error.message}</p>}
    </div>
  );
}
```

Vue, Svelte, Solid, Angular: [examples/other-frameworks.md](../examples/other-frameworks.md). Each is
a few lines around `subscribe`.

![React demo after a reload: progress restored](screenshots/react-chromium-3-after-reload.png)

## 7. Resume after a reload

Progress survives reloads, closed tabs and browser restarts. On startup, add the same `id` again and
call `start()`:

```js
const dm = createDownloadManager();
for (const s of await dm.list()) {          // every job stored for this namespace
  if (s.status === 'done') continue;
  const job = dm.add({ id: s.id, url: s.url }); // restored with its progress
  // show it as paused, or continue at once:
  job.start().catch(() => {});
}
```

Pass the same `sha256`/`size`/`chunks` as before (or none). A different value means a different file,
and the stored data for that `id` is discarded.

Two tabs on the same `id` do not both download: one does, the other shows `queued` and mirrors its
progress (Web Locks plus BroadcastChannel).

## 8. Using the downloaded file

`getFile()` returns a `File` backed by browser storage (OPFS or IndexedDB), not by memory. Prefer APIs
that stream it:

```js
const file = await job.getFile();
file.stream();                                // ReadableStream, chunk by chunk
file.slice(start, end).arrayBuffer();         // random access
URL.createObjectURL(file);                    // <video src>, <img src>, a download link
await WebAssembly.instantiateStreaming(new Response(file, { headers: { 'Content-Type': 'application/wasm' } }), imports);
```

Avoid `await file.arrayBuffer()` on multi-GB files: it copies the whole file into memory.

The data stays stored until you delete it: `await dm.remove(id)` (or `job.cancel()`).

## 9. Errors

`start()` rejects with a `DownloadError` with a `code`; `state.error` holds `{ code, message }`.

| Code | Meaning | What an app usually does |
|---|---|---|
| `NETWORK` | Requests kept failing with no progress (`maxRetries`) | Offer "Retry": `start()` continues from the stored bytes |
| `HTTP_ERROR` | The server kept answering 404, 403, 500, ... | 401/403: refresh credentials or the signed URL, then add again |
| `NOT_RESUMABLE` | Ranges unusable and `whenNotResumable: 'error'` | Fix the server, or allow `'download-whole'` |
| `FILE_CHANGED` | The file kept changing on the server | Fetch new metadata (hash, size) and add again |
| `SIZE_MISMATCH` | Server size differs from `size` | Wrong file or stale metadata |
| `INTEGRITY` | Bytes do not match `sha256`/`chunks`, even after downloading again | Wrong hash, or the server serves different content |
| `QUOTA` | Not enough browser storage | Ask the user to free space; check `navigator.storage.estimate()` |
| `STORAGE` | Browser storage failed (private mode limits, disk errors) | Show the message; private windows can hold less |
| `CANCELED` | `cancel()` or `remove()` was called | Nothing |

## 10. Options recipes

Every decision has an option. Set them for the manager, or per job in `spec.options`
(full tables in [API.md](../API.md#createdownloadmanageroptions)).

```js
// Fail instead of falling back to a whole-file download when ranges do not work.
createDownloadManager({ whenNotResumable: 'error' });

// Slow or flaky mobile networks: smaller requests, patient retries.
createDownloadManager({ chunkSize: 2 * 1024 * 1024, connections: 2, maxRetries: 20, stallTimeout: 60000 });

// A CDN that rate-limits: fewer connections, and only retry 429 and 5xx.
createDownloadManager({ connections: 2, retryStatuses: ['5xx', 429] });

// No storage-persistence request (Firefox shows the user a permission prompt for it).
createDownloadManager({ requestPersistence: false });

// One job may use up to 6 connections, others keep the default.
dm.add({ url, options: { maxConnections: 6 } });

// A server that sends Content-Encoding values it did not really apply (e.g. stored, pre-encoded files).
createDownloadManager({ opaqueEncodings: ['x-custom'] });

// Send cookies to a cross-origin CDN.
createDownloadManager({ fetchOptions: { credentials: 'include' } });

// Separate apps on one origin.
createDownloadManager({ namespace: 'editor-assets' });

// Always ask the original URL, even after a redirect (for example a redirect that must be
// re-evaluated per request).
createDownloadManager({ reuseRedirectTarget: false });
```

Invalid values and unknown option names throw a `TypeError` at once.

## 11. Storage, quotas and eviction

| Browser | Space per site (approximate) | Notes |
|---|---|---|
| Chrome, Edge | up to about 60% of the disk | Best-effort data can be evicted under storage pressure unless persisted |
| Firefox | 10% of the disk, at most 10 GiB, best-effort; 50% when persisted | `persist()` shows a permission prompt |
| Safari | about 60% of the disk in the browser, less in apps using WKWebView | Deletes script-written data of sites not visited for 7 days |

- With `size` given (or once the server reports it), the library checks
  `navigator.storage.estimate()` first and fails early with `QUOTA` instead of halfway.
- `requestPersistence` (default on) asks for persistent storage before the first download, which
  protects downloads from eviction where the browser grants it.
- Private windows usually have much less space and lose everything when closed.

## 12. Browser support

Tested in Playwright's Chromium, Firefox and WebKit builds on Linux, each with a normal profile and
with a private session:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| Storage used | OPFS | OPFS | OPFS; IndexedDB in private sessions |
| Adversarial suite (69 scenarios) | 69/69 | 68 pass, 1 skipped* | 67 pass, 1 skipped, 2 GB stops with `QUOTA`* |
| Fuzzer, final batches on fresh seeds | 210/210 | 80/80 | 100/100 |
| Option checks | 14/14 | | |
| Compressed response to a Range request | fails the request (handled) | decoded | decoded |
| `navigator.onLine` in workers (Playwright offline emulation) | accurate | stays `true` (the page forwards it) | accurate |
| Locked OPFS file error | `NoModificationAllowedError` | `NoModificationAllowedError` | `InvalidStateError` |

\* see [Testing](#13-testing). Not tested: Safari itself (its 7-day deletion and quota prompts),
mobile browsers, Electron and WKWebView apps.

![WebKit: all four files done and verified](screenshots/html-webkit-4-done.png)

## 13. Testing

All tests run headless with Playwright. Firefox and WebKit need
`npx playwright install firefox webkit` (plus `npx playwright install-deps` on Linux).

| Command | What it checks |
|---|---|
| `cd test-harness && node run.js [--browser firefox]` | 69 adversarial scenarios, written blind from API.md: drops, stalls, 5xx/429, ignored or wrong ranges, gzip, file swaps, corruption, crashes, quota |
| `node test/engines.cjs` | Each engine, normal profile and private session: storage backends, gzip, parallel downloads through a cutting proxy, pause/reload/resume |
| `node test/options.cjs` | Every judgement-call option changes behaviour |
| `node fuzz/run.js --runs 200 [--browser webkit]` | Randomized servers, faults, options and user actions, written blind; failures print a seed to replay |
| `node demo/screenshots.cjs` | Screenshots of the demo apps in all three engines (docs/screenshots) |
| `node demo/record.cjs` | Videos of the demo apps |

In Firefox and WebKit, one scenario is skipped because it fakes a small quota through a
Chromium-only DevTools call. In WebKit, the 2 GB scenario stops with `QUOTA`: this WebKit build
allows 1 GiB per site, and the library correctly refuses before downloading.
