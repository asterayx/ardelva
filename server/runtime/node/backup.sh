#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
target=${1:-ardelva-backup-$(date -u +%Y%m%d-%H%M%S).tar.gz}
[[ ! -e "$target" ]] || { echo "备份文件已存在" >&2; exit 1; }
docker compose ps --status running --services | grep -qx app
tmp=$(mktemp -d "$(dirname "$target")/.ardelva-backup.XXXXXXXX")
restart=0
cleanup() {
  if (( restart )); then docker compose start app >&2 || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
restart=1
docker compose stop app
cp private/ardelva.env "$tmp/ardelva.env"
docker compose run --rm -T --no-deps --pull never --entrypoint sh app \
  -c 'node /app/verify-volume.mjs /data/node-v1 >&2 && exec tar -C /data -cf - node-v1' </dev/null > "$tmp/state.tar"
docker compose start app
restart=0
tar -tf "$tmp/state.tar" node-v1/catalog.db >/dev/null
tar -C "$tmp" -czf "$tmp/backup.tar.gz" ardelva.env state.tar
mv -n "$tmp/backup.tar.gz" "$target"
test ! -e "$tmp/backup.tar.gz"
echo "备份包含密钥，请妥善保管 $target"
