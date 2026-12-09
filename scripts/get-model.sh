#!/usr/bin/env bash
# Downloads the PII model (bardsai/eu-pii-anonimization-multilang-v3, Apache-2.0, int8, 309 MB) from
# Hugging Face into models/ (git-ignored). The same files run in the browser (WebAssembly) and in Node.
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
