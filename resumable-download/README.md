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

`test-harness/` is an adversarial end-to-end suite (69 scenarios, real Chromium) written by a
separate agent that saw only `API.md`, never this source. Its server drops and stalls connections,
returns 5xx/429 with `Retry-After`, ignores or mangles ranges, gzips on the fly, swaps the file
mid-download, corrupts bytes, cuts long responses, and more.

```sh
npm run build && cd test-harness && node run.js   # about 2.5 minutes
```

The first blind run passed 53/69. All 16 failures were library bugs (see the git log); it now
passes 69/69 in Chromium. `node run.js --browser firefox` and `--browser webkit` run the same suite
in Playwright's Firefox and WebKit: all pass except one scenario that needs a Chromium-only quota
override (skipped), and the 2 GB scenario in WebKit, whose test build allows 1 GiB per origin (the
library correctly stops with `QUOTA`; desktop Safari allows far more).

`node test/engines.cjs` runs download, gzip, and pause/reload/resume checks in all three engines,
each with a persistent profile and with a private session. Private WebKit refuses OPFS sync handles
and Blobs in IndexedDB; the library falls back to IndexedDB with ArrayBuffers there.
`node test/options.cjs` checks that the options change behaviour (11 checks), and
`node demo/record.cjs` records the demo apps against the same server.

Firefox and WebKit need `npx playwright install firefox webkit` (and `install-deps` on Linux).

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
