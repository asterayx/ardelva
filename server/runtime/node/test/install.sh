#!/usr/bin/env bash
# Use unique Compose projects, never a customer's data volume.
set -euo pipefail
umask 077
update_test=$(realpath "$(dirname "$0")/update-demo.py")
archive=$(realpath "${1:?missing package}")
(cd "$(dirname "$archive")" && sha256sum --check "$(basename "$archive").sha256")
root=$(mktemp -d)
project="test-$(openssl rand -hex 12)"
unset ARDELVA_IMAGE ARDELVA_TOOLS_IMAGE
export ARDELVA_PORT=$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
base="http://127.0.0.1:$ARDELVA_PORT"
cleanup() {
  for suffix in source destination; do
    if [[ -f "$root/$suffix/ardelva/.env" ]]; then
      (cd "$root/$suffix/ardelva" && docker compose -p "$project-$suffix" down -v --timeout 5) || true
    fi
  done
  rm -rf "$root"
}
trap cleanup EXIT
extract() {
  mkdir "$root/$1"
  tar -xzf "$archive" -C "$root/$1"
  cd "$root/$1/ardelva"
  export COMPOSE_PROJECT_NAME="$project-$1"
}
extract source
bash install.sh "$base" > "$root/login"
[[ "$(docker compose ps --services --status running | sort)" == $'app\ntools' ]]
docker compose exec -T tools sh -ec 'test -S /ipc/sandbox.sock && test ! -e /var/run/docker.sock'
token=$(sed -n 's/^首次登录令牌（请保密） //p' "$root/login")
[[ ${#token} == 64 && $(stat -c %a private) == 700 ]]
api() { curl --silent --show-error --fail -H "Authorization: Bearer $token" "$@"; }
api -X PUT -H 'Content-Type: application/json' -d '{"path":"restore.md","content":"backup-check","baseRev":0}' \
  "$base/api/notes/file" >/dev/null
cp private/ardelva.env "$root/original"
python3 -B "$update_test"
api "$base/api/notes/file?path=restore.md" | grep -q "backup-check"
bash backup.sh "$root/saved.tar.gz"
[[ $(stat -c %a "$root/saved.tar.gz") == 600 ]]
if bash install.sh --restore "$root/saved.tar.gz"; then exit 1; fi
printf 'COMPOSE_PROJECT_NAME=%s\nSANDBOX_DOCKER_SOCKET=/run/dedicated.sock\n' "$COMPOSE_PROJECT_NAME" >> .env
printf 'services:\n  app:\n    environment:\n      CHECK_OVERRIDE: "yes"\n' > compose.override.yaml
unset COMPOSE_PROJECT_NAME
bash install.sh
grep -Fxq "COMPOSE_PROJECT_NAME=$project-source" .env
grep -Fxq 'SANDBOX_DOCKER_SOCKET=/run/dedicated.sock' .env
docker compose exec -T app sh -c 'test "$CHECK_OVERRIDE" = yes'
cmp private/ardelva.env "$root/original"
api "$base/api/notes/file?path=restore.md" | grep -q 'backup-check'
docker compose stop
# Avoid keeping two uncompressed copies of the large tools image on the runner.
unlink "$root/source/ardelva/image.tar"
extract destination
bash install.sh --restore "$root/saved.tar.gz"
cmp private/ardelva.env "$root/original"
api "$base/api/notes/file?path=restore.md" | grep -q 'backup-check'
echo 'Offline install, upgrade and fresh-volume restore passed'
