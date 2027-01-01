#!/usr/bin/env bash
# Ardelva 私有化部署：在一台全新的 Ubuntu 22.04 / 24.04 或 Debian 12 服务器上安装。
#
# 把 server/ 目录传到服务器（例如 rsync -a --exclude node_modules --exclude dist server/ root@vps:/opt/ardelva-source/），然后：
#   sudo bash /opt/ardelva-source/selfhost/install.sh --domain agent.example.com
#
# 做的事：
#   1. 安装 Docker（沙盒）、Node.js 22、Caddy（HTTPS，自动申请证书）
#   2. 建系统用户 ardelva，构建网页和 Worker，生成私有化配置
#   3. 生成 /var/lib/ardelva/ardelva.env（主密钥、访问令牌），注册 systemd 服务并启动
#   4. 每天 03:30 备份数据到 /var/lib/ardelva/backups（保留 14 份）
# 重复运行是安全的：已有的数据和配置不会被覆盖，相当于升级。
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR=/var/lib/ardelva
DOMAIN=""
PORT=8787
NO_CADDY=0
NO_SANDBOX=0
PERSONAL_DEFAULTS=0
ORGANIZATION=""
CHECK_ARGS=0

usage() {
  cat <<EOF
用法：sudo bash selfhost/install.sh [--domain 域名] [--data 数据目录] [--port 端口] [--no-caddy] [--no-sandbox]
  --domain     对外域名（DNS 已指向这台服务器）。会用 Caddy 自动申请 HTTPS 证书
  --data       数据目录，默认 /var/lib/ardelva
  --port       应用在本机监听的端口，默认 8787（只监听 127.0.0.1）
  --check-args 仅检查安装参数，不修改系统
  --no-caddy   不装 Caddy（已经有 Nginx 等反向代理时）
  --no-sandbox 不装 Docker，不提供 run_python 代码沙盒
  --personal-defaults  新安装时为个人账号启用 tg.ardelva.ai 的默认模型和服务
  --organization 名称  新安装时所有用户自动加入指定组织，owner 为所有者
  已有 ardelva.env 会保留原值，后两项请改为编辑现有文件
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2 ;;
    --data) DATA_DIR="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --check-args) CHECK_ARGS=1; shift ;;
    --no-caddy) NO_CADDY=1; shift ;;
    --no-sandbox) NO_SANDBOX=1; shift ;;
    --personal-defaults) PERSONAL_DEFAULTS=1; shift ;;
    --organization) ORGANIZATION="${2:?请指定组织名称}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1"; usage; exit 1 ;;
  esac
done

say() { echo -e "\033[1;34m==>\033[0m $*"; }
[[ "$PORT" =~ ^[1-9][0-9]{0,4}$ && "$PORT" -lt 65535 ]] || { echo "端口必须在 1 至 65534 之间"; exit 1; }
[[ -z "$DOMAIN" || "$DOMAIN" =~ ^[a-zA-Z0-9][.a-zA-Z0-9-]*$ ]] || { echo "请填写不带协议和端口的域名"; exit 1; }
[[ "$DATA_DIR" =~ ^/[[:alnum:]_./-]+$ && "$DATA_DIR" != *..* ]] || { echo "请使用不含空格的绝对数据路径"; exit 1; }
[[ -z "$ORGANIZATION" || "$ORGANIZATION" =~ ^[[:alnum:]_.-][[:alnum:]_.\ -]{0,63}$ ]] || { echo "请使用不超过 64 个字的组织名称，可含空格、点、短横线和下划线"; exit 1; }
if [[ -e "$DATA_DIR/ardelva.env" && ( -n "$ORGANIZATION" || "$PERSONAL_DEFAULTS" == 1 ) ]]; then
  echo "已存在运行时配置。请直接编辑 ardelva.env，保留主密钥和原登录信息。"
  exit 1
