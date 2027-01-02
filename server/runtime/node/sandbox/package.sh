#!/usr/bin/env bash
set -euo pipefail
: "${ARDELVA_IMAGE:?set the matching release application image}"
tag=${ARDELVA_IMAGE#ardelva-vps:}
[[ "$ARDELVA_IMAGE" == "ardelva-vps:$tag" && "$tag" =~ ^[a-zA-Z0-9_.-]+$ ]]
for part in broker sandbox; do
  [[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "ardelva-$part:$tag")" == "linux/${tag##*-}" ]]
done
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/ardelva" dist/release
cp runtime/node/sandbox/enable-sandbox.sh "$stage/ardelva"
sed "s/RELEASE_TAG/$tag/g" runtime/node/sandbox/compose.sandbox.yaml > "$stage/ardelva/compose.sandbox.yaml"
docker image save "ardelva-broker:$tag" "ardelva-sandbox:$tag" > "$stage/ardelva/sandbox-images.tar"
(cd "$stage/ardelva" && sha256sum sandbox-images.tar compose.sandbox.yaml enable-sandbox.sh > sandbox.sha256)
file="ardelva-sandbox-$tag.tar.gz"
compress=(gzip -1)
if command -v pigz >/dev/null; then compress=(pigz -p 3 -1); fi
tar -C "$stage" -cf - ardelva | "${compress[@]}" > "dist/release/$file"
(cd dist/release && sha256sum "$file" > "$file.sha256")
