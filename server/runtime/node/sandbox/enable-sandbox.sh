#!/usr/bin/env bash
# Execute from a private, already installed Ardelva release directory.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
test -f .env && test -s private/ardelva.env || { echo '请先完成同版主服务安装' >&2; exit 1; }
sha256sum --check --quiet sandbox.sha256
image=$(cat image.txt)
tag=${image#ardelva-vps:}
[[ "$tag" =~ ^[a-zA-Z0-9_.-]+$ && "$image" == "ardelva-vps:$tag" ]]
grep -Fxq "ARDELVA_IMAGE=$image" .env
grep -Fxq "    image: ardelva-broker:$tag" compose.sandbox.yaml
if [[ -e compose.override.yaml ]] && ! cmp -s compose.override.yaml compose.sandbox.yaml; then
  echo '请先备份并移走原有 compose.override.yaml' >&2; exit 1
fi
if [[ "$(docker info --format '{{.CgroupDriver}}')" == none ]]; then
  echo '沙箱需要 Docker 的 cgroups 资源限制，请先启用后重试。' >&2
  exit 1
fi
docker image load -i sandbox-images.tar
docker image inspect "ardelva-broker:$tag" "ardelva-sandbox:$tag" >/dev/null
docker compose -f compose.yaml -f compose.sandbox.yaml config --quiet
cp compose.sandbox.yaml compose.override.yaml
docker compose up -d --pull never --wait --wait-timeout 120
echo '已切换为动态沙箱'