fi
if [[ $CHECK_ARGS -eq 1 ]]; then echo "安装参数有效"; exit 0; fi
[[ $EUID -eq 0 ]] || { echo "请用 root 运行（sudo）"; exit 1; }
[[ -f "$APP_DIR/package.json" && -f "$APP_DIR/wrangler.jsonc" ]] || { echo "$APP_DIR 不是 Ardelva 的 server 目录"; exit 1; }
. /etc/os-release
case "$ID" in ubuntu|debian) ;; *) echo "目前只支持 Ubuntu / Debian（当前：$ID）"; exit 1 ;; esac

export DEBIAN_FRONTEND=noninteractive
say "安装基础软件"
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg openssl rsync >/dev/null

# Node.js 22（wrangler / workerd 需要）
if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]]; then
  say "安装 Node.js 22"
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -qq && apt-get install -y -qq nodejs >/dev/null
fi

# Docker（run_python 沙盒）
if [[ $NO_SANDBOX -eq 0 ]] && ! command -v docker >/dev/null; then
  say "安装 Docker"
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/$ID/gpg" | gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq && apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin >/dev/null
  systemctl enable --now docker
fi

# Caddy（HTTPS）
if [[ -n "$DOMAIN" && $NO_CADDY -eq 0 ]] && ! command -v caddy >/dev/null; then
  say "安装 Caddy"
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq caddy >/dev/null
fi

say "创建系统用户和目录"
id ardelva >/dev/null 2>&1 || useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin ardelva
# 沙盒容器由 Worker 通过 Docker 启动。注意：docker 组的权限等同于 root，这台机器应只用来跑 Ardelva
if [[ $NO_SANDBOX -eq 0 ]]; then usermod -aG docker ardelva; fi
install -d -o ardelva -g ardelva -m 0750 "$DATA_DIR" "$DATA_DIR/state" "$DATA_DIR/backups"
# Build a new release without touching the directory used by the running process.
install -d -o root -g root -m 0755 /opt/ardelva-releases /usr/local/lib/ardelva
release=$(mktemp -d /opt/ardelva-releases/release.XXXXXXXX)
rsync -a --exclude /node_modules --exclude /dist --exclude /.wrangler --exclude /.git "$APP_DIR/" "$release/"
install -o root -g root -m 0750 "$APP_DIR/selfhost/backup.sh" /usr/local/lib/ardelva/backup.sh
install -o root -g root -m 0750 "$APP_DIR/selfhost/restore.sh" /usr/local/lib/ardelva/restore.sh
install -d -o root -g root -m 0750 /usr/local/lib/ardelva/analytics
install -o root -g root -m 0750 "$APP_DIR/selfhost/analytics/verify.py" /usr/local/lib/ardelva/analytics/verify.py
APP_DIR="$release"
chown -R ardelva:ardelva "$APP_DIR"

say "构建（网页 + Worker，和云端版是同一份代码）"
cd "$APP_DIR"
sudo -u ardelva -H npm ci --no-audit --no-fund --loglevel=error
sudo -u ardelva -H npm run build --silent
if [[ $NO_SANDBOX -eq 1 ]]; then sudo -u ardelva -H env SANDBOX=off node selfhost/prepare.mjs
else sudo -u ardelva -H node selfhost/prepare.mjs; fi

ENV_FILE="$DATA_DIR/ardelva.env"
TOKEN=""
if [[ ! -f "$ENV_FILE" ]]; then
  say "生成运行时配置 $ENV_FILE"
  TOKEN="$(openssl rand -hex 24)"
  PUBLIC_URL="http://127.0.0.1:$PORT"
  [[ -n "$DOMAIN" ]] && PUBLIC_URL="https://$DOMAIN"
  ( umask 077; set -o noclobber
    cat > "$ENV_FILE" <<EOF
# Ardelva 运行时配置（说明见 selfhost/ardelva.env.example）。修改后：systemctl restart ardelva
# MASTER_KEY 加密服务器上保存的 API Key，不要修改，并且要和数据一起备份
MASTER_KEY=$(openssl rand -base64 32)
PUBLIC_URL=$PUBLIC_URL
AUTH_TOKENS={"$TOKEN":"owner"}
ORG_SERVICE_MODE=separate
ORG_SINGLE=on
PERSONAL_STORAGE=sync
ORG_CREATE=allowlist
ORG_CREATORS=owner
EOF
    if [[ -n "$ORGANIZATION" ]]; then
      printf 'DEFAULT_ORG=%s\nDEFAULT_ORG_OWNER=owner\n' "$ORGANIZATION" >> "$ENV_FILE"
    fi
    if [[ $PERSONAL_DEFAULTS -eq 1 ]]; then
      echo "DEFAULT_LLM_BASE_URL=https://tg.ardelva.ai/v1" >> "$ENV_FILE"
    fi
  )
  chown ardelva:ardelva "$ENV_FILE"
  chmod 600 "$ENV_FILE"
