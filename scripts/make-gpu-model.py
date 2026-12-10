#!/usr/bin/env python3
# Makes the graphics-card model: fp16 from the original fp32 file (onnx/model.onnx, 1.23 GB), saved as a small
# graph and three weight parts under 256 MiB each (wrangler puts at most 300 MiB a file into R2). The word table
# alone is 393 MB in fp16: it is stored as two halves that a Concat joins when the model loads.
# Measured on 60,000 characters in Chrome on a laptop: 11,000 characters a second against 1,100 for int8 on the
# processor, and no more names missed (probes/sense.ts).
#
# Usage: python3 -I scripts/make-gpu-model.py models/bardsai/eu-pii-anonimization-multilang-v3/onnx/model.onnx
# Needs: pip install onnx onnxruntime
import os
import sys

import numpy as np
import onnx
from onnx import helper, numpy_helper
from onnx.external_data_helper import _get_all_tensors, set_external_data
from onnxruntime.transformers.float16 import convert_float_to_float16

NAME = 'model_fp16.onnx'
LIMIT = 256 << 20
# packages/model/src/pii-model.ts loads exactly this many parts
PARTS = 3

src = sys.argv[1]
out = os.path.dirname(os.path.abspath(src))
m = onnx.load(src)
# the rotary embedding's sines and cosines lose too much in fp16: that part stays fp32, with casts at its edges
keep = [n.name for n in m.graph.node if '/rotary_emb/' in n.name]
m = convert_float_to_float16(m, keep_io_types=True, node_block_list=keep, force_fp16_initializers=False)

# the word table, split in two along the vocabulary: no tensor may be larger than a part
WORDS = 'model.embeddings.tok_embeddings.weight'
inits = m.graph.initializer
at = next(i for i, t in enumerate(inits) if t.name == WORDS)
table = numpy_helper.to_array(inits[at])
half = table.shape[0] // 2
del inits[at]
for k, piece in enumerate((table[:half], table[half:])):
    inits.insert(at + k, numpy_helper.from_array(np.ascontiguousarray(piece), f'{WORDS}.{k}'))
for n in m.graph.node:
    n.input[:] = [WORDS + '.joined' if i == WORDS else i for i in n.input]
m.graph.node.insert(0, helper.make_node('Concat', [f'{WORDS}.0', f'{WORDS}.1'], [WORDS + '.joined'], axis=0, name='/model/embeddings/join'))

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
    sys.exit(f'{part + 1} parts, not {PARTS}: change PARTS here and GPU_PARTS in packages/model/src/pii-model.ts')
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
