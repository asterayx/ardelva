#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
cd "$(dirname "$0")"
sha256sum --check --quiet SHA256SUMS
docker compose version >/dev/null
# Non-interactive installs, upgrades and restores keep their old defaults.
knowledge=
token_file=
declare -A approved=()
official=()
only=0
positional=()
while (( $# )); do
  case "$1" in
    --knowledge|--knowledge-only)
      [[ -z "$knowledge" ]] || { echo "请只指定一次知识包选项" >&2; exit 1; }
      if [[ "$1" == --knowledge-only ]]; then only=1; fi
      knowledge=${2:?请提供知识包编号、all 或 none}
      shift 2 ;;
    --authorize-official)
      [[ "${2:-}" == M05 || "${2:-}" == M11 ]] || { echo "仅支持 M05 或 M11" >&2; exit 1; }
      [[ "${3:-}" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,95}$ && -z "${approved[$2]:-}" ]] ||
        { echo "请为每个来源提供一次有效的非敏感授权记录编号" >&2; exit 1; }
      approved[$2]=$3
      shift 3 ;;
    --knowledge-token-file)
      token_file=${2:?请提供只读令牌文件的绝对路径}
      [[ "$token_file" = /* && -f "$token_file" && -s "$token_file" && -r "$token_file" ]] ||
        { echo "无法读取只读令牌文件" >&2; exit 1; }
      shift 2 ;;
    --restore) positional+=("$1" "${2:?请指定备份文件的绝对路径}"); shift 2 ;;
    --*) echo "未知安装参数" >&2; exit 1 ;;
    *) positional+=("$1"); shift ;;
  esac
done
set -- "${positional[@]}"
if [[ "${1:-}" == --restore ]]; then
  [[ $# == 2 && -z "$knowledge$token_file" && ${#approved[@]} == 0 ]] || { echo "请先完成恢复，再单独安装知识包" >&2; exit 1; }
elif (( $# > 1 )); then
  echo "只能指定一个服务地址" >&2; exit 1
elif [[ -z "$knowledge" && ${#approved[@]} == 0 && ! -e private/ardelva.env && -t 0 ]]; then
  cat >&2 <<'MENU'
Ardelva Knowledge · 选择预装知识包
  专业工作智能
    01 企业管理        02 法务合规        03 企业运营
    04 商业分析        05 财务投研        06 全球市场
    07 工程与产品研发
  个人生活智能
    08 易学占筮        09 中国古典文学    10 地理与旅行
    11 食品营养与生活管理
选包将启用分析表，创建或复用知识组织。建议预留 50 GB。
专业包使用完整归档，个人包支持独立下载。
  官网图文扩展（可单选或追加，如 08,M05。all 和 work 均不包含）
    M05 NASA 系统工程手册       M11 Azure Architecture Center 选集
  仅在确认授权后下载。请在管理中心审阅图文并确认安装。
MENU
  read -r -p "输入编号（逗号分隔）、all、work 或 life，回车跳过：" knowledge
fi
knowledge=${knowledge//，/,}
knowledge=${knowledge// /}
[[ "$knowledge" != ,* && "$knowledge" != *, && "$knowledge" != *,,* ]] || { echo "无效的知识包编号" >&2; exit 1; }
IFS=, read -ra selected <<< "$knowledge"
knowledge=
declare -A requested=()
for id in "${selected[@]}"; do
  case "$id" in
    none) [[ ${#selected[@]} == 1 ]] || exit 1; continue ;;
    M05|M11) requested[$id]=1; continue ;;
    all) group=({01..11}) ;;
    work) group=({01..07}) ;;
    life) group=({08..11}) ;;
    [1-9]|0[1-9]|10|11) printf -v id '%02d' "$((10#$id))"; group=("$id") ;;
    *) echo "无效的知识包编号，允许 01 至 11、M05、M11" >&2; exit 1 ;;
  esac
  for pack in "${group[@]}"; do
    if [[ ",$knowledge," != *",$pack,"* ]]; then knowledge+="${knowledge:+,}$pack"; fi
  done
done
for source in M05 M11; do
  [[ -n "${requested[$source]:-}${approved[$source]:-}" ]] || continue
  if [[ -z "${approved[$source]:-}" ]]; then
    [[ -t 0 ]] || { echo "无人值守需明确指定 --authorize-official $source 授权记录编号" >&2; exit 1; }
    if [[ "$source" == M05 ]]; then
      echo "NASA 手册。核实第三方图表、照片、标识及署名要求，勿暗示 NASA 背书。"
      echo "https://www.sti.nasa.gov/disclaimers/  https://www.nasa.gov/nasa-brand-center/images-and-media/"
    else
      echo "Azure 选集。需覆盖文章及图示的专项许可或书面授权，Learn 通用条款不足。"
      echo "https://learn.microsoft.com/en-us/legal/termsofuse"
    fi
    read -r -p "确认 $source 允许下载、转换及组织内共享，请输入非敏感授权记录编号（回车跳过）：" ref
    [[ -n "$ref" ]] || continue
    [[ "$ref" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,95}$ ]] || { echo "授权记录编号格式无效" >&2; exit 1; }
    approved[$source]=$ref
  fi
  official+=("$source" "${approved[$source]}")
done
provision="${knowledge}${official[*]}"
if [[ ( -z "$knowledge" && -n "$token_file" ) || ( -z "$provision" && "$only" == 1 ) ]]; then
  echo "请先选择知识包" >&2; exit 1
fi
github=
if [[ -n "$knowledge" ]]; then
  echo "所选知识包 $knowledge。新令牌会保存在应用私有卷，供管理中心下载后续知识包。" >&2
  if [[ -n "$token_file" ]]; then
    github=$(<"$token_file")
  elif [[ -t 0 ]]; then
    read -r -s -p "GitHub 仓库 Contents 只读令牌（回车使用已有凭据或缓存）：" github
    echo >&2
  fi
  [[ -z "$github" || "$github" =~ ^[A-Za-z0-9_.=-]{1,4096}$ ]] || { echo "GitHub 令牌格式错误" >&2; exit 1; }
  if [[ ! -e private/ardelva.env && -z "$github" ]]; then
    echo "首次自动下载需提供只读令牌。可用 --knowledge none 跳过预装。" >&2; exit 1
  fi
fi
install_knowledge() {
  [[ -n "$provision" ]] || return 0
  if ! printf '%s' "$github" | docker compose exec -T app node /app/knowledge/setup.mjs "${knowledge:-none}" "${official[@]}"; then
    echo "保留现有服务。请在知识包管理页面检查状态并重试。" >&2
    if [[ -n "$knowledge" ]]; then echo "离线包可用 bash install.sh --knowledge-only $knowledge 重试。" >&2; fi
    return 1
  fi
}
if (( only )); then
  [[ $# == 0 && -f private/ardelva.env && -s .env ]] || { echo "请在已安装目录中重试" >&2; exit 1; }
  install_knowledge
  exit 0
fi

image=$(cat image.txt)
if [[ -f compose.override.yaml ]] && grep -Eq 'ardelva-broker:|^[[:space:]]*SANDBOX_IMAGE:' compose.override.yaml; then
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
  port=${port:-8787}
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
      if [[ -n "$provision" ]]; then echo 'ANALYTICAL_TABLES=on'; else echo 'ANALYTICAL_TABLES=off'; fi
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
      --entrypoint sh app /app/restore-volume.sh; then
      unlink "$config"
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
  if [[ -n "$provision" ]] && ! grep -qx 'ANALYTICAL_TABLES=on' "$config"; then
    echo "已选择知识包，将启用分析表并保留原有账号与密钥。"
    temp=$(mktemp private/.install.XXXXXXXX)
    trap 'rm -f "$temp"' EXIT
    sed '/^[[:space:]]*ANALYTICAL_TABLES[[:space:]]*=/d' "$config" > "$temp"
    printf '\nANALYTICAL_TABLES=on\n' >> "$temp"
    chmod 444 "$temp"
    mv -f "$temp" "$config"
  fi
fi
# Keep the project/volume, custom Compose files, socket and all unrelated keys.
[[ ! -L .env ]] || { echo "请在实际安装目录更新 .env，不能替换符号链接" >&2; exit 1; }
next=$(mktemp .env.XXXXXXXX)
if [[ -e .env ]]; then
  sed -E '/^[[:space:]]*(export[[:space:]]+)?(ARDELVA_IMAGE|ARDELVA_TOOLS_IMAGE|ARDELVA_PORT)[[:space:]]*=/d' .env > "$next"
fi
if [[ -s "$next" && -n "$(tail -c 1 "$next")" ]]; then printf '\n' >> "$next"; fi
printf 'ARDELVA_IMAGE=%s\nARDELVA_TOOLS_IMAGE=%s\nARDELVA_PORT=%s\n' "$image" "$tools" "$port" >> "$next"
mv -f "$next" .env
docker compose up -d --pull never --force-recreate --wait --wait-timeout 90
echo "已启动，监听 127.0.0.1:$port"
if [[ -n "$token" ]]; then
  printf '首次登录令牌（请保密） %s\n' "$token"
fi
install_knowledge
