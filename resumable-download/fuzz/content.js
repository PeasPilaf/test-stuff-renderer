'use strict';
// Deterministic, seekable file content: AES-128-CTR keystream keyed by (seed, job, version key).
// A version may be a patched copy of another one (same size, a few bytes changed).
const crypto = require('crypto');
const MiB = 1024 * 1024;

class Version {
  // keyParts: what the keystream is derived from; patches: [{off, xor}] applied on top.
  constructor({ size, keyParts, patches = [], idx, tag }) {
    this.size = size;
    this.key = crypto.createHash('sha256').update('rd-fuzz:' + keyParts.join('|')).digest().subarray(0, 16);
    this.patches = patches.slice().sort((a, b) => a.off - b.off);
    this.idx = idx;
    this.tag = tag;
    this._hashes = {};
  }
}

function gen(v, offset, len) {
  if (len <= 0) return Buffer.alloc(0);
  const block = Math.floor(offset / 16);
  const skip = offset % 16;
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64BE(BigInt(block), 8);
  const c = crypto.createCipheriv('aes-128-ctr', v.key, iv);
  let out = c.update(Buffer.alloc(len + skip));
  if (skip) out = out.subarray(skip);
  for (const p of v.patches) {
    if (p.off >= offset && p.off < offset + len) out[p.off - offset] ^= p.xor;
  }
  return out;
}

// Garbage that is clearly not file content (used for over-long bodies).
function garbage(seedParts, len) {
  const k = crypto.createHash('sha256').update('garbage:' + seedParts.join('|')).digest().subarray(0, 16);
  const c = crypto.createCipheriv('aes-128-ctr', k, Buffer.alloc(16));
  return c.update(Buffer.alloc(len));
}

// sha256 of the whole version plus per-chunk hashes for the given chunk sizes.
function hashes(v, chunkSizes = []) {
  const key = chunkSizes.slice().sort((a, b) => a - b).join(',');
  if (v._hashes[key]) return v._hashes[key];
  const whole = crypto.createHash('sha256');
  const cur = {}; const out = {}; const filled = {};
  for (const cs of chunkSizes) { cur[cs] = crypto.createHash('sha256'); out[cs] = []; filled[cs] = 0; }
  const piece = MiB;
  for (let off = 0; off < v.size; off += piece) {
    const n = Math.min(piece, v.size - off);
    const b = gen(v, off, n);
    whole.update(b);
    for (const cs of chunkSizes) {
      let i = 0;
      while (i < n) {
        const take = Math.min(cs - filled[cs], n - i);
        cur[cs].update(b.subarray(i, i + take));
        filled[cs] += take; i += take;
        if (filled[cs] === cs) { out[cs].push(cur[cs].digest('hex')); cur[cs] = crypto.createHash('sha256'); filled[cs] = 0; }
      }
    }
  }
  for (const cs of chunkSizes) if (filled[cs] > 0) out[cs].push(cur[cs].digest('hex'));
  const r = { sha256: whole.digest('hex'), chunks: out };
  v._hashes[key] = r;
  return r;
}

module.exports = { Version, gen, garbage, hashes, MiB };
