# resumable-download fuzzer

A randomized end-to-end fuzzer for the library in `../dist`. It is written only from `API.md`,
the public contract. A Node HTTP server (built-ins only) serves pages, the library and generated
files with a random "personality" and random per-request faults. Playwright drives the library in
a real browser through its documented API, and an oracle checks the outcome against `API.md`.

## Running

```sh
cd resumable-download
node fuzz/run.js                         # 20 runs, random first seed, Chromium
node fuzz/run.js --runs 150 --jobs 2     # 150 runs, two at a time
node fuzz/run.js --time 900              # as many runs as fit in 15 minutes
node fuzz/run.js --seed 1234             # exactly one run: seed 1234
node fuzz/run.js --seed 1234 --verbose   # same, with an action trace, notes and page console
PLAYWRIGHT_BROWSERS_PATH=/path/to/browsers node fuzz/run.js --browser firefox   # or webkit
```

| Flag | Meaning |
|---|---|
| `--seed N` | First seed (runs use N, N+1, ...). Without `--runs`/`--time`, runs only seed N |
| `--runs N` / `--time S` | Number of runs / wall-clock budget in seconds |
| `--browser B` | `chromium` (default), `firefox`, `webkit` |
| `--jobs N` | Runs in parallel (default 1; 2 is fine on 4 cores) |
| `--verbose` | Print each scenario, a timeline of actions/outcomes, oracle notes, page console on failure |
| `--describe` | Only print the generated scenarios, run nothing |
| `--dump FILE` | Write full observations (every server request, states) to FILE (`%s` = seed) |
| `--lib DIR` | Serve another build (for example `test-harness/stub`, a deliberately naive library) |
| `--inject corrupt\|crLie` | Self-test: corrupt bytes without giving any hash; the oracle must report CORRECTNESS |
| `--mode recoverable\|hostile` | Force the scenario class |
| `--override JSON` | Minimize a seed: `{"noHash":true,"noSize":true,"noFaults":true,"noActions":true,"onlyJob":0,"faults":[{"kind":"long206","p":0.1}],"personality":{...},"options":{...},"policy":{...},"size":N}` |
| `--timeout-scale X` | Multiply time limits (slow machines) |

Every failure prints a one-line `repro:` command. Results are also written to
`fuzz/results/<time>-<browser>-<seed>.json` (git-ignored). Exit code: 0 all passed, 1 failures,
3 only fuzzer errors, 2 usage error.

## Reproducing a seed

All decisions come from a seeded PRNG (`prng.js`, sfc32 keyed by SHA-256). The scenario (file,
server personality, fault table, options, spec, actions) is a pure function of the seed: check it
with `--describe --seed N`. The fault drawn for a request is a function of (seed, job, method,
URL variant, `Range` header, how many times that exact request was seen before), so it does not
depend on arrival order across connections. What cannot be fixed is timing: when an action fires
(it waits for a progress fraction or a time offset), and how the library's parallel requests
interleave. A failing seed reproduces the scenario exactly and the failure usually, not always.
Generator changes renumber scenarios, so a seed only reproduces with the same fuzzer version.

## What is randomized

- **File**: 0 B to 64 MiB. Tiny sizes (0, 1, 15, 16, 17, ...), sizes at multiples of the chunk
  size ±1/±16/±64 KiB, and spread sizes. Content is an AES-CTR keystream (seekable, deterministic).
  Sometimes the file changes mid-download (once or twice, at a random byte count): a few bytes
  patched (same size), resized, or replaced. 1-3 jobs per run.
- **Server personality** (per run): ranges honoured or ignored (200 full body), `Accept-Ranges`
  bytes / missing / `none` (possibly a lie), ETag strong / weak / none / constant across versions
  / changing on every response / suffixed for compressed responses, Last-Modified fixed / none /
  constant / changing, chunked transfer for all or only 200s, on-the-fly gzip or brotli
  (negotiated, or even on 206s), an unknown opaque `Content-Encoding`, `Content-Range` total `*`,
  responses covering a superset (`expand`) or capped subset (`shrink`) of the requested range,
  `If-Range` ignored, 416 or 200 for ranges on an empty file, 301/302/307 redirects, cross-origin
  file host (`127.0.0.1` vs page on `localhost`) or cross-origin redirect with CORS full / without
  `Access-Control-Expose-Headers` / none, throttled bandwidth, a per-job connection limit
  answered with 429 + Retry-After, HEAD 403/405/lying, the file disappearing (404) mid-download,
  `Content-Disposition`.
