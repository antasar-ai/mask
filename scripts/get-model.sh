#!/usr/bin/env bash
# Downloads the OpenAI Privacy Filter (Apache-2.0) from Hugging Face into models/ (git-ignored).
# q4f16 runs in the browser on the graphics card; q4 runs in Node (benchmarks, eval).
set -euo pipefail
cd "$(dirname "$0")/.."
BASE=https://huggingface.co/openai/privacy-filter/resolve/main
DIR=models/openai/privacy-filter
mkdir -p "$DIR/onnx"
for f in config.json tokenizer.json tokenizer_config.json viterbi_calibration.json \
         onnx/model_q4f16.onnx onnx/model_q4f16.onnx_data onnx/model_q4.onnx onnx/model_q4.onnx_data; do
  if [ -s "$DIR/$f" ]; then echo "have $f"; continue; fi
  echo "get  $f"
  curl -fL --retry 3 -C - -o "$DIR/$f.part" "$BASE/$f" && mv "$DIR/$f.part" "$DIR/$f"
done
