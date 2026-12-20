#!/bin/sh
# Ardelva 镜像的启动脚本：第一次启动时在数据卷里生成运行时配置，然后用和 install.sh 相同的启动器运行。
#   DATA_DIR    数据卷，默认 /data（state/ 是数据库和文件，ardelva.env 是运行时配置）
#   PUBLIC_URL  第一次启动时写进 ardelva.env 的对外地址（之后改 ardelva.env）
#   SANDBOX     on / off；默认看 /var/run/docker.sock 有没有挂进来
#   ARDELVA_TOKEN  可选：第一次启动时用这个访问令牌（默认随机生成，只在日志里显示一次）
set -eu
cd /app
DATA_DIR="${DATA_DIR:-/data}"
ENV_FILE="${ENV_FILE:-$DATA_DIR/ardelva.env}"
export DATA_DIR ENV_FILE
mkdir -p "$DATA_DIR/state"

if [ -z "${SANDBOX:-}" ]; then
  if [ -S /var/run/docker.sock ]; then SANDBOX=on; else SANDBOX=off; fi
fi
if [ "$SANDBOX" = off ]; then
  echo "[ardelva] 没有挂载 /var/run/docker.sock：不提供代码沙盒（run_python、附件 OCR），导出 PDF 退回浏览器打印"
  SANDBOX=off node selfhost/prepare.mjs
else
  env -u SANDBOX node selfhost/prepare.mjs
fi

if [ ! -f "$ENV_FILE" ]; then
  token="${ARDELVA_TOKEN:-$(openssl rand -hex 24)}"
  (
    umask 077
    cat > "$ENV_FILE" <<EOF
# Ardelva 运行时配置（说明见 selfhost/ardelva.env.example）。修改后重启容器
# MASTER_KEY 加密服务器上保存的 API Key，不要修改，并且要和数据一起备份
MASTER_KEY=$(openssl rand -base64 32)
PUBLIC_URL=${PUBLIC_URL:-http://localhost:${PORT:-8787}}
AUTH_TOKENS={"$token":"owner"}
ORG_SERVICE_MODE=separate
ORG_SINGLE=on
PERSONAL_STORAGE=sync
ORG_CREATE=allowlist
ORG_CREATORS=owner
EOF
  )
  echo "[ardelva] 已生成 $ENV_FILE"
  if [ -z "${ARDELVA_TOKEN:-}" ]; then
    echo "[ardelva] 访问令牌（网页登录页选「使用访问令牌」，只显示这一次）：$token"
  fi
fi

node selfhost/check.mjs
exec node selfhost/server.mjs