- **Per-request faults** (each with a random probability): connection reset before headers,
  non-HTTP garbage, header stall, header delay below `stallTimeout`, drop or stall at a random
  body offset, `Content-Length` larger than the body, a slow trickle, 5xx / 408, 429 and 503 with
  and without `Retry-After` (seconds or date), 404/403/410, range ignored (200 full body),
  malformed `Content-Range`, `Content-Range` total lie, 206 with a short body or with a garbage
  tail, `Content-Length` shorter than the body, a different validator for one response. Faults a
  library cannot detect without a hash (bytes flipped, data from another offset behind a correct
  `Content-Range`, a wrongly labelled `Content-Range`, a 200 HTML "sign in" page) are only
  injected when a correct `sha256`/`chunks` (or `size`, for the HTML page) is given.
- **Library options**: every manager and policy option from `API.md` with valid random values
  (small backoffs and stall timeouts so runs stay fast); about a quarter of the policy options go
  through `spec.options` instead, plus `chunkSize`/`maxConnections` per job. ESM or the global
  build.
- **spec**: `id` given or defaulted, `size`, `sha256`, `chunks` (random chunk size), extra
  `headers`, `fileName`. In hostile runs `size`/`sha256`/`chunks` are sometimes deliberately wrong.
- **Client actions** at a random progress fraction or time: pause + resume (via `resume()` or
  `start()`), page reload then re-add + start, closing the tab and reopening, going offline/online
  (`context.setOffline`), `dm.destroy()` and a new manager, re-adding the same id with a new URL
  (the old one then answers 403), `cancel()` or `dm.remove()` (optionally followed by a reload and a
  fresh download), a second tab on the same id, calling `start()` twice. With actions, the server
  is throttled so the download lasts a few seconds. Sometimes an invalid option is probed.

Each run is classified per job as **recoverable** (the contract says it must reach `done`: only
retryable faults at moderate rates with `maxRetries >= 6`, range trouble only with
`whenNotResumable: 'download-whole'`, detectable file changes within `maxFileChanges`, no wrong
spec) or **hostile** (may legitimately end in an error). The reasons are printed in the scenario.

## Oracle

| Class | Checks |
|---|---|
| CORRECTNESS | A job that reaches `done` must return (through `getFile()`, streamed back to the server and compared byte by byte) exactly one complete version of the file the server served; it must match `spec.sha256` and `spec.chunks` when given (never `done` when they were deliberately wrong). Mixed versions are only accepted when the change was undetectable by contract (no validator or size change and no hash). |
| LIVENESS | A recoverable job must reach `done` before a time limit derived from size, throttle, stalls and actions; ending in an error there counts unless the server log shows it was bad luck (`maxRetries` consecutive failed requests, or `otherStatusAttempts` non-retryable statuses). In any scenario, a job that is not finished and shows no network activity and no state change for a long idle limit is a hang. |
| EFFICIENCY | Only when ranges work cleanly and the file did not change: after pause/resume, reload, tab close, offline, `destroy()` or a new URL, the bytes served until `done` must not exceed what was still missing (`total - bytesDone` reported before the interruption) + 1 MiB + 2% + bytes of failed requests; the re-added job must not report less progress than was reported durable before; an uninterrupted run must not download much more than the file. |
| CONTRACT | Error code is documented and plausible for what the server actually did (for example `INTEGRITY` only with a hash, `SIZE_MISMATCH` only with `spec.size`, `NOT_RESUMABLE` only with `whenNotResumable: 'error'` and some range trouble, `CANCELED` only after `cancel()`/`remove()`). `start()` rejects with an `Error` carrying `code`, and `state.error.code` matches. State invariants on every event and poll: documented status, `bytesDone <= total`, `done` ⇒ `bytesDone === total`, `speed` 0 unless downloading, `done` never left, `subscribe` not called synchronously. `pause()` resolves, the status becomes `paused`, no requests and no progress while paused, `start()`/`resume()` return the pending promise, `start()` twice returns the same promise. `dm.add()` with an existing id returns the same job; with a new URL no request goes to the old URL. After `cancel()`/`remove()` the start promise rejects with `CANCELED` and a re-added job starts from zero. Two tabs on one id do not both download. `spec.fileName` is reported. Invalid options throw `TypeError`. No uncaught errors or unhandled rejections in the page. |

Fuzzer problems (a page that cannot load, Playwright errors) are reported as `HARN`, not as library
failures.

## Files

| File | Role |
|---|---|
| `run.js` | CLI, run loop, summary, repro lines |
| `gen.js` | Scenario generator (seed → scenario) and the recoverable/hostile assessment |
| `server.js` | HTTP server: personalities, faults, request log, `/__verify` byte comparison |
| `driver.js` | Runs a scenario in Playwright, executes actions, records observations |
| `oracle.js` | Classifies observations into CORRECTNESS / LIVENESS / EFFICIENCY / CONTRACT |
| `page.js` | In-page helper (public API only) |
| `content.js`, `prng.js` | Deterministic content and hashes, seeded PRNG |
