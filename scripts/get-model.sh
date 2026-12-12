#!/usr/bin/env bash
# Downloads the PII model (bardsai/eu-pii-anonimization-multilang-v3, Apache-2.0, int8, 309 MB) from
# Hugging Face into models/ (git-ignored). The same files run in the browser (WebAssembly) and in Node.
# With --gpu, also the graphics card's fp16 files (420 MB; needs pip install onnx onnxruntime).
set -euo pipefail
cd "$(dirname "$0")/.."
BASE=https://huggingface.co/bardsai/eu-pii-anonimization-multilang-v3/resolve/main
DIR=models/bardsai/eu-pii-anonimization-multilang-v3
mkdir -p "$DIR/onnx"
for f in config.json tokenizer.json tokenizer_config.json onnx/model_quantized.onnx; do
  if [ -s "$DIR/$f" ]; then echo "have $f"; continue; fi
  echo "get  $f"
  curl -fL --retry 3 -C - -o "$DIR/$f.part" "$BASE/$f" && mv "$DIR/$f.part" "$DIR/$f"
done
# the graphics card's fp16 files are made from the original fp32 file (1.23 GB download, deleted after)
if [ "${1:-}" = "--gpu" ] && [ ! -s "$DIR/onnx/model_w8_fp16.onnx_data_1" ]; then
  curl -fL --retry 3 -C - -o "$DIR/onnx/model.onnx" "$BASE/onnx/model.onnx"
  python3 -I scripts/make-gpu-model.py "$DIR/onnx/model.onnx"
  rm "$DIR/onnx/model.onnx"
fi