fi

say "检查私有服务配置"
sudo -u ardelva -H env DATA_DIR="$DATA_DIR" node selfhost/check.mjs

unit=/etc/systemd/system/ardelva.service
if [[ -f "$unit" ]]; then
  DATA_DIR="$DATA_DIR" /usr/local/lib/ardelva/backup.sh
  cp -- "$unit" /usr/local/lib/ardelva/previous.service
  rollback_release() {
    local status=$?
    if ((status != 0)); then
      echo "升级失败，恢复原服务定义。数据恢复请使用刚才的快照。" >&2
      cp /usr/local/lib/ardelva/previous.service "$unit"
      systemctl daemon-reload
      systemctl restart ardelva
    fi
  }
  trap rollback_release EXIT
fi

say "注册 systemd 服务"
cat > /etc/systemd/system/ardelva.service <<EOF
[Unit]
Description=Ardelva agent（私有化部署）
After=network-online.target docker.service
Wants=network-online.target

[Service]
User=ardelva
Group=ardelva
WorkingDirectory=$APP_DIR
Environment=DATA_DIR=$DATA_DIR
Environment=HOST=127.0.0.1
Environment=PORT=$PORT
Environment=NODE_ENV=production
ExecStart=$(command -v node) $APP_DIR/selfhost/server.mjs
Restart=always
RestartSec=5
KillMode=mixed
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/ardelva-backup.service <<EOF
[Unit]
Description=Ardelva 数据备份

[Service]
Type=oneshot
Environment=DATA_DIR=$DATA_DIR
ExecStart=/usr/local/lib/ardelva/backup.sh
EOF
cat > /etc/systemd/system/ardelva-backup.timer <<EOF
[Unit]
Description=每天备份 Ardelva 数据

[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now ardelva-backup.timer >/dev/null
systemctl enable ardelva >/dev/null
systemctl restart ardelva

if [[ -n "$DOMAIN" && $NO_CADDY -eq 0 ]]; then
  say "配置 Caddy：https://$DOMAIN"
  cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	encode zstd gzip
	reverse_proxy 127.0.0.1:$PORT
}
EOF
  systemctl reload caddy || systemctl restart caddy
fi

say "等待服务启动（第一次要构建沙盒镜像，可能需要几分钟）"
for _ in $(seq 1 300); do
  curl -fs "http://127.0.0.1:$PORT/api/health" >/dev/null && break
  sleep 2
done
if curl -fs "http://127.0.0.1:$PORT/api/health" >/dev/null; then
  sudo -u ardelva -H env DATA_DIR="$DATA_DIR" PORT="$PORT" node selfhost/check.mjs --health
  trap - EXIT
  say "完成"
else
  echo "服务还没起来，查看日志：journalctl -u ardelva -f"
  exit 1
fi

URL="http://127.0.0.1:$PORT"
[[ -n "$DOMAIN" ]] && URL="https://$DOMAIN"
echo
echo "  地址：      $URL"
if [[ -n "$TOKEN" ]]; then
  echo "  访问令牌：  $TOKEN"
  echo "              （网页登录页选「使用访问令牌」，iPhone：设置 > 云端 Agent > 使用访问令牌。只显示这一次）"
fi
echo "  配置文件：  $ENV_FILE"
echo "  数据目录：  $DATA_DIR/state（备份在 $DATA_DIR/backups）"
echo "  日志：      journalctl -u ardelva -f"
