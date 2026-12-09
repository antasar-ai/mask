#!/usr/bin/env bash
# Upload the files that are too large for Cloudflare static assets into the R2 bucket:
# the ONNX Runtime files (from dist/ort) and the model (from the repo's models/ folder).
# Usage: scripts/upload-large.sh [--local]   (--local fills the bucket of `wrangler dev`)
# wrangler uploads at most 300 MiB per object; the model's weight file is larger, so with --remote it
# is uploaded through R2's S3 API with rclone (configure a remote named "r2" first).
set -euo pipefail
cd "$(dirname "$0")/.."
BUCKET=antasar-mask-large
WHERE=${1:---remote}
MODEL_DIR=../../models/openai/privacy-filter

put() { npx wrangler r2 object put "$BUCKET/$1" --file "$2" "$WHERE" >/dev/null && echo "uploaded $1"; }

for f in dist/ort/*; do put "ort/$(basename "$f")" "$f"; done
for f in config.json tokenizer.json tokenizer_config.json onnx/model_q4f16.onnx; do put "models/openai/privacy-filter/$f" "$MODEL_DIR/$f"; done
DATA=onnx/model_q4f16.onnx_data
if [ "$WHERE" = "--local" ]; then
  put "models/openai/privacy-filter/$DATA" "$MODEL_DIR/$DATA"
else
  rclone copyto "$MODEL_DIR/$DATA" "r2:$BUCKET/models/openai/privacy-filter/$DATA" --s3-upload-cutoff 100M --s3-chunk-size 100M
  echo "uploaded models/openai/privacy-filter/$DATA"
fi
