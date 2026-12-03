import numpy as np, onnxruntime as ort, onnx
from onnx import helper, TensorProto as TP
H, D, T = 16, 128, 93
F = lambda n: helper.make_tensor_value_info(n, TP.FLOAT, None)
node = helper.make_node("LinearAttention", ["q","k","v","state","decay","beta"], ["out","new_state"], domain="com.microsoft",
                        q_num_heads=H, kv_num_heads=H, update_rule="gated_delta", chunk_size=64)
g = helper.make_graph([node], "la", [F(x) for x in ["q","k","v","state","decay","beta"]], [F("out"), F("new_state")])
m = helper.make_model(g, opset_imports=[helper.make_opsetid("",21), helper.make_opsetid("com.microsoft",1)]); m.ir_version=10
onnx.save(m, "web/la.onnx")
rng = np.random.default_rng(0)
base = rng.normal(size=D)
k = rng.normal(size=(1,T,H,D)) + 4*base; k /= np.linalg.norm(k,axis=-1,keepdims=True)
q = rng.normal(size=(1,T,H,D)); q /= np.linalg.norm(q,axis=-1,keepdims=True); q /= np.sqrt(D)
v = rng.normal(size=(1,T,H,D)); beta = rng.uniform(0.3,1,(1,T,H)); dec = -rng.uniform(0,0.1,(1,T,H))
# exact recurrence reference
S = np.zeros((H,D,D)); ref=[]
for t in range(T):
    S = S*np.exp(dec[0,t])[:,None,None]
    d = (v[0,t] - np.einsum('hk,hkv->hv', k[0,t], S))*beta[0,t,:,None]
    S = S + k[0,t][:,:,None]*d[:,None,:]
    ref.append(np.einsum('hk,hkv->hv', q[0,t], S))
ref = np.stack(ref)[None]  # [1,T,H,D]
feeds = {"q": q.reshape(1,T,H*D), "k": k.reshape(1,T,H*D), "v": v.reshape(1,T,H*D), "state": np.zeros((1,H,D,D)),
         "decay": dec, "beta": beta}
feeds = {a: b.astype(np.float32) for a,b in feeds.items()}
np.savez("web/la_inputs.npz", **feeds, ref=ref.astype(np.float32))
import json; json.dump({a: {"shape": list(b.shape), "data": b.ravel().tolist()} for a,b in feeds.items()} | {"ref": ref.ravel().tolist()}, open("web/la_inputs.json","w"))
s = ort.InferenceSession("web/la.onnx", providers=["CPUExecutionProvider"])
out, st = s.run(None, feeds)
print("CPU ort", ort.__version__, "out", out.shape, "max err vs exact recurrence", np.abs(out.reshape(ref.shape)-ref).max(), "max|ref|", np.abs(ref).max())
