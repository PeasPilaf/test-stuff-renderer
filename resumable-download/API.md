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
const dm = createDownloadManager({ connections: 4, whenNotResumable: 'error' /* , ... */ });
```

All options are optional. Every default below is only a default: the library makes no decision
that a consumer cannot change. Invalid values, and unknown option names in `spec.options`, throw a
`TypeError` synchronously.

### Manager-only options

| Option | Default | Meaning |
|---|---|---|
| `connections` | `4` | Max parallel HTTP requests across all jobs of this manager |
| `maxConnectionsPerJob` | `connections` | Max parallel requests one job may use |
| `chunkSize` | `8388608` | Bytes per chunk / range request (a job's chunk size is fixed once it has stored data) |
| `storage` | `'auto'` | `'opfs'`, `'idb'`, or `'auto'` (OPFS when usable, else IndexedDB) |
| `requestPersistence` | `true` | Call `navigator.storage.persist()` before the first download |
| `scheduling` | `'fair'` | A freed connection goes to the waiting job holding the fewest (`'fair'`) or to the longest waiting (`'fifo'`) |
| `crossTabLock` | `true` | Web Lock so only one tab downloads a given `id` (guarantee 5) |
| `workerUrl` | built from a `blob:` URL | URL of `dist/worker.js`, for pages whose CSP forbids `blob:` workers |
| `namespace` | `'default'` | Separates the stored data of independent managers on one origin |

### Policy options (manager-wide, and per job through `spec.options`)

Retries

| Option | Default | Meaning |
|---|---|---|
| `maxRetries` | `8` | Consecutive failed attempts with no progress before the job errors |
| `stallTimeout` | `30000` | Ms without receiving any bytes (headers included) before a request is aborted and retried |
| `retryStatuses` | `['5xx', 408, 425, 429]` | Error statuses retried up to `maxRetries` (numbers, `'4xx'`, `'5xx'`) |
| `otherStatusAttempts` | `3` | Attempts for any other error status (404, 403, ...) before the job errors; `1` = fail at once |
| `backoffInitial`, `backoffMax`, `backoffMultiplier`, `backoffJitter` | `250`, `15000`, `2`, `0.5` | Wait before attempt n: `min(max, initial * multiplier^(n-1))`, spread by ± jitter/2 |
| `respectRetryAfter` | `true` | Wait as long as a `Retry-After` header asks |
| `maxRetryAfter` | `60000` | Longest `Retry-After` wait honoured, ms |
| `waitForOnline` | `true` | Send no requests while offline (`navigator.onLine` false in the page or the worker; checked again every 5 s), and do not count failures while offline against `maxRetries` |

Servers and byte ranges

| Option | Default | Meaning |
|---|---|---|
| `whenNotResumable` | `'download-whole'` | When byte ranges cannot be used (ranges ignored, compressed responses, unusable `Content-Range`): `'download-whole'` downloads the file in one request, and an interruption restarts it from 0; `'error'` fails the job with `NOT_RESUMABLE` |
| `plainRequestAfter` | `2` | Range requests failing before any response, in a row, before one request without `Range` is tried. Chromium fails every compressed response to a `Range` request this way. `0` = never |
| `maxBadRangeResponses` | `4` | Wrong answers to range requests in a row before ranges count as unusable |
| `opaqueEncodings` | `[]` | `Content-Encoding` values the browser does not decode and that should be treated as plain bytes, so ranges over them stay usable. Any other encoding makes ranges unusable |
| `allowHiddenContentRange` | `true` | Accept a 206 whose `Content-Range` is unreadable (CORS without `Access-Control-Expose-Headers`) when `spec.size` is given |
| `reuseRedirectTarget` | `true` | After a redirect, send the run's later requests straight to the final URL; go back to the original URL when that answers 401, 403, 404 or 410 (an expired signed URL). Each `start()` begins from the original URL |

Detecting a changed file

| Option | Default | Meaning |
|---|---|---|
| `compareETag` | `true` | A different ETag means the file changed |
| `compareLastModified` | `true` | A different `Last-Modified` means the file changed (only consulted when there are no ETags) |
| `sendIfRange` | `true` | Send `If-Range` with a strong ETag |
| `maxFileChanges` | `3` | Restarts after a detected change before the job errors with `FILE_CHANGED`; `0` = error at once |

Turning change detection off weakens guarantee 3 unless `sha256` or `chunks` is given.

Integrity

| Option | Default | Meaning |
|---|---|---|
| `maxIntegrityRestarts` | `1` | Full re-downloads after a whole-file `sha256` mismatch before `INTEGRITY` |
| `maxChunkRepairs` | `2` | Re-downloads of one chunk that fails its `chunks` hash before `INTEGRITY` |

Adapting to the network

| Option | Default | Meaning |
|---|---|---|
| `adaptiveRequestSize` | `true` | Ask for fewer bytes per request when transfers keep getting cut; grow back on success |
| `minRequestSize` | `131072` | Smallest request size, bytes |
| `requestSizeShrink` | `4` | Divide the request size by this after a cut transfer |
| `requestSizeGrowAfter` | `3` | Full-size successes in a row before the request size doubles again |
| `adaptiveConnections` | `true` | Halve the job's connections after a failure; add one back after 2 successes |

Storage, events, HTTP

| Option | Default | Meaning |
|---|---|---|
| `checkpointInterval` | `250` | Ms between durable progress checkpoints (less is re-downloaded after a crash) |
| `checkQuota` | `true` | Check `navigator.storage.estimate()` first and fail early with `QUOTA` |
| `preallocate` | `true` | Reserve the full file size in OPFS up front |
| `progressInterval` | `100` | Minimum ms between progress events |
| `fetchOptions` | `{ cache: 'no-store', credentials: 'same-origin', redirect: 'follow' }` | Passed to `fetch()`; also `referrerPolicy`, `mode`, `priority`. Merged with the default |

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
  options: { whenNotResumable: 'error', maxConnections: 2 }, // optional; any policy option, plus chunkSize and maxConnections
});
```

Calling `dm.add` again with an existing `id` and a different `url` keeps the stored progress and
uses the new URL from then on (for example, a refreshed signed URL), as long as the file on the
server is still the same file. New `headers` and `options` also apply from the next `start()`.
Adding a `size`, `sha256` or `chunks` that was not given before keeps the stored data. Only a value
that contradicts one given earlier (a different size or hash) is treated as a different file: the
stored data for that `id` is discarded.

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
| `NOT_RESUMABLE` | Byte ranges cannot be used and `whenNotResumable` is `'error'` |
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
   download still completes (with the default `whenNotResumable: 'download-whole'`), but an
   interruption restarts it from the beginning.
5. **One writer per id.** If two tabs of the same origin download the same `id`, only one
   downloads; the other waits in `queued` and then sees the result.
