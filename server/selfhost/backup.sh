#!/usr/bin/env bash
# 只在完整快照通过校验后发布。恢复步骤见 selfhost/README.md。
set -euo pipefail
umask 077
script_dir=$(dirname "$(realpath "$0")")
DATA_DIR="${DATA_DIR:-/var/lib/ardelva}"
KEEP="${KEEP:-14}"
[[ "$KEEP" =~ ^[1-9][0-9]{0,5}$ ]] || { echo "KEEP 必须是正整数" >&2; exit 1; }
OUT="$DATA_DIR/backups"
mkdir -p "$OUT"
exec 9>"$OUT/.backup.lock"
flock -n 9 || { echo "备份或恢复正在进行" >&2; exit 1; }
[[ -d "$DATA_DIR/state" && ! -L "$DATA_DIR/state" && -f "$DATA_DIR/ardelva.env" && ! -L "$DATA_DIR/ardelva.env" ]]
grep -Eq '^MASTER_KEY=[^[:space:]]+' "$DATA_DIR/ardelva.env" || { echo "缺少 MASTER_KEY" >&2; exit 1; }
tmp=$(mktemp "$OUT/.partial.XXXXXXXX")
snapshot=$(mktemp -d "$OUT/.snapshot.XXXXXXXX")
running=0
cleanup() {
  rm -f -- "$tmp"
  rm -rf -- "$snapshot"
  if ((running)); then systemctl start ardelva; fi
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
if systemctl is-active --quiet ardelva; then
  running=1
  systemctl stop ardelva
fi
# Reflink when available. Move compression outside the downtime window.
cp -a --reflink=auto -- "$DATA_DIR/state" "$DATA_DIR/ardelva.env" "$snapshot/"
if ((running)); then systemctl start ardelva; running=0; fi
if [[ -d "$snapshot/state/analytics" ]] || grep -Eq '^ANALYTICAL_TABLES=on' "$snapshot/ardelva.env"; then
  python3 -I "$script_dir/analytics/verify.py" "$snapshot/state"
fi
tar -czf "$tmp" -C "$snapshot" state ardelva.env
tar -tzf "$tmp" state/ ardelva.env >/dev/null
file="$OUT/ardelva-$(date +%Y%m%d-%H%M%S-%N).tar.gz"
mv -- "$tmp" "$file"
# 仅轮转成功的备份，数据目录名允许包含空格。
find "$OUT" -maxdepth 1 -type f -name 'ardelva-*.tar.gz' -printf '%T@ %p\0' |
  sort -znr | tail -z -n "+$((KEEP + 1))" | cut -z -d' ' -f2- | xargs -0r rm -f --
echo "已备份 $file"
