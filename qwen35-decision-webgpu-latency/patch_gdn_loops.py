"""Replace the per-token Gated DeltaNet `Loop` ops in model_q4.onnx with a
loop-free, matmul-only, numerically exact equivalent.

Why: the original export runs the delta rule as a scripted Python
`for i in range(T)` loop, so every linear-attention layer (18 of 24) becomes an
ONNX `Loop` with T iterations of ~60 tiny kernels, each re-slicing the whole
q/k/v tensors. ONNX Runtime Web's WebGPU EP has no `Loop` kernel, so all of
that falls back to WASM with GPU<->CPU copies around every layer.

Math (no initial state). With G = cumsum(log decay) along time:
    A[t,s] = beta_t * exp(G_t - G_s) * <k_t, k_s>          (s < t), else 0
    (I + A) U = diag(beta) V                                (U = per-token delta)
    O[t]   = sum_{s<=t} exp(G_t - G_s) * <q_t, k_s> * U[s]
(I + A)^-1 is computed by exact recursive block forward substitution:
T is zero-padded to T_pad = b * 2^LEVELS; the 2^LEVELS diagonal leaf blocks
(size b = ceil(T / 2^LEVELS) <= 2^LEAF_STEPS) are inverted with the nilpotent
series, then LEVELS rounds merge sibling blocks with
    inv([[L11, 0], [L21, L22]]) = [[X11, 0], [-X22 @ L21 @ X11, X22]].
Every op is a static-count batched MatMul / elementwise op; supported prompt
length is T <= 2^(LEVELS + LEAF_STEPS) (default 2^11 = 2048 tokens).

Usage:
    python patch_gdn_loops.py model_q4.onnx model_q4_parallel.onnx
The weights file (model_q4.onnx.data) is referenced unchanged; keep it next to
the output file.
"""
import re
import sys

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

LEVELS = 7
LEAF_STEPS = 4
HEAD_DIM = 128  # Qwen3.5-0.8B linear_key_head_dim == linear_value_head_dim


def find_roles(loop):
    body = [a.g for a in loop.attribute if a.name == "body"][0]
    prod = {o: n for n in body.node for o in n.output}

    def origin(name):  # walk Slice/Gather/Exp/Unsqueeze chain back to outer scope
        while name in prod:
            name = prod[name].input[0]
        return name

    named = {}
    for o in prod:
        mt = re.fullmatch(r"(q|k|v|decay|beta)_t(\.\d+)?", o)
        if mt:
            named[mt.group(1)] = o
    roles = {r: origin(named[r]) for r in ("q", "k", "v", "decay", "beta")}
    assert all(r not in prod for r in roles.values()), roles
    return roles


class Builder:
    def __init__(self, prefix):
        self.p, self.nodes, self.i = prefix, [], 0

    def __call__(self, op, ins, n_out=1, out=None, **kw):
        self.i += 1
        outs = [out] if out else [f"{self.p}{op}_{self.i}_{j}" for j in range(n_out)]
        self.nodes.append(helper.make_node(op, ins, outs, name=f"{self.p}{op}_{self.i}", **kw))
        return outs[0] if n_out == 1 else outs


