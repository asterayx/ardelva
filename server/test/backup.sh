#!/usr/bin/env bash
set -euo pipefail
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
export DATA_DIR="$root/test data"
mkdir -p "$DATA_DIR/state" "$root/bin"
export PATH="$root/bin:$PATH"
cat > "$root/bin/systemctl" <<'SH'
#!/usr/bin/env bash
echo "$1" >> "$DATA_DIR/log"
SH
chmod +x "$root/bin/systemctl"
echo 'MASTER_KEY=test' > "$DATA_DIR/ardelva.env"
echo 'first' > "$DATA_DIR/state/file"
bash selfhost/backup.sh
archive=("$DATA_DIR"/backups/*.tar.gz)
[[ $(stat -c %a "$archive") == 600 ]]
echo 'MASTER_KEY=other' > "$DATA_DIR/ardelva.env"
touch "$DATA_DIR/state/later"
bash selfhost/restore.sh "$archive"
[[ ! -e "$DATA_DIR/state/later" && $(cat "$DATA_DIR/state/file") == first ]]
grep -q 'MASTER_KEY=test' "$DATA_DIR/ardelva.env"
printf '#!/bin/sh\nexit 2\n' > "$root/bin/tar"
chmod +x "$root/bin/tar"
if bash selfhost/backup.sh; then exit 1; fi
[[ $(tail -1 "$DATA_DIR/log") == start ]]
[[ $(find "$DATA_DIR/backups" -name '*.tar.gz' | wc -l) == 1 ]]
[[ -z $(find "$DATA_DIR/backups" -name '.partial*') ]]
echo '✓ snapshot, restore, rollback copy, interrupted archive'
