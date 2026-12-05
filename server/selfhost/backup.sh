#!/usr/bin/env bash
# 备份私有化部署的数据：对话、记忆、配置、密钥（数据库）和所有文件，外加运行时配置（含 MASTER_KEY）。
# 为了拿到一致的数据库快照，备份时会短暂停止服务（通常几秒）。
#   DATA_DIR  数据目录，默认 /var/lib/ardelva
#   KEEP      保留几份，默认 14
# 恢复：systemctl stop ardelva && tar -xzf 备份文件 -C "$DATA_DIR" && systemctl start ardelva
set -euo pipefail
DATA_DIR="${DATA_DIR:-/var/lib/ardelva}"
KEEP="${KEEP:-14}"
OUT="$DATA_DIR/backups"
mkdir -p "$OUT"
STAMP="$(date +%Y%m%d-%H%M%S)"
FILE="$OUT/ardelva-$STAMP.tar.gz"

running=0
if systemctl is-active --quiet ardelva 2>/dev/null; then running=1; systemctl stop ardelva; fi
trap 'if [[ $running -eq 1 ]]; then systemctl start ardelva; fi' EXIT
tar -czf "$FILE" -C "$DATA_DIR" state ardelva.env
chmod 600 "$FILE"
if [[ $running -eq 1 ]]; then systemctl start ardelva; fi
running=0

# 只保留最近 KEEP 份
ls -1t "$OUT"/ardelva-*.tar.gz 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
echo "已备份：$FILE（$(du -h "$FILE" | cut -f1)）"
