#!/usr/bin/env bash
# 仅用于管理员确认可信、由 backup.sh 生成的归档。保留原数据供回滚。
set -euo pipefail
umask 077
script_dir=$(dirname "$(realpath "$0")")
DATA_DIR="${DATA_DIR:-/var/lib/ardelva}"
[[ $# == 1 && -f "$1" ]] || { echo "用法: restore.sh 快照.tar.gz" >&2; exit 1; }
cd_archive=$(realpath "$1")
cd "$DATA_DIR"
mkdir -p backups
exec 9>backups/.backup.lock
flock -n 9 || exit 1
stage=$(mktemp -d .restore.XXXXXXXX)
running=0
switching=0
rollback() {
  if ((switching)); then
    for name in state ardelva.env; do
      if [[ -e "$stage/old/$name" ]]; then
        if [[ -e "$name" ]]; then mv -- "$name" "$stage/new/$name"; fi
        mv -- "$stage/old/$name" "$name"
      fi
    done
  fi
  if ((running)); then systemctl start ardelva; fi
}
trap rollback EXIT
trap 'exit 1' INT TERM HUP
mkdir "$stage/new" "$stage/old"
tar -xzf "$cd_archive" -C "$stage/new" -- state ardelva.env
[[ -d "$stage/new/state" && -f "$stage/new/ardelva.env" ]]
[[ -z $(find "$stage/new" -type l -print -quit) ]]
grep -Eq '^MASTER_KEY=[^[:space:]]+' "$stage/new/ardelva.env"
if [[ -d "$stage/new/state/analytics" ]] || grep -Eq '^ANALYTICAL_TABLES=on' "$stage/new/ardelva.env"; then
  python3 -I "$script_dir/analytics/verify.py" "$stage/new/state"
fi
if systemctl is-active --quiet ardelva; then
  running=1
  systemctl stop ardelva
fi
switching=1
for name in state ardelva.env; do
  if [[ -e "$name" ]]; then mv -- "$name" "$stage/old/$name"; fi
  mv -- "$stage/new/$name" "$name"
done
if ((running)); then systemctl start ardelva; running=0; fi
switching=0
echo "已恢复，原数据保留在 $PWD/$stage/old"
