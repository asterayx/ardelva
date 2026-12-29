#!/usr/bin/env bash
# 截图对比：在旧版（<base>，比如 PR 的目标分支）和当前代码上各截一组图（test/web-visual.mjs），
# 再逐张对比（test/visual-diff.mjs），结果写到 <输出目录>（index.html、summary.md、三联图）。
# 旧版也用当前的截图脚本，保证两边截的是同样的页面、同样的步骤。只报告，不判对错。
#   bash scripts/visual-compare.sh origin/demo /tmp/visual
# <输出目录>/before 里已经有旧版的截图时（CI 按目标提交和截图脚本缓存的）直接用，只截当前代码。
# VISUAL_BASE_ONLY=1：只截旧版那一组（CI 在 demo 更新后预先截好，给之后的 PR 用）。
# 在 server/ 下运行，需要已经 npm ci、有 Chromium。
set -euo pipefail
base_ref=${1:?用法：bash scripts/visual-compare.sh <旧版提交或分支> <输出目录>}
out=$(mkdir -p "${2:?缺少输出目录}" && cd "$2" && pwd)
here=$(pwd)
work=$(mktemp -d)
cleanup() { git worktree remove --force "$work/base" >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT

shoot_after() { (cd "$here" && WEB_SHOTS="$out/after" WEB_PORT=18792 node test/web-visual.mjs > "$out/after.log" 2>&1); }
# 旧版没截完整就不留下，免得下次被当成可用的缓存
shoot_before() {
  git worktree add --quiet --detach "$work/base" "$base_ref"
  cd "$work/base/server"
  if cmp -s package-lock.json "$here/package-lock.json"; then
    ln -s "$here/node_modules" node_modules
  else
    npm ci --no-audit --no-fund --loglevel=error
  fi
  cp "$here/test/web-visual.mjs" test/web-visual.mjs
  WEB_SHOTS="$out/before" WEB_PORT=18790 node test/web-visual.mjs > "$out/before.log" 2>&1 || { rm -rf "$out/before"; return 1; }
}

if compgen -G "$out/before/*.png" >/dev/null; then
  echo "旧版截图已有，直接使用：$out/before"
  [[ "${VISUAL_BASE_ONLY:-}" == 1 ]] && exit 0
  shoot_after
elif [[ "${VISUAL_BASE_ONLY:-}" == 1 ]]; then
  shoot_before
  exit 0
else
  # 两边同时截，端口错开
  shoot_before &
  before=$!
  shoot_after || { wait "$before" || true; exit 1; }
  wait "$before"
fi

cd "$here"
node test/visual-diff.mjs "$out/before" "$out/after" "$out/diff"
