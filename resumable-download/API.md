# resumable-download: public API contract

A framework-agnostic browser library that downloads large files (hundreds of MB to several GB)
into browser storage with pause, resume (also across page reloads and browser restarts),
retries, and integrity checking. It has no UI and no framework dependency.

This file is the contract. Anything not written here is an implementation detail.

## Builds

After `npm run build` in `resumable-download/`:

| File | Use |
|---|---|
| `dist/index.js` | ES module: `import { createDownloadManager } from './dist/index.js'` |
| `dist/index.global.js` | Classic `<script>`: exposes `window.ResumableDownload.createDownloadManager` |
| `dist/react.js` | Optional ES module with a React hook (`useDownload`); React is a peer dependency |
| `dist/worker.js` | The worker script, for pages whose CSP forbids `blob:` workers (see `workerUrl`) |

The library runs its network and storage work in a dedicated Web Worker. It must be loaded from
a page served over `http://localhost` or `https://` (a secure context).

## createDownloadManager(options?)

```js
const dm = createDownloadManager({
  connections: 4,          // max parallel HTTP requests across all jobs of this manager
  chunkSize: 8 * 1024 * 1024, // bytes per range request
  maxRetries: 8,           // consecutive failed attempts with no progress before a job errors
  stallTimeout: 30000,     // ms without receiving any bytes before a request is aborted and retried
  storage: 'auto',         // 'auto' | 'opfs' | 'idb'
  requestPersistence: true,// call navigator.storage.persist() before the first download
  workerUrl: undefined,    // URL of dist/worker.js; default builds the worker from a blob: URL
  namespace: 'default',    // separates the stored data of independent managers on one origin
});
```

All options are optional.

### Manager methods

| Method | Returns | Notes |
|---|---|---|
| `dm.add(spec)` | `DownloadJob` | Creates a job, or returns the existing job with the same `id`. If data for that `id` was stored earlier (even by a previous page load), the job is restored with its progress. |
| `dm.get(id)` | `DownloadJob \| undefined` | Jobs added in this page load. |
| `dm.list()` | `Promise<JobState[]>` | Every job stored for this namespace, including ones from earlier page loads. |
| `dm.remove(id)` | `Promise<void>` | Cancels the job if running and deletes its stored data. |
| `dm.destroy()` | `void` | Stops all jobs (keeping their stored progress) and terminates the worker. |

### spec (argument to `dm.add`)

```js
dm.add({
  url: 'https://cdn.example.com/model.bin', // required; relative URLs are resolved against the page
  id: 'model-v3',        // optional; defaults to the absolute URL
  size: 1234567890,      // optional expected size in bytes
  sha256: 'ab12…',       // optional expected SHA-256 of the whole file, lowercase hex
  chunks: { size: 8388608, sha256: ['…', '…'] }, // optional per-chunk SHA-256 list for chunks of `size` bytes (last may be shorter)
  headers: { Authorization: 'Bearer …' },         // optional extra request headers
  fileName: 'model.bin', // optional; default from Content-Disposition or the URL
});
```

Calling `dm.add` again with an existing `id` and a different `url` keeps the stored progress and
uses the new URL from then on (for example, a refreshed signed URL), as long as the file on the
server is still the same file.

## DownloadJob

| Member | Returns | Notes |
|---|---|---|
| `job.id` | `string` | |
| `job.start()` | `Promise<void>` | Starts or continues. Resolves when the job reaches `done`. Rejects with a `DownloadError` if it reaches `error` or `canceled`. While paused, the promise stays pending. Calling it again returns the same pending promise. |
| `job.pause()` | `Promise<void>` | Stops network activity. Resolves once all received bytes are durably stored. |
| `job.resume()` | `Promise<void>` | Same as `start()`. |
| `job.cancel()` | `Promise<void>` | Stops the job and deletes its stored data. Status becomes `canceled`. |
| `job.getState()` | `JobState` | Current snapshot; synchronous. |
| `job.subscribe(fn)` | `() => void` | Calls `fn(state)` on every change (at most about 10 times a second for progress). Returns an unsubscribe function. Does not call `fn` immediately. |
| `job.getFile()` | `Promise<File>` | Only when `done`. The complete file, backed by browser storage. |

### JobState

```ts
{
  id: string,
  url: string,
  status: 'idle' | 'queued' | 'downloading' | 'paused' | 'verifying' | 'done' | 'error' | 'canceled',
  bytesDone: number,        // bytes durably stored so far
  total: number | null,     // file size when known
  speed: number,            // bytes per second, smoothed; 0 when not downloading
  resumable: boolean | null,// whether the server supports byte ranges; null until known
  fileName: string | null,
  error: { code: string, message: string } | null,
}
```

`idle`: added, not started. `queued`: waiting for a connection slot, or for another tab that is
downloading the same `id`.

### DownloadError

`Error` subclass with a `code` string. Codes:

| Code | Meaning |
|---|---|
| `HTTP_ERROR` | Server kept answering with an error status (for example 404, 403, 500) |
| `NETWORK` | Requests kept failing with no progress after `maxRetries` attempts |
| `INTEGRITY` | Data did not match `sha256` / `chunks` even after re-downloading |
| `SIZE_MISMATCH` | Server's file size differs from `spec.size` |
| `QUOTA` | Not enough browser storage for the file |
| `FILE_CHANGED` | The file on the server kept changing during the download |
| `STORAGE` | Browser storage failed |
| `CANCELED` | `cancel()` or `remove()` was called |

## Guarantees

1. **Never a wrong file.** A job reaches `done` only with the complete file. When `sha256` or
   `chunks` is given, `done` means the bytes match it. If the library cannot produce correct bytes,
   the job ends in `error`, never in `done`.
2. **Resume.** After `pause()`, a network failure, a closed tab, or a page reload, a resumed job
   does not re-download bytes it already stored, provided the server supports byte ranges and the
   file did not change. A reload resumes when the page calls `dm.add` with the same `id` and then
   `start()`.
3. **Server changes.** If the file on the server changes during a download, the library notices
   (by ETag/Last-Modified/size) and does not mix old and new bytes.
4. **Servers without ranges.** If the server ignores or does not support byte ranges, the
   download still completes, but an interruption restarts it from the beginning.
5. **One writer per id.** If two tabs of the same origin download the same `id`, only one
   downloads; the other waits in `queued` and then sees the result.
