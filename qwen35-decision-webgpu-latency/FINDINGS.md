# Why IF-Qwen35-0.8B-DecisionModel takes ~5 s per decision in the browser

Space: `KartikMudgal/IF-Qwen35-0.8B-DecisionModel-Playground`
Model: `KartikMudgal/IF-Qwen35-0.8B-DecisionModel-ONNX` (`onnx/model_q4.onnx`)

## Root cause: the Gated DeltaNet layers were exported as a per-token `Loop`

Qwen3.5 is a hybrid model. 18 of its 24 layers are Gated DeltaNet (linear attention).
`export_onnx_q4.py` replaces their kernel with a `@torch.jit.script` Python
`for i in range(T)` loop, so the ONNX graph has **18 `Loop` ops**. Each one runs
T iterations of a 121-node body (Slice/Gather/Unsqueeze/Mul/ReduceSum/SequenceInsert),
followed by `ConcatFromSequence`.

* For a 93-token prompt that is about 18 × 93 × 60 ≈ **100k tiny kernel launches** per
  decision. Each iteration also re-slices the **whole** q/k/v tensors, so cost grows
  faster than linearly with prompt length.
* ORT Web's WebGPU EP has no `Loop`/sequence kernels. Those layers fall back to CPU
  (WASM), with GPU→CPU→GPU copies around every DeltaNet layer. The 4-bit `MatMulNBits`
  run on the GPU, but most of the time goes to the CPU loop.
* The Space sends `Cross-Origin-Opener-Policy` but no `Cross-Origin-Embedder-Policy`.
  The page is therefore not `crossOriginIsolated`, and ORT WASM runs **single-threaded**
  (fallback ops included).

### Measurements

Native ORT CPU (4 threads), profiled. The Loop and the ops inside it are about 85% of
kernel time; `MatMulNBits` (the real compute) is under 10%.

| prompt tokens | original (Loop) | patched (no Loop) | speedup | max Δ prob |
|---:|---:|---:|---:|---:|
| 62  | 597 ms  | 296 ms  | 2.0× | 0.0004 |
| 93  | 914 ms  | 354 ms  | 2.6× | 0.0009 |
| 230 | 4039 ms | 808 ms  | 5.0× | 0.0067 |
| 366 | 7954 ms | 1505 ms | 5.3× | 0.0024 |

ORT Web 1.21.0, WASM, headless Chromium, COOP only (same headers as the Space):

| prompt tokens | original | patched |
|---:|---:|---:|
| 93  | ~6.0 s  | ~4.6–5.0 s |
| 230 | ~14.2 s | ~10.5 s |

On single-threaded WASM the remaining time is the backbone matmuls themselves (see below).
WebGPU could not be timed here: the container has no GPU, and the software-emulated
(SwiftShader) run did not finish within 15 min. On a real GPU the `MatMulNBits` prefill
should take tens of milliseconds, so removing the CPU-fallback Loop is where most of the
WebGPU gain is expected. **Measure this on real hardware.**

## Why "BitNet does 15–20 tok/s on CPU" isn't the right comparison

Those tok/s are *decode* speed: one token per step. A decision here is a single forward
pass over the **whole prompt** (60–400 tokens) and reads logits from the last position.
At 20 tok/s, a 93-token prompt would take ~4.6 s. Decision latency scales with prompt
length. The fix is to make prefill fast: GPU, multi-threaded WASM, shorter prompts.

## Fix

`patch_gdn_loops.py` rewrites each `Loop` as an exact, loop-free matmul formulation of
the gated delta rule (WY form, triangular solve by recursive block inversion). It reuses
the existing `model_q4.onnx.data` weights unchanged.

* Layer-0 DeltaNet output matches the original to 1.6e-7 (8e-7 relative). The small
  final-logit differences come from int8 activation rounding in `MatMulNBits`
  (accuracy_level=4) compounding over 24 layers. They are smaller than the model's own
  4-bit vs fp32 error (up to 0.014).
* A cumulative-power (doubling) version was tried first and is numerically **unstable** in
  fp32 with correlated keys (NaN at 230+ tokens). The block-inversion version is stable
  (fp32 error ~1e-6 at 700 tokens in NumPy tests).
* Supports prompts up to 2048 tokens (`LEVELS`/`LEAF_STEPS` constants). The triangular
  solve is O(T³) per head, which is negligible next to the backbone below ~1–2k tokens.

