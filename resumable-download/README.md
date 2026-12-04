# resumable-download

Download large files (hundreds of MB to several GB) into browser storage the way a desktop
download manager does: parallel byte-range requests, pause and resume (also across page reloads and
browser restarts), retries with backoff, and SHA-256 verification with re-download of bad chunks.

No framework dependency. Works with plain `<script>` tags, React, Vue, Svelte, Angular, Solid,
and any bundler. **Start with the [usage guide](docs/GUIDE.md)**; the exact contract is in [API.md](API.md).

![Demo app downloading four files from a misbehaving server](docs/screenshots/html-chromium-1-downloading.png)

```js
import { createDownloadManager } from 'resumable-download';

const dm = createDownloadManager();
const job = dm.add({ url: '/models/model.bin', sha256: 'ab12…', size: 1234567890 });
job.subscribe((s) => console.log(s.status, s.bytesDone, '/', s.total));
await job.start();          // resolves when the file is complete and verified
const file = await job.getFile(); // a File backed by browser storage, not by memory
```

Every behaviour that is a judgement call has a default and an option: what to do when a server
cannot resume, which statuses to retry and how long to back off, how file changes are detected,
how many repairs to attempt, adaptive request sizing, fetch settings, and more. Set them per
manager or per job (`spec.options`). See the option tables in [API.md](API.md).

```js
const dm = createDownloadManager({ whenNotResumable: 'error', retryStatuses: ['5xx', 429] });
dm.add({ url, options: { whenNotResumable: 'download-whole', maxConnections: 1 } }); // per-job override
```

After a reload, `dm.add` with the same `id` (the URL by default) restores the job, and `start()`
continues where it stopped.

Examples: [plain HTML](examples/plain.html), [React](examples/react-example.jsx),
[Vue, Svelte, Solid, Angular, bundlers](examples/other-frameworks.md).

## How it works

- **Worker.** All network and storage work runs in a dedicated Web Worker, built from a `blob:` URL
  by default (`workerUrl` option for strict CSPs).
- **Storage.** OPFS with a sync access handle, so chunks are written at their byte offset in any
  order. Falls back to IndexedDB (pieces stored as Blobs) where OPFS is unusable.
- **Durability.** Data is flushed before progress is recorded, so recorded progress never claims
  bytes that are not on disk. Checkpoints run every 250 ms by default (`checkpointInterval`).
- **Range protocol.** The first request asks for the first chunk as a range and learns the size,
  ETag, Last-Modified and whether ranges work. Later requests send `If-Range` with a strong ETag. A
  response is used only if it is a 206 whose `Content-Range` matches what was asked. A 200, a
  changed ETag or Last-Modified, a different total size, or a compressed body is handled explicitly:
  restart, wait and retry, or fall back to a whole-file download.
- **Integrity.** With `sha256`, the finished file is hashed before `done`. With `chunks`, each chunk is
  checked as it lands and only bad chunks are downloaded again.
- **Failures.** Retries with exponential backoff and jitter, `Retry-After`, stall detection,
  connection count halved on failures and raised again on success, waiting for `online`.
- **Tabs.** A Web Lock per job: one tab downloads, others wait in `queued` and mirror its progress.

## Testing

Everything runs headless in real browsers (Playwright): Chromium, Firefox and WebKit. Two suites
were written by separate agents that saw only `API.md`, never this source, so the tests are not
shaped around the implementation.

| Command | What it does |
|---|---|
| `cd test-harness && node run.js [--browser firefox\|webkit]` | 69 adversarial scenarios: dropped and stalled connections, 5xx/429 with `Retry-After`, ignored or mangled ranges, on-the-fly gzip, files swapped mid-download, corrupted bytes, cut responses, crashes, a 2 GB file. About 2.5 minutes |
| `node fuzz/run.js --runs 150 [--browser ...]` | Randomized fuzzer: random files, server personalities (about 20 traits), 23 per-request fault kinds, random options, and user actions (pause, reload, close, offline, second tab, new URL, cancel). Every failure prints a seed that replays it. See [fuzz/README.md](fuzz/README.md) |
| `node test/engines.cjs` | Each engine with a normal profile and a private session: storage backends, gzip, parallel downloads through a cutting proxy, pause/reload/resume |
| `node test/options.cjs` | Every judgement-call option changes behaviour (14 checks) |
| `node demo/screenshots.cjs`, `node demo/record.cjs` | Screenshots ([docs/screenshots](docs/screenshots)) and videos of the demo apps against the adversarial server |

Firefox and WebKit need `npx playwright install firefox webkit` (and `install-deps` on Linux).

**What the tests found.** The harness's first blind run passed 53/69; its 16 failures were library
bugs. Running in Firefox and WebKit, and then the fuzzer, found 13 more, all fixed (details in the
git log):

- Wrong bytes could reach `done` without a hash: bytes a server sent past its `Content-Range` were stored.
- A failed IndexedDB write was dropped while its progress was still recorded (caught by SHA-256
  when given).
- IndexedDB reads missed pieces larger than 8 MiB (WebKit delivers whole bodies in one read).
- A 206 starting earlier than asked made the job restart forever.
- Several end states were wrong (`NETWORK` instead of `SIZE_MISMATCH` or `STORAGE`).
- Engine differences: WebKit private sessions refuse OPFS sync handles and Blobs in IndexedDB;
  WebKit names a locked OPFS file `InvalidStateError`; WebKit fails Blob reads while offline;
  Firefox keeps `navigator.onLine` true in workers; Firefox keeps the connection of a cancelled
  body, or of an aborted request that followed a redirect, open (new option `reuseRedirectTarget`).

**Results now:**

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| Adversarial harness (69) | 69/69 | 68 pass, 1 skipped* | 67 pass, 1 skipped*, 2 GB stops with `QUOTA`** |
| Engine checks (normal + private) | pass | pass | pass |
| Option checks | 14/14 | | |
| Fuzzer, previous batch on fresh seeds | 149/150 | 80/80 | 78/80 |

The three fuzzer failures in that batch are fixed (seeds 40105, 60028, 60039 now pass).
\* The skipped scenario fakes a small quota through a Chromium-only DevTools call.
\*\* This WebKit build allows 1 GiB per site, and the library correctly refuses before downloading;
desktop Safari allows far more. Not tested: Safari itself, mobile browsers, WKWebView apps.

## Build

```sh
npm install
npm run build   # dist/index.js, dist/index.global.js, dist/react.js, dist/worker.js, .d.ts
```

## Limits

- Needs a secure context (`https://` or `http://localhost`).
- A server without byte-range support cannot be resumed: an interruption restarts that file.
- Cross-origin servers must send CORS headers, and should expose `Content-Range`, `ETag` and
  `Last-Modified` (`Access-Control-Expose-Headers`). Without `Content-Range`, resuming only works
  when `size` is given.
- Safari may delete script-written storage of sites not visited for 7 days, partial downloads
  included.
- Tested in Playwright's Chromium, Firefox and WebKit builds on Linux, not in Safari itself, so
  Safari-only policies (the 7-day deletion, its quota prompts) are untested.
- Firefox shows the user a permission prompt for `navigator.storage.persist()`. Set
  `requestPersistence: false` to avoid it.
