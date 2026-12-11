# Ardelva 开发约定

## 云端版和私有化部署保持一致

产品目标：客户先在云端版（Cloudflare Workers）试用，之后可以把整套（网页、Agent、记忆、对话、文件、代码沙盒）私有化部署到自己的服务器上，**所有数据不出客户的域**，迁移时不改代码。私有化部署说明见 `server/selfhost/README.md`，两套部署架构见 `docs/architecture/README.md`（架构变化时同步更新文档和图）。

实现任何功能时都要照顾这一点：

- 只用 wrangler 能在本机运行的 Cloudflare 服务（Durable Object、R2、Containers、KV、D1、Queues 等），不用只能在云端运行的服务（Workers AI、Browser Rendering、Vectorize 等）；需要时做成可配置的外部 HTTP 服务。
- 配置一律通过环境变量（`env.X`）读取，新变量补充到 `server/selfhost/ardelva.env.example`。
- 不依赖 `request.cf`、Cloudflare 专有请求头或自定义域名；需要对外地址时用 `PUBLIC_URL`（`server/src/index.ts` 的 `publicURL`）。
- 不把用户数据发到我们自己的服务（遥测、推送转发等）而没有可关闭的开关；第三方服务（模型、搜索等）都由用户在配置里自己选择。

为了节省时间，私有化部署的端到端测试不随每次推送运行（`.github/workflows/selfhost.yml`，手动触发）。只有改动了运行环境相关的代码（绑定、存储、沙盒、启动方式、登录回调等）时才需要跑：`npm run build && npm run selfhost:prepare && npm run test:selfhost`（在 `server/` 下，需要 Docker）。

## 界面英文：iOS、网页、服务器用同一个译法

界面文字都用中文写，英文在三本词典里按中文原文查：iOS 在 `i18n/ios/*.strings`，网页在 `server/web/i18n/en/*.ts`，服务器在 `server/src/i18n/en.ts`（Windows、Android 是网页的壳，跟着网页走）。

- 同一个中文在几端都有时，英文必须一样。加新词或改译法前，先在另外两本里搜同一个中文，有就照着用、要改就一起改。
- 变量、单复数、引号的写法按各端自己的格式（iOS `%@` / `%lld`，网页和服务器 `{name}`、`{n:item:items}`），不算不一致。
- 确实因为上下文不同必须不同的（比如按钮「Edit」和记录里的「Updated」都是「修改」），加进 `i18n/shared-exceptions.json` 并写明原因。
- iOS 的翻译只写在 `i18n/ios/*.strings`，写完运行 `python3 i18n/ios/build.py`；不要直接改各个 `en.lproj/Localizable.strings`（生成文件）。
- `server/test/i18n-consistency.test.ts` 检查以上几条（服务器 CI 里跑，改了 `i18n/` 也会触发）：`cd server && npx tsx --test test/i18n-consistency.test.ts`。
