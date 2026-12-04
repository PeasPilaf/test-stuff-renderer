# Using resumable-download with other frameworks

The library exposes `job.subscribe(fn)` (returns an unsubscribe function) and `job.getState()`.
Every framework can wrap those two in a few lines.

**Vue 3**
```js
import { shallowRef, onUnmounted } from 'vue';
export function useDownload(job) {
  const state = shallowRef(job.getState());
  const off = job.subscribe((s) => (state.value = s));
  onUnmounted(off);
  return state;
}
```

**Svelte** (a job is already almost a store)
```js
import { readable } from 'svelte/store';
export const downloadStore = (job) => readable(job.getState(), (set) => job.subscribe(set));
// <p>{$state.status} {$state.bytesDone}</p>
```

**Solid**
```js
import { from } from 'solid-js';
const state = from((set) => { set(job.getState()); return job.subscribe(set); });
```

**Angular** (signals)
```ts
const state = signal(job.getState());
const off = job.subscribe((s) => state.set(s)); // call off() in ngOnDestroy
```

**Vite, webpack, Rollup, esbuild**: `import { createDownloadManager } from 'resumable-download'` works
as-is. The worker is inlined into the bundle as a `blob:` URL, so no bundler config is needed. If your
Content-Security-Policy forbids `blob:` workers, copy `dist/worker.js` to your static files and pass
`workerUrl: '/worker.js'`.
