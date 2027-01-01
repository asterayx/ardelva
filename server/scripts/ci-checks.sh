#!/usr/bin/env bash
# Run one isolated group from server/. Each CI job starts from a clean checkout.
set -euo pipefail
# 测试进程、浏览器、本机服务器都用和服务器默认时区一致的 Asia/Shanghai（开发者本机也是）。
# CI 机器是 UTC，不统一时，比较「设备上的日期」和「服务器的日期」的测试在 UTC 16–24 点会差一天。
export TZ="${CI_TZ:-Asia/Shanghai}"
# 浏览器测试的本机服务器用构建好的产物启动（test/embed/host.mjs 的 startDevServer）：比 Vite 开发服务器
# 快两三倍，机器忙时也不容易超时。页面里要取源码模块的脚本会自动退回开发服务器。
if [[ " embed library enterprise organization sharing team web session workflows tables " == *" ${1:-} "* ]]; then
  npm run build
  export TEST_SERVER=built
fi
case "${1:-}" in
  ui)
    npm run typecheck
    npx tsx --test test/i18n-consistency.test.ts test/design-tokens.test.ts test/web-boundaries.test.mjs test/demo-test-tokens.test.ts test/chat-rows.test.ts test/delivery.test.ts test/device-assistant.test.ts
    npm run build
    export TEST_SERVER=built
    node scripts/check-first-paint.mjs
    npm run embed:build
    npm run core:build
    git diff --exit-code --stat -- ../Ardelva/Resources/WebEmbed ../Ardelva/Resources/ArdelvaCore.js
    node test/auth-e2e.mjs --demo
    WEB_ENGINES=chromium node test/links-web.mjs
    node test/web-english.mjs
    node test/web-a11y.mjs
    ;;
  upgrade)
    (cd ../previous/server && npm ci && npm run build && SANDBOX=off npm run selfhost:prepare)
    npm run build
    SANDBOX=off npm run selfhost:prepare
    PREVIOUS_SERVER="$GITHUB_WORKSPACE/previous/server" npm run test:upgrade
    ;;
  core)
    bash test/release-head.sh
    # 类型检查只占一个核，和单元测试同时跑
    (
      npm run typecheck
    ) & typecheck=$!
    npm test
    wait "$typecheck"
    npm run build
    npm run check:cloud
    SANDBOX=off npm run selfhost:prepare
    node test/selfhost-origin.mjs
    npm run test:analytics
    npm run test:knowledge
    node test/offline-cold-start.mjs
    npm run test:deployment
    TEAM_HOST=selfhost npm run test:company
    npm run embed:build
    npm run core:build
    git diff --exit-code --stat -- ../Ardelva/Resources/WebEmbed ../Ardelva/Resources/ArdelvaCore.js
    node test/auth-e2e.mjs --demo
    ;;
  api)
    bash test/backup.sh
    npm run test:e2e
    npm run test:im
    node --import tsx test/fact-clock.mjs
    node --import tsx test/rag-index-workerd.mjs
    node --import tsx test/kb-fts-workerd.mjs
    ;;
  site)
    node ../website/build.mjs
    node test/product-site.mjs
    ;;
  embed)
    npm run test:embed
    node test/compose-embed.mjs
    ;;
  library)
    node test/library-startup.mjs
    node test/first-sync-files-later.mjs
    node test/large-attachment-remote.mjs
    ONLY_SYNC=1 node test/personal-storage-audit.mjs
    node test/dav-web.mjs
    npm run test:folder-ui
    npm run test:recovery
    node --import tsx test/document-attachments.mjs
    node test/drop-attachments.mjs
    node --import tsx test/note-attachments-web.mjs
    node --import tsx test/library-templates.mjs
    node test/copy-children.mjs
    node --import tsx test/document-preview.mjs
    ;;
  enterprise)
    npm run test:enterprise
    ;;
  organization)
    npm run test:org-example
    npm run test:org-web
    ;;
  sharing)
    npm run test:links-web
    npm run test:team-web
    node test/team-document-menu.mjs
    node test/team-facts-web.mjs
    node test/brand-default.mjs
    node --import tsx test/brand-starter-web.mjs
    node test/app-sharing-e2e.mjs
    ;;
  team)
    node test/im-web-e2e.mjs
    node test/team-chat-ux-e2e.mjs
    node test/native-huddle-e2e.mjs
    node test/call-notes-e2e.mjs
    ;;
  web)
    WEB_ENGINES=webkit node test/library-startup.mjs
    npm run test:web
    node test/mobile-navigation.mjs
    npm run test:app-settings
    node test/browser-fullscreen.mjs
    node test/chat-e2e.mjs
    node test/chat-files-pane-e2e.mjs
    node test/web-english.mjs
    node test/web-a11y.mjs
    node test/android-shell-web.mjs
    ;;
  session)
    npm run test:session
    ;;
  workflows)
    node test/assistant-retry.mjs
    npm run test:meeting-web
    npm run test:concurrency-web
    npm run test:workflows-web
    node test/demo-review-web.mjs
    node --import tsx test/plan-web.mjs
    node test/plan-mail.mjs
    node --import tsx test/web-campaigns.mjs
    npm run test:vocabulary-web
    node test/mcp-settings-e2e.mjs
    ;;
  tables)
    node --import tsx test/web-grid.mjs
    node test/light-apps-e2e.mjs
    node test/app-cases-e2e.mjs
    node test/table-activity-e2e.mjs
    node test/tables-p1-e2e.mjs
    node test/tables-pin-e2e.mjs
    node test/tables-p2-e2e.mjs
    node test/tables-p3-e2e.mjs
    node test/tables-p4-e2e.mjs
    node test/tables-p5-e2e.mjs
    node test/tables-p6-e2e.mjs
    node test/team-sheet-constraints-web.mjs
    ;;
  *)
    echo "Unknown test group: ${1:-missing}" >&2
    exit 2
    ;;
esac
