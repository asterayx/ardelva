#!/usr/bin/env bash
# Run one isolated group from server/. Each CI job starts from a clean checkout.
set -euo pipefail
case "${1:-}" in
  ui)
    npm run typecheck
    npx tsx --test test/i18n-consistency.test.ts test/design-tokens.test.ts test/web-boundaries.test.mjs test/demo-test-tokens.test.ts test/chat-rows.test.ts test/delivery.test.ts test/device-assistant.test.ts
    npm run build
    node scripts/check-first-paint.mjs
    npm run embed:build
    npm run core:build
    git diff --exit-code --stat -- ../Ardelva/Resources/WebEmbed ../Ardelva/Resources/ArdelvaCore.js
    node test/auth-e2e.mjs --demo
    WEB_ENGINES=chromium node test/links-web.mjs
    ;;
  upgrade)
    (cd ../previous/server && npm ci && npm run build && SANDBOX=off npm run selfhost:prepare)
    npm run build
    SANDBOX=off npm run selfhost:prepare
    PREVIOUS_SERVER="$GITHUB_WORKSPACE/previous/server" npm run test:upgrade
    ;;
  core)
    bash test/release-head.sh
    npm run typecheck
    npm test
    npm run build
    npm run check:cloud
    SANDBOX=off npm run selfhost:prepare
    node test/selfhost-origin.mjs
    npm run test:deployment
    TEAM_HOST=selfhost npm run test:company
    npm run embed:build
    npm run core:build
    git diff --exit-code --stat -- ../Ardelva/Resources/WebEmbed ../Ardelva/Resources/ArdelvaCore.js
    node --import tsx --test demo/services.test.mjs
    node test/auth-e2e.mjs --demo
    ;;
  api)
    bash test/backup.sh
    npm run test:e2e
    ;;
  site)
    node ../website/build.mjs
    node test/product-site.mjs
    ;;
  embed)
    npm run test:embed
    ;;
  library)
    node test/library-startup.mjs
    ONLY_SYNC=1 node test/personal-storage-audit.mjs
    node test/dav-web.mjs
    npm run test:folder-ui
    npm run test:recovery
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
    ;;
  web)
    WEB_ENGINES=webkit node test/library-startup.mjs
    npm run test:web
    ;;
  session)
    npm run test:session
    ;;
  workflows)
    node test/assistant-retry.mjs
    npm run test:meeting-web
    npm run test:concurrency-web
    npm run test:workflows-web
    ;;
  *)
    echo "Unknown test group: ${1:-missing}" >&2
    exit 2
    ;;
esac
