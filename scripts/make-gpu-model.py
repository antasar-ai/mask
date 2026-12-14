#!/usr/bin/env python3
# Makes the graphics-card model: fp16 from the original fp32 file (onnx/model.onnx, 1.23 GB), but the word table
# (256,000 words of 768 numbers, 393 MB in fp16) in 8 bit with one scale a word, 197 MB. Saved as a small graph and
# two weight parts under 256 MiB each (wrangler puts at most 300 MiB a file into R2): 420 MB where all-fp16 was 616.
# Measured (probes/model-variants.ts, 100,000 characters against the fp32 file): the same speed as all-fp16 (10,900
# characters a second on an M1 Pro, 11,500 in Chrome), and of 2,034 names and numbers 9 missing and 15 extra
# (all-fp16: 10 and 15), person recall 81.0 (81.2). Int8 on the processor: 1,300 characters a second in Chrome.
#
# Only for a new build of the graphics card's model; everyone else gets the built files with `pnpm model`. After a
# build, change GPU_FILE and the lines in MODEL_FILES (packages/model/src/files.ts) to the new files, then `pnpm ship`.
# Usage (needs pip install onnx onnxruntime):
#   curl -fLo model.onnx https://huggingface.co/bardsai/eu-pii-anonimization-multilang-v3/resolve/main/onnx/model.onnx
#   python3 -I scripts/make-gpu-model.py model.onnx   (writes next to model.onnx)
import os
import sys

import numpy as np
import onnx
from onnx import helper, numpy_helper
from onnx.external_data_helper import _get_all_tensors, set_external_data
from onnxruntime.transformers.float16 import convert_float_to_float16

NAME = 'model_w8_fp16.onnx'
LIMIT = 256 << 20
# packages/model/src/files.ts names this file and loads exactly this many parts
PARTS = 2

src = sys.argv[1]
out = os.path.dirname(os.path.abspath(src))
m = onnx.load(src)
# the rotary embedding's sines and cosines lose too much in fp16: that part stays fp32, with casts at its edges
keep = [n.name for n in m.graph.node if '/rotary_emb/' in n.name]
m = convert_float_to_float16(m, keep_io_types=True, node_block_list=keep, force_fp16_initializers=False)

# the word table in 8 bit, one scale a word, read from the fp32 file: a word's numbers are off by at most 0.002
WORDS = 'model.embeddings.tok_embeddings.weight'
full = {t.name: t for t in onnx.load(src).graph.initializer}
table = numpy_helper.to_array(full[WORDS]).astype(np.float32)
del full
scale = np.maximum(np.abs(table).max(axis=1, keepdims=True), 1e-8) / 127
q = np.clip(np.round(table / scale), -127, 127).astype(np.int8)
assert float(np.abs(q * scale - table).max()) < 0.01
inits = m.graph.initializer
at = next(i for i, t in enumerate(inits) if t.name == WORDS)
del inits[at]
inits.insert(at, numpy_helper.from_array(q, WORDS + '.int8'))
inits.insert(at + 1, numpy_helper.from_array(scale.astype(np.float16), WORDS + '.scale'))
g = next(n for n in m.graph.node if n.op_type == 'Gather' and n.input[0] == WORDS)
ids, out_ = g.input[1], g.output[0]
k = list(m.graph.node).index(g)
m.graph.node.remove(g)
for j, node in enumerate([
    helper.make_node('Gather', [WORDS + '.int8', ids], ['/model/embeddings/words8'], name='/model/embeddings/Gather8'),
    helper.make_node('Cast', ['/model/embeddings/words8'], ['/model/embeddings/words16'], to=onnx.TensorProto.FLOAT16, name='/model/embeddings/Cast8'),
    helper.make_node('Gather', [WORDS + '.scale', ids], ['/model/embeddings/scale'], name='/model/embeddings/GatherScale'),
    helper.make_node('Mul', ['/model/embeddings/words16', '/model/embeddings/scale'], [out_], name='/model/embeddings/Scale'),
]):
    m.graph.node.insert(k + j, node)

for f in os.listdir(out):
    if f == NAME or f.startswith(NAME + '_data'):
        os.remove(os.path.join(out, f))
part, size = 0, 0
# weights and constants alike: a constant left in the graph would make the graph file large
for t in _get_all_tensors(m):
    if not t.HasField('raw_data') or len(t.raw_data) < 1024:
        continue
    n = len(t.raw_data)
    if size and size + n > LIMIT:
        part, size = part + 1, 0
    size += n
    set_external_data(t, NAME + '_data' + (f'_{part}' if part else ''))
if part + 1 != PARTS:
    sys.exit(f'{part + 1} parts, not {PARTS}: change PARTS here and GPU_PARTS in packages/model/src/files.ts')
assert all(len(t.raw_data) <= LIMIT for t in _get_all_tensors(m) if t.HasField('raw_data'))
# writes each part (appending tensor after tensor) and the graph without the weights
onnx.save_model(m, os.path.join(out, NAME))

import onnxruntime as ort

# the same labels as the original on a sentence of names, word for word
ids = np.array([[2] + list(range(1000, 1200, 7)) + [1]], dtype=np.int64)
feed = {'input_ids': ids, 'attention_mask': np.ones_like(ids)}
a = ort.InferenceSession(src, providers=['CPUExecutionProvider']).run(None, feed)[0].argmax(-1)
b = ort.InferenceSession(os.path.join(out, NAME), providers=['CPUExecutionProvider']).run(None, feed)[0].argmax(-1)
print(f'same label as fp32 on {int((a == b).sum())} of {a.size} tokens')
for f in sorted(os.listdir(out)):
    if f.startswith(NAME):
        print(f'{f}  {os.path.getsize(os.path.join(out, f)) / 1e6:.0f} MB')
