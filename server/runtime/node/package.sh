#!/usr/bin/env bash
# Run from server/ after testing the exact local image.
set -euo pipefail
: "${ARDELVA_IMAGE:?specify the tested image}"
[[ "$ARDELVA_IMAGE" =~ ^ardelva-vps:([a-zA-Z0-9_.-]+)-(amd64|arm64)$ ]]
name="ardelva-${ARDELVA_IMAGE#*:}"
arch=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$ARDELVA_IMAGE")
[[ "$arch" == "linux/${ARDELVA_IMAGE##*-}" ]]
[[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "ardelva-tools:${ARDELVA_IMAGE#*:}")" == "$arch" ]]
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/ardelva" dist/release
cp runtime/node/{README.md,install.sh,backup.sh,compose.yaml} "$stage/ardelva/"
printf '%s\n' "$ARDELVA_IMAGE" > "$stage/ardelva/image.txt"
docker image save "$ARDELVA_IMAGE" "ardelva-tools:${ARDELVA_IMAGE#*:}" > "$stage/ardelva/image.tar"
(cd "$stage/ardelva" && sha256sum image.tar image.txt compose.yaml install.sh backup.sh README.md > SHA256SUMS)
compress=(gzip -1)
if command -v pigz >/dev/null; then compress=(pigz -p 3 -1); fi
tar -C "$stage" -cf - ardelva | "${compress[@]}" > "dist/release/$name.tar.gz"
(cd dist/release && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