def build_parallel(nd, q, k, v, dec, beta, out_name):
    C = lambda name: f"gdnp/{name}"
    T = nd("Gather", [nd("Shape", [dec]), C("i2")], axis=0)            # scalar
    Tp = nd("Mul", [nd("Div", [nd("Add", [T, C("nleaf_m1")]), C("nleaf")]), C("nleaf")])
    padn = nd("Unsqueeze", [nd("Sub", [Tp, T]), C("ax0")])              # [1]
    pads4 = nd("Concat", [C("z6"), padn, C("z1")], axis=0)              # [8]
    pads3 = nd("Concat", [C("z5"), padn], axis=0)                       # [6]
    qp, kp, vp = (nd("Pad", [x, pads4]) for x in (q, k, v))
    decp, bp = (nd("Pad", [x, pads3]) for x in (dec, beta))
    G = nd("CumSum", [decp, C("i2")])

    def pair_decay(Gt, Gs):  # exp(min(G_t - G_s, 0)), [.., t, s]
        d = nd("Sub", [nd("Unsqueeze", [Gt, C("axm1")]), nd("Unsqueeze", [Gs, C("axm2")])])
        return nd("Exp", [nd("Min", [d, C("zero_f")])])

    def kkT(a, b):
        return nd("MatMul", [a, nd("Transpose", [b], perm=[0, 1, 2, 4, 3])])

    # ---- leaves: 2^LEVELS diagonal blocks of size b, inverted by nilpotent series
    nleaf = 2 ** LEVELS
    kc = nd("Reshape", [kp, C(f"shp_leaf_k")])                          # [B,H,nleaf,b,D]
    Gc = nd("Reshape", [G, C(f"shp_leaf_s")])                           # [B,H,nleaf,b]
    bc = nd("Reshape", [bp, C(f"shp_leaf_s")])
    b_dim = nd("Div", [Tp, C("nleaf")])
    rng = nd("Range", [C("zero_i"), b_dim, C("one_i")])
    strict = nd("Cast", [nd("Greater", [nd("Unsqueeze", [rng, C("ax1")]), nd("Unsqueeze", [rng, C("ax0")])])],
                to=TensorProto.FLOAT)
    eye = nd("Cast", [nd("Equal", [nd("Unsqueeze", [rng, C("ax1")]), nd("Unsqueeze", [rng, C("ax0")])])],
             to=TensorProto.FLOAT)
    A = nd("Mul", [nd("Mul", [nd("Mul", [kkT(kc, kc), pair_decay(Gc, Gc)]), strict]),
                   nd("Unsqueeze", [bc, C("axm1")])])
    P = nd("Neg", [A])
    X = nd("Add", [P, eye])                                             # (I + P)
    for j in range(1, LEAF_STEPS):
        P = nd("MatMul", [P, P])
        X = nd("Add", [X, nd("MatMul", [P, X])])

    # ---- merge sibling blocks LEVELS times
    for l in range(LEVELS):
        half = 2 ** (LEVELS - l - 1)
        xs = nd("Shape", [X])
        xshape = nd("Concat", [nd("Slice", [xs, C("s0"), C("s2")]), C(f"half{l}_2"),
                               nd("Slice", [xs, C("s3"), C("s5")])], axis=0)
        Xr = nd("Reshape", [X, xshape])                                 # [B,H,half,2,s,s]
        Xe = nd("Gather", [Xr, C("zero_i")], axis=3)
        Xo = nd("Gather", [Xr, C("one_i")], axis=3)
        kr = nd("Reshape", [kp, C(f"shp_pair{l}_k")])                   # [B,H,half,2,s,D]
        Gr = nd("Reshape", [G, C(f"shp_pair{l}_s")])
        br = nd("Reshape", [bp, C(f"shp_pair{l}_s")])
        ke, ko = (nd("Gather", [kr, C(n)], axis=3) for n in ("zero_i", "one_i"))
        Ge, Go = (nd("Gather", [Gr, C(n)], axis=3) for n in ("zero_i", "one_i"))
        bo = nd("Gather", [br, C("one_i")], axis=3)
        L21 = nd("Mul", [nd("Mul", [kkT(ko, ke), pair_decay(Go, Ge)]), nd("Unsqueeze", [bo, C("axm1")])])
        X21 = nd("Neg", [nd("MatMul", [Xo, nd("MatMul", [L21, Xe])])])
        zeros = nd("Sub", [Xe, Xe])
        top = nd("Concat", [Xe, zeros], axis=-1)
        bot = nd("Concat", [X21, Xo], axis=-1)
        X = nd("Concat", [top, bot], axis=-2)                           # [B,H,half,2s,2s]
    Xf = nd("Squeeze", [X, C("ax2")])                                   # [B,H,Tp,Tp]

    U = nd("MatMul", [Xf, nd("Mul", [vp, nd("Unsqueeze", [bp, C("axm1")])])])
    rngT = nd("Range", [C("zero_i"), Tp, C("one_i")])
    causal = nd("Cast", [nd("GreaterOrEqual", [nd("Unsqueeze", [rngT, C("ax1")]), nd("Unsqueeze", [rngT, C("ax0")])])],
                to=TensorProto.FLOAT)
    QK = nd("MatMul", [qp, nd("Transpose", [kp], perm=[0, 1, 3, 2])])
    W = nd("Mul", [nd("Mul", [QK, pair_decay(G, G)]), causal])
    O = nd("MatMul", [W, U])                                            # [B,H,Tp,Dv]
    nd("Slice", [O, C("zero_1d"), nd("Unsqueeze", [T, C("ax0")]), C("ax2")], out=out_name)


