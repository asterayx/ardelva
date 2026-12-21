# Ardelva 开发约定

新任务从最新的 `origin/demo` 开独立功能分支，PR 目标为 `demo`。开始前遵循以下分支约定。

@AGENTS.md

## 云端版和私有化部署保持一致

产品目标：客户先在云端版（Cloudflare Workers）试用，之后可以把整套（网页、Agent、记忆、对话、文件、代码沙盒）私有化部署到自己的服务器上，**所有数据不出客户的域**，迁移时不改代码。私有化部署说明见 `server/selfhost/README.md`，两套部署架构见 `docs/architecture/README.md`（架构变化时同步更新文档和图）。

实现任何功能时都要照顾这一点：

- 只用 wrangler 能在本机运行的 Cloudflare 服务（Durable Object、R2、Containers、KV、D1、Queues 等），不用只能在云端运行的服务（Workers AI、Browser Rendering、Vectorize 等）；需要时做成可配置的外部 HTTP 服务。
- 配置一律通过环境变量（`env.X`）读取，新变量补充到 `server/selfhost/ardelva.env.example`。
- 不依赖 `request.cf`、Cloudflare 专有请求头或自定义域名；需要对外地址时用 `PUBLIC_URL`（`server/src/index.ts` 的 `publicURL`）。
- 不把用户数据发到我们自己的服务（遥测、推送转发等）而没有可关闭的开关；第三方服务（模型、搜索等）都由用户在配置里自己选择。

为了节省时间，私有化部署的端到端测试不随每次推送运行（`.github/workflows/selfhost.yml`，手动触发）。只有改动了运行环境相关的代码（绑定、存储、沙盒、启动方式、登录回调等）时才需要跑：`npm run selfhost:image && npm run test:selfhost`（在 `server/` 下，需要 Linux 和 Docker；服务器跑在私有化部署镜像 `selfhost/Dockerfile` 里）。

## 界面英文：iOS、网页、服务器用同一个译法

界面文字都用中文写，英文在三本词典里按中文原文查：iOS 在 `i18n/ios/*.strings`，网页在 `server/web/i18n/en/*.ts`，服务器在 `server/src/i18n/en.ts`（Windows、Android 是网页的壳，跟着网页走）。

- 同一个中文在几端都有时，英文必须一样。加新词或改译法前，先在另外两本里搜同一个中文，有就照着用、要改就一起改。
- 变量、单复数、引号的写法按各端自己的格式（iOS `%@` / `%lld`，网页和服务器 `{name}`、`{n:item:items}`），不算不一致。
- 确实因为上下文不同必须不同的（比如按钮「Edit」和记录里的「Updated」都是「修改」），加进 `i18n/shared-exceptions.json` 并写明原因。
- iOS 的翻译只写在 `i18n/ios/*.strings`，写完运行 `python3 i18n/ios/build.py`；不要直接改各个 `en.lproj/Localizable.strings`（生成文件）。
- `server/test/i18n-consistency.test.ts` 检查以上几条（服务器 CI 里跑，改了 `i18n/` 也会触发）：`cd server && npx tsx --test test/i18n-consistency.test.ts`。

## App 的界面和规则尽量用网页、服务器那一份

目标：iOS / Mac App 的界面和网页一致、离线可用，而且绝大部分改动不需要 Mac 就能自动测试。做法见 `docs/architecture/app-shared-code.md`，要点：

- **规则只写一份 TypeScript**（`server/src/notes/*` 等）。App 用 JavaScriptCore 运行打包好的 `Ardelva/Resources/ArdelvaCore.js`（`Ardelva/Core/JSCore.swift`），不要再用 Swift 重写规则。要给 App 用一个新函数：在 `server/core/methods.ts` 登记，`server/test/core/calls.ts` 加调用用例，`npm run core:build`，Swift 里用 `JSCore.call("模块.方法", 参数…)`。登记的函数只能用 ECMAScript 自带的东西（没有 `fetch`、`crypto`、`TextEncoder`、定时器）。
- **界面用内置网页**（`server/web/embed` → `Ardelva/Resources/WebEmbed`，`npm run embed:build`），原生只做外壳和系统能力。网页代码打在 App 里，不从服务器加载（离线可用，也是 App Store 审核的要求）。把一个页面换成网页：在 `server/web/embed/screen.tsx` 登记，Swift 里用 `WebScreenView(path:)`，在 `server/test/screens-e2e.mjs` 加用例。
- **离线和同步也是那一份 TypeScript**：离线可用的页面请求的 `/api/notes/…` 由 `server/core/local.ts` 用设备上的笔记库回答（`WebScreenView(local: true)`），和服务器的同步规则在 `server/core/sync.ts`；Swift（`LocalNotesAPI`、`NoteSync`）只读写文件、发请求。改这两处时在 `server/test/local-notes.test.ts`、`server/test/note-sync.test.ts` 加用例，不要在 Swift 里加判断。
- 两个构建产物都提交到仓库，CI 检查没过期：改了 `server/web`、`server/src/notes`、`server/core` 之后运行 `npm run embed:build && npm run core:build`。
- **不涉及界面的 Swift 文件只用 Foundation**，和设置、笔记库、界面有关的部分放到单独的文件（例如 `NoteLang+App.swift`），并把纯逻辑文件加进仓库根目录 `Package.swift` 的列表，这样它能在 Linux 上编译、测试。
- 留在 Swift 里的只有三类：数据结构、和本机有关的东西（时区、系统日历、界面文字）、界面刷新时对每一项都要算的小函数（过一遍 JSON 太慢的，例如待办的分组、排序）。最后一类必须有和服务器共用的对照用例（`server/test/fixtures`）。

测试（都不需要 Mac）：

- 规则包在真正的 JavaScriptCore 里：`cd server && npx tsx --test test/core-jsc.test.ts`（Linux 需要 `apt install libjavascriptcoregtk-bin`）。
- 内置网页加假的 App 一侧：`cd server && npm run test:embed`。
- 本机接口、同步：`cd server && npx tsx --test test/local-notes.test.ts test/note-sync.test.ts`。
- Swift 逻辑：`swift test`（Linux 需要 Swift 6 和 `apt install libjavascriptcoregtk-4.1-dev pkg-config`；CI 是 `.github/workflows/logic.yml`）。
- 原生外壳、WebKit 行为、系统框架仍然要在 macOS 上编译和测试（`.github/workflows/apple.yml`）。
