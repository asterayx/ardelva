#!/usr/bin/env bash
# stdout is JSONL. Run sequentially to reduce interference.
set -eu
cd "$(dirname "$0")"
for n in 1000 3000 5000 8000 10000 15000; do
  node --import tsx --expose-gc personal.mjs "$n"
done
node quantized.mjs
node --import tsx org.mjs