def shared_initializers():
    a = lambda *x: np.array(x, np.int64)
    inits = {
        "i2": np.array(2, np.int64), "zero_i": np.array(0, np.int64), "one_i": np.array(1, np.int64),
        "zero_f": np.array(0.0, np.float32), "nleaf": np.array(2 ** LEVELS, np.int64),
        "nleaf_m1": np.array(2 ** LEVELS - 1, np.int64),
        "ax0": a(0), "ax1": a(1), "ax2": a(2), "axm1": a(-1), "axm2": a(-2), "zero_1d": a(0),
        "z6": a(0, 0, 0, 0, 0, 0), "z5": a(0, 0, 0, 0, 0), "z1": a(0),
        "s0": a(0), "s2": a(2), "s3": a(3), "s5": a(5),
        "shp_leaf_k": a(0, 0, 2 ** LEVELS, -1, HEAD_DIM), "shp_leaf_s": a(0, 0, 2 ** LEVELS, -1),
    }
    for l in range(LEVELS):
        half = 2 ** (LEVELS - l - 1)
        inits[f"half{l}_2"] = a(half, 2)
        inits[f"shp_pair{l}_k"] = a(0, 0, half, 2, -1, HEAD_DIM)
        inits[f"shp_pair{l}_s"] = a(0, 0, half, 2, -1)
    return [numpy_helper.from_array(v, f"gdnp/{k}") for k, v in inits.items()]


def main(src, dst):
    m = onnx.load(src, load_external_data=False)
    g = m.graph
    cons, prod = {}, {o: n for n in g.node for o in n.output}
    for n in g.node:
        for i in n.input:
            cons.setdefault(i, []).append(n)
    g.initializer.extend(shared_initializers())

    remove, insert_before = set(), {}
    loops = [n for n in g.node if n.op_type == "Loop"]
    for li, L in enumerate(loops):
        r = find_roles(L)
        (cfs,) = cons[L.output[1]]
        assert cfs.op_type == "ConcatFromSequence"
        remove.update({L.name, cfs.name})
        for inp in L.input[2:]:
            p = prod.get(inp)
            if p is not None and len(cons[inp]) == 1:
                remove.add(p.name)
        nd = Builder(f"gdnp/L{li}/")
        build_parallel(nd, r["q"], r["k"], r["v"], r["decay"], r["beta"], cfs.output[0])
        insert_before[cfs.name] = nd.nodes

    new = []
    for n in g.node:
        new.extend(insert_before.get(n.name, []))
        if n.name not in remove:
            new.append(n)
    del g.node[:]
    g.node.extend(new)
    while True:  # prune nodes that only fed the removed loops
        used = {i for n in g.node for i in n.input} | {o.name for o in g.output}
        keep = [n for n in g.node if any(o in used for o in n.output)]
        if len(keep) == len(g.node):
            break
        del g.node[:]
        g.node.extend(keep)

    onnx.save(m, dst)
    print(f"replaced {len(loops)} Loop ops -> {len(g.node)} nodes, max prompt {2 ** (LEVELS + LEAF_STEPS)} tokens")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
