# resumable-download test harness

Adversarial end-to-end tests for the library in `../dist`. A local Node.js server (built-ins only)
serves the test files, the test page and the library. Playwright drives the library in Chromium
through its documented API only (`API.md`).

## Requirements

- Node.js 18+ and a `playwright` module that `require('playwright')` can resolve, with Chromium
  already installed. Nothing needs to be installed for the harness itself.
- `npm run build` in `resumable-download/`, so that `dist/index.js`, `dist/index.global.js` and
  `dist/worker.js` exist.
- About 3 GB of free disk space in the OS temp directory (browser profiles; each one is deleted
  after its scenario).

## Running

```sh
cd resumable-download/test-harness
node run.js                 # all scenarios against ../dist
node run.js s07             # one scenario
node run.js s03 s11,s12     # several scenarios
node run.js --list          # list scenario names
node run.js --stub          # run against the deliberately naive stub in ./stub (harness self-check)
```

The first run generates and hashes the test data (a few seconds) and caches the hashes in `.cache/`.

### Flags and environment variables

| Flag | Env variable | Meaning |
|---|---|---|
| `--list` | | Print scenario names and exit |
| `--stub` | `HARNESS_LIB=stub` | Serve `./stub` instead of `../dist` |
| `--lib <dir>` | `HARNESS_LIB_DIR=<dir>` | Serve the library files from another directory |
| `--skip-huge` | `HARNESS_SKIP_HUGE=1` | Skip the multi-GB scenario (only when running all scenarios) |
| `--browser <name>` | `HARNESS_BROWSER=<name>` | `chromium` (default), `firefox` or `webkit`. Scenarios that need a Chromium-only feature report SKIP |
| `--timeout-scale <x>` | `HARNESS_TIMEOUT_SCALE=<x>` | Multiply the per-scenario time limit (for slow machines) |
| `--port <n>` | `HARNESS_PORT=<n>` | Fixed server port (default: random free port) |
| `--verbose` | `HARNESS_VERBOSE=1` | On failure, also print the last console messages of the test page |

## Output

One line per scenario, `PASS` or `FAIL`, with the duration and (on failure) a short reason in
terms of the API. Then a summary line.

Exit codes: `0` all selected scenarios passed, `1` at least one failed, `2` usage error or
library files not found.
