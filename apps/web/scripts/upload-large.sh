#!/usr/bin/env bash
# Upload the model into the R2 bucket: it is too large for Cloudflare static assets (from the repo's models/
# folder, see scripts/get-model.sh and scripts/make-gpu-model.py).
# Usage: scripts/upload-large.sh [--local]   (--local fills the bucket of `wrangler dev`)
# Every file is under wrangler's 300 MiB limit per object: the processor's weights are 294 MiB, the graphics
# card's come in three parts of at most 256 MiB.
set -euo pipefail
cd "$(dirname "$0")/.."
BUCKET=antasar-mask-large
WHERE=${1:---remote}
MODEL=bardsai/eu-pii-anonimization-multilang-v3

put() { npx wrangler r2 object put "$BUCKET/$1" --file "$2" "$WHERE" >/dev/null && echo "uploaded $1"; }

for f in config.json tokenizer.json tokenizer_config.json onnx/model_quantized.onnx onnx/model_fp16.onnx onnx/model_fp16.onnx_data onnx/model_fp16.onnx_data_1 onnx/model_fp16.onnx_data_2; do put "models/$MODEL/$f" "../../models/$MODEL/$f"; done
