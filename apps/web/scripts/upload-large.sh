#!/usr/bin/env bash
# Upload the files that are too large for Cloudflare static assets into the R2 bucket:
# the ONNX Runtime files (from dist/ort) and the model (from the repo's models/ folder, see scripts/get-model.sh).
# Usage: scripts/upload-large.sh [--local]   (--local fills the bucket of `wrangler dev`)
# Every file is under wrangler's 300 MiB limit per object (the model's weights are 294 MiB).
set -euo pipefail
cd "$(dirname "$0")/.."
BUCKET=antasar-mask-large
WHERE=${1:---remote}
MODEL=bardsai/eu-pii-anonimization-multilang-v3

put() { npx wrangler r2 object put "$BUCKET/$1" --file "$2" "$WHERE" >/dev/null && echo "uploaded $1"; }

for f in dist/ort/*; do put "ort/$(basename "$f")" "$f"; done
for f in config.json tokenizer.json tokenizer_config.json onnx/model_quantized.onnx; do put "models/$MODEL/$f" "../../models/$MODEL/$f"; done