```bash
pip install onnx
python patch_gdn_loops.py model_q4.onnx model_q4_parallel.onnx   # keep model_q4.onnx.data alongside
```
Then upload `model_q4_parallel.onnx` (~1.2 MB graph) to the ONNX repo and point the
Space's `index.html` at it (still loading `model_q4.onnx.data`).

Better long-term: fix `export_onnx_q4.py` so it never emits the scripted loop (use this
formulation, or a chunked one, in `onnx_gated_delta_rule`).

## Other recommended changes to the Space (not verified)

1. **Enable WASM threads**: add `custom_headers` to the Space README
   (`cross-origin-embedder-policy: credentialless` or `require-corp`, plus
   `cross-origin-opener-policy: same-origin`). Check that the CDN scripts, fonts and
   huggingface.co downloads still load.
2. **Upgrade onnxruntime-web**: the Space pins 1.21.0; latest stable is 1.31.1, which
   uses the newer native WebGPU EP with faster `MatMulNBits` kernels.
3. **Warm up once after load**: the first WebGPU run compiles shaders.
4. Order-swap runs **two sequential forward passes** for binary decisions, which doubles
   latency. Batch them if you need it.

## Update: the ONNX repo's new "loop-free" export (commit 3709533, 22:52 UTC) is numerically wrong

The repo now ships a graph with no `Loop`, built with the nilpotent doubling identity
`(I - L)^-1 = prod_k (I + L^(2^k))`. The weights (`model_q4.onnx.data`) are unchanged
(same sha256). It is 2.3–3× faster on CPU, but in fp32 the powers `L^(2^k)` blow up when
keys are correlated, which real text produces. Compared against the original Loop model
on native ORT CPU:

| tokens | Loop model probs | new HF export probs | `model_q4_parallel.onnx` (this folder) |
|---:|---|---|---|
| 62  | [0.9883, 0.0117] | [0.9813, 0.0187] | [0.9887, 0.0113] |
| 80  | [0.9031, 0.0969] | **[0.7709, 0.2291]** | [0.9055, 0.0945] |
| 93  | [0.8615, 0.0685, 0.0351, 0.0349] | [0.8286, 0.0970, 0.0384, 0.0359] | [0.8606, 0.0694, 0.0346, 0.0353] |
| 230 | [0.3066, 0.4934, 0.1470, 0.0529] | **NaN** | [0.3038, 0.4880, 0.1543, 0.0539] |
| 366 | [0.9741, 0.0259] | **NaN** | [0.9717, 0.0283] |

It breaks inside its own documented 256-token limit, and the repo's updated README
parity table shows the regression too (flappy max diff vs fp32 went from 0.014 to 0.118).

**Fix:** `model_q4_parallel.onnx` in this folder is the original graph with the Loops
replaced by the stable block-inversion solve (same weights file, prompts up to 2048
tokens). Upload it as `onnx/model_q4.onnx` next to the existing `model_q4.onnx.data`.
Or regenerate it with `patch_gdn_loops.py` from the previous revision's graph
(`052a980dd4be`):

    huggingface-cli download KartikMudgal/IF-Qwen35-0.8B-DecisionModel-ONNX onnx/model_q4.onnx --revision 052a980dd4be

## Native option: ORT contrib op `com.microsoft::LinearAttention` (no Loop, no length limit)

onnx-community's `Qwen3.5-0.8B-Text-ONNX` exports each Gated DeltaNet layer as
`LinearAttention(q, k, v, past_state, decay, beta; update_rule="gated_delta", chunk_size=64)`
plus `CausalConvWithState`. There is no Loop, and the recurrent state is an input/output.

Verified (`linear_attention_op_test.py`, 93 tokens, 16 heads × 128, correlated keys):
* Python ORT 1.32 CPU: matches the exact per-token recurrence to 2.4e-8.
* onnxruntime-web **1.31.1**, WebGPU EP (Chromium, SwiftShader): "All nodes placed on
  [WebGpuExecutionProvider]", max error 3.6e-8. onnxruntime-web 1.21.0 (what the Space
  uses) does not contain the op.
* Conventions: q/k/v are `[B, T, H*D]`, state is `[B, H, Dk, Dv]`, decay and beta are
  `[B, T, H]`, and decay is in **log space**. The op applies the 1/sqrt(Dk) query scale
  itself, so pass q *before* the export's `/ sqrt(Dk)`, or multiply by sqrt(Dk).
