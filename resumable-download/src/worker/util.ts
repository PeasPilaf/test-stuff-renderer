export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Connection pool shared by all jobs of a manager. When a slot frees up it goes to the waiting
 * job that currently holds the fewest slots, so one big job cannot starve the others.
 */
export class FairPool {
  private held = new Map<string, number>();
  private waiters: Array<{ owner: string; grant: () => void; signal?: AbortSignal; onAbort?: () => void }> = [];
  constructor(
    private free: number,
    private mode: 'fair' | 'fifo' = 'fair',
  ) {}

  private take(owner: string): () => void {
    this.free--;
    this.held.set(owner, (this.held.get(owner) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.free++;
      const n = (this.held.get(owner) ?? 1) - 1;
      if (n) this.held.set(owner, n);
      else this.held.delete(owner);
      this.dispatch();
    };
  }

  private dispatch() {
    while (this.free > 0 && this.waiters.length) {
      let best = 0;
      for (let i = 1; this.mode === 'fair' && i < this.waiters.length; i++) {
        if ((this.held.get(this.waiters[i].owner) ?? 0) < (this.held.get(this.waiters[best].owner) ?? 0)) best = i;
      }
      const [w] = this.waiters.splice(best, 1);
      if (w.onAbort) w.signal?.removeEventListener('abort', w.onAbort);
      w.grant();
    }
  }

  acquire(owner: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.free > 0 && !this.waiters.length) return Promise.resolve(this.take(owner));
    return new Promise((resolve, reject) => {
      const w: (typeof this.waiters)[number] = { owner, grant: () => resolve(this.take(owner)), signal };
      if (signal) {
        w.onAbort = () => {
          const i = this.waiters.indexOf(w);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(signal.reason);
        };
        signal.addEventListener('abort', w.onAbort, { once: true });
      }
      this.waiters.push(w);
      this.dispatch();
    });
  }
}

/** A child AbortController that aborts when the parent does. */
export function childController(parent: AbortSignal): { ac: AbortController; dispose: () => void } {
  const ac = new AbortController();
  const on = () => ac.abort(parent.reason);
  if (parent.aborted) ac.abort(parent.reason);
  else parent.addEventListener('abort', on, { once: true });
  return { ac, dispose: () => parent.removeEventListener('abort', on) };
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function errMessage(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  return String(e);
}
