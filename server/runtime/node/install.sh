#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
sha256sum --check --quiet SHA256SUMS
docker compose version >/dev/null
image=$(cat image.txt)
if [[ -e compose.override.yaml ]]; then
  echo "升级前请停用旧版沙箱，升级后再启用同版扩展" >&2; exit 1
fi
[[ "$image" =~ ^ardelva-vps:[a-zA-Z0-9_.-]+-(amd64|arm64)$ ]]
[[ "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')" == "linux/${image##*-}" ]] || {
  echo "请使用与本机 Docker 架构一致的 Linux 安装包" >&2
  exit 1
}
port=${ARDELVA_PORT:-8787}
if [[ -f .env && -z ${ARDELVA_PORT:-} ]]; then
  port=$(sed -n 's/^ARDELVA_PORT=//p' .env)
fi
[[ "$port" =~ ^[1-9][0-9]{0,4}$ && "$port" -le 65535 ]]
mkdir -p private
chmod 700 private
config=private/ardelva.env
restore=
token=
if [[ "${1:-}" == --restore ]]; then
  restore=${2:?请指定备份文件的绝对路径}
  [[ ! -e "$config" && -s "$restore" ]] || { echo "恢复只允许在全新目录中进行" >&2; exit 1; }
elif [[ ! -e "$config" ]]; then
  url=${1:-http://127.0.0.1:$port}
  [[ "$url" =~ ^(https://[a-zA-Z0-9.-]+(:[0-9]+)?|http://(localhost|127\.0\.0\.1):[0-9]+)/?$ ]] || {
    echo "请提供不带路径的 HTTPS 地址或本机回环地址" >&2; exit 1
  }
elif (( $# )); then
  echo "已有配置，请直接运行 bash install.sh 升级" >&2; exit 1
fi
tools="ardelva-tools:${image#ardelva-vps:}"
if [[ "$(docker info --format '{{.CgroupDriver}}')" == none ]]; then
  echo "工具容器需要启用 Docker cgroups，请在受支持的主机上安装。" >&2; exit 1
fi
docker image load -i image.tar
docker image inspect "$image" "$tools" >/dev/null
export ARDELVA_TOOLS_IMAGE="$tools" ARDELVA_IMAGE="$image" ARDELVA_PORT="$port"
if [[ ! -e "$config" ]]; then
  temp=$(mktemp private/.install.XXXXXXXX)
  trap 'rm -f "$temp"' EXIT
  if [[ -n "$restore" ]]; then
    tar -xzOf "$restore" ardelva.env > "$temp"
    [[ -s "$temp" ]]
  else
    token=$(openssl rand -hex 32)
    key=$(openssl rand -base64 32)
    {
      echo "PUBLIC_URL=${url%/}"
      echo "MASTER_KEY=$key"
      printf 'AUTH_TOKENS={"%s":"owner"}\n' "$token"
      echo 'DEFAULT_SEARCH_MCP=off'
      echo 'SERVER_DEFAULT_ADMINS=owner'
      echo 'SERVER_DEFAULTS={"extract":{"kind":"localExtract"},"tts":{"kind":"appleTTS"}}'
      echo 'PERSONAL_STORAGE=sync'
      echo 'ORG_CREATE=allowlist'
      echo 'ORG_CREATORS=owner'
      echo 'ORG_SERVICE_MODE=separate'
    } > "$temp"
  fi
  # The bind-mounted file must be readable by the non-root user in the image.
  # Its parent on the host is accessible to the installing user only.
  chmod 444 "$temp"
  ln "$temp" "$config"
  if ! docker compose run --rm -T --no-deps --pull never --entrypoint sh app \
      -c 'test ! -e /data/node-v1 && test ! -e /data/state'; then
    unlink "$config"
    echo "无法确认数据卷为空。请检查项目名称并找回原始配置。" >&2; exit 1
  fi
  if [[ -n "$restore" ]]; then
    if ! tar -xzOf "$restore" state.tar | docker compose run --rm -T --no-deps --pull never \
      --entrypoint sh app -c 'mkdir /data/.restore && tar -C /data/.restore -xf - && test -s /data/.restore/node-v1/catalog.db && mv /data/.restore/node-v1 /data/node-v1 && rmdir /data/.restore'; then
      echo "恢复失败。请检查备份，在新的空项目中重试。" >&2
      exit 1
    fi
  fi
else
  # A changed project name or lost volume must never silently create a blank installation.
  docker compose run --rm -T --no-deps --pull never --entrypoint sh app \
    -c 'test -s /data/node-v1/catalog.db' || {
      echo "找不到原数据卷，请检查 Compose 项目名称或从备份恢复" >&2
      exit 1
    }
fi
printf 'ARDELVA_IMAGE=%s\nARDELVA_TOOLS_IMAGE=%s\nARDELVA_PORT=%s\n' "$image" "$tools" "$port" > .env
docker compose up -d --pull never --force-recreate --wait --wait-timeout 90
echo "已启动，监听 127.0.0.1:$port"
if [[ -n "$token" ]]; then
  printf '首次登录令牌（请保密） %s\n' "$token"
fi
