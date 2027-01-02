#!/usr/bin/env bash
# Run from server/ after vps:build.
set -euo pipefail
: "${ARDELVA_IMAGE:?set the matching application image}"
tag=${ARDELVA_IMAGE#ardelva-vps:}
[[ "$ARDELVA_IMAGE" == "ardelva-vps:$tag" && "$tag" =~ ^[a-zA-Z0-9_.-]+$ ]]
test -f dist/vps/client/index.html
args=()
if [[ -n ${EXTRA_CA:-} ]]; then args+=(--secret "id=extra_ca,src=$EXTRA_CA"); fi
docker build "${args[@]}" --target python-base -t ardelva-python:base sandbox
docker build -f runtime/node/sandbox/Worker.Dockerfile -t "ardelva-sandbox:$tag" .
docker build -f runtime/node/sandbox/Broker.Dockerfile -t "ardelva-broker:$tag" .
docker build --build-arg "WORKER=ardelva-sandbox:$tag" -f runtime/node/sandbox/Resident.Dockerfile -t "ardelva-tools:$tag" .
