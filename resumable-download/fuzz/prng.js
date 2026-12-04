'use strict';
// Seeded PRNG (sfc32) with named sub-streams. No Math.random anywhere in the fuzzer's decisions.
const crypto = require('crypto');

function words(...parts) {
  const h = crypto.createHash('sha256').update(parts.map(String).join('\u0001')).digest();
  return [h.readUInt32LE(0), h.readUInt32LE(4), h.readUInt32LE(8), h.readUInt32LE(12)];
}

class Rng {
  constructor(...parts) {
    [this.a, this.b, this.c, this.d] = words(...parts);
    for (let i = 0; i < 12; i++) this.u32();
  }
  u32() {
    let { a, b, c, d } = this;
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    this.a = a; this.b = b; this.c = c; this.d = d;
    return t >>> 0;
  }
  float() { return this.u32() / 4294967296; }
  int(lo, hi) { return lo + Math.floor(this.float() * (hi - lo + 1)); } // inclusive
  chance(p) { return this.float() < p; }
  pick(arr) { return arr[Math.floor(this.float() * arr.length)]; }
  range(lo, hi) { return lo + this.float() * (hi - lo); }
  // weighted([[w, v], ...])
  weighted(list) {
    const tot = list.reduce((s, x) => s + x[0], 0);
    let u = this.float() * tot;
    for (const [w, v] of list) { if ((u -= w) < 0) return v; }
    return list[list.length - 1][1];
  }
  shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(this.float() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }
  fork(...parts) { return new Rng(this.u32(), ...parts); }
}

const hex = (...parts) => crypto.createHash('sha256').update(parts.map(String).join('\u0001')).digest('hex');

module.exports = { Rng, hex };
