#!/bin/sh
# Run inside the app image with a trusted, stopped backup on stdin.
set -eu
test ! -e /data/node-v1 && test ! -e /data/state || exit 1
stage=$(mktemp -d /data/.restore.XXXXXX)
trap 'rm -rf "$stage"' EXIT
tar -C "$stage" -xf -
test -s "$stage/node-v1/catalog.db"
node /app/verify-volume.mjs "$stage/node-v1" --node
mv -T "$stage/node-v1" /data/node-v1
