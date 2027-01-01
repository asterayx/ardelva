# CI 说明

每个工作流管什么、什么时候跑、要多久，以及加新测试时放在哪里。2026-12 梳理（测试计划 4.4、4.5 之后）时整理。

## 工作流一览

| 工作流 | 触发 | 内容 | 用时（中位数） |
|---|---|---|---|
| `server.yml` | PR、推送 master、每晚、手动 | 服务器和网页的全部检查，按改动挑组（见下）；每晚对 demo 跑全部组；手动勾选后发布正式站 | 2–5 分钟一组，并行 |
| `demo.yml` | 推送 demo、手动 | 同一套分组检查（和 PR 的结果相同时复用），通过后发布 demo.ardelva.com | 4 分钟 |
| `server-group.yml` | 被上面两个调用 | 跑一组：`server/scripts/ci-checks.sh <组>` | — |
| `visual.yml` | PR 改了 `server/web`；推送 demo（只截图存缓存） | 截图对比：目标分支和 PR 各截 186 张，出「旧 \| 新 \| 差」三联图。只报告，不拦合并。目标分支那一组按目标提交、截图脚本和日期缓存：demo 每次更新后自己先截好，PR 当天再推送时只截自己的一组 | 两组都截约 10 分钟，只截一组约 8 分钟 |
| `performance.yml` | PR 改了服务器或网页、每晚、手动 | 性能门槛：放大规模的服务器 p95、网页首屏和交互、助理首字 | 2 分钟 |
| `logic.yml` | PR 改了 App 逻辑、`styles.css`、共用对照用例 | Linux 上 `swift test`（JavaScriptCore 规则包、设计刻度） | 1 分钟 |
| `apple.yml` | PR 改了 App | macOS 上编译和测试 iOS、Mac App | 5 分钟 |
| `android.yml` / `windows.yml` | 改了各自目录 | 外壳的单元测试和安装包 | 1 / 8 分钟 |
| `branch-policy.yml` | PR | 功能分支只能合进 demo，只有 demo 能合进 master | 几秒 |
| `selfhost.yml` | 手动 | 私有化部署镜像端到端（改了绑定、存储、沙盒、启动、登录回调时跑） | 3 分钟 |
| `product.yml` | 手动 | 核对正式站的 Worker 绑定和域名；勾选后发布官网 | 几秒 |
| `testflight.yml` | `ios-v*` 标签、手动 | 打包上传 TestFlight | — |
| `diagnose.yml` | 手动 | 抓正式站日志和统计，不是测试 | — |

## server 的分组

`server/scripts/ci-checks.sh` 里每组一段，CI 每组一个独立的干净环境。web 和 session 组限时 12 分钟，其余 20 分钟。

浏览器测试的本机服务器（`test/embed/host.mjs` 的 `startDevServer`）在 CI 里用构建好的产物启动（`TEST_SERVER=built`，各组开头先 `npm run build`），不用 Vite 开发服务器：开发服务器要现场转换几百个源码模块，单线程，每个脚本慢两三倍，机器一忙等待就超时。有三种情况仍用开发服务器：

- 脚本在页面里直接取源码模块（`import("/web/lib/…")`）：自动识别，不用写什么。
- 其他离不开开发服务器的：`startDevServer(…, { source: true })` 并注明原因（例如要注入脚本，被构建产物的内容安全策略挡住）。
- 本机直接跑一个脚本：默认就是开发服务器，改了代码不用构建。要和 CI 一样：`npm run build && TEST_SERVER=built node test/<脚本>`。

构建产物模式下测试用的那份副本不带 Service Worker（有它在，`page.route` 拦不到页面的请求）；离线外壳由 `offline-cold-start.mjs` 单独测。

| 组 | 内容 |
|---|---|
| core | 类型检查、`npm test`（全部单元测试）、构建、云端和私有化部署配置、App 构建产物没过期、登录 |
| ui | 只改界面时代替 core：类型检查、界面相关单元测试、构建、首屏、构建产物、登录、链接页 |
| api | 端到端接口（本机 workerd + 模拟模型）、备份、SQL 时钟、检索索引 |
| embed | App 内置网页（浏览器 + 假的 App 一侧）、会议整理页 |
| library | 个人库：启动、同步审计、WebDAV、文件夹、恢复、文档附件、拖放上传、模板、复制、文档预览 |
| enterprise | 企业库、成员树、权限 |
| organization | 示例组织、组织页面 |
| sharing | 分享链接、团队空间、团队文档菜单、团队事实、品牌 |
| team | 团队聊天、通讯录、通话（含 App 的原生通话桥） |
| web | WebKit 启动、多端渲染（`test:web`）、手机导航、App 设置页、全屏、对话页 |
| session | 独立 Web 账号、会话 |
| workflows | 助理重试、会议、并发、工作流、计划、邮件、邮件活动、热词、MCP 设置 |
| tables | 表格：网格、公式、冻结、表单、记录、轻应用、团队表格的约束 |
| site | 官网构建和页面 |
| upgrade | 从旧版数据升级 |

### 按改动挑组

`server/scripts/ci-scope.mjs`：PR 只跑和改动有关的组，认不出的路径跑全部。

- 每个功能文件、测试文件登记到它影响的组；改了测试文件只跑它所在的组。
- 只改 CSS：跑 ui、web、library（后两组有断言排版的测试：多端渲染、手机导航、全屏、文件树缩进、附件）。只改翻译：只跑 ui。
- 改了 `ci-checks.sh` 里某组的命令：跑那一组。
- 规则本身的测试在 `server/test/ci-scope.test.mjs`。
- 合进 demo 时，同一棵代码树在 PR 上已经全部通过的检查直接复用，不重跑；每晚再对 demo 跑一次全部组。

### 正式发布不重跑同一棵树

`demo → master` 的发布 PR 会对合并后的代码树跑全部组。合并后推送到 master、以及手动运行 server 勾选 `deploy_production` 时，如果这棵树已经有通过的全量记录，就不再跑矩阵，直接到发布那一步（`ci-scope.mjs` 的 `releaseReuse` 和 `reusable`）。所以发布的顺序是：**等发布 PR 的 server 检查通过 → 合并 → 手动运行 server 勾选发布**，合并后约 5 分钟上线；以前同一棵树要在 PR、推送、发布时各跑一遍。

- 只认同仓库、同一棵代码树、`server.yml` 或 `demo.yml` 的成功汇总任务、7 天内的全量记录。按改动选组的记录不算。
- master 上有发布 PR 里没有的提交（代码树不同）、PR 的检查还没跑完就合并、记录查不到：照常跑全部组，不会跳过检查去发布。
- 想重跑一遍：手动运行时勾选 `force_full`。每晚对 demo 的全量检查不复用。
- 「只能发布由 `demo → master` 的 PR 合并出来的最新 master」（`scripts/release-head.sh`）不变。

## 推送前的本机快检

`cd server && npm run precheck`（`scripts/precheck.mjs`，约半分钟）：类型检查、设计刻度、三端英文一致、测试登记、工具显示名、选组规则、App 内置网页和规则包没过期。这些是 CI 里最常因为小疏漏失败的几项，在 core 组里要排到几分钟后才报错。它不代替 CI：全部单元测试和浏览器测试仍在 CI 跑。

## 保证测试都有地方跑

`server/test/ci-coverage.test.ts`（在 `npm test` 里）检查两件事：

1. `server/test/` 下的每个脚本，都要由某个工作流跑到：直接写在工作流或 `ci-checks.sh` 里、经 npm 脚本、或者由别的测试启动。确实不进 CI 的写进 `notInCI` 并注明原因：连真实模型的 live-*、对运行中服务器的 probe、造数据的 seed-*、长时间压测、手看的截图工具。
2. `server/` 下每个 `*.test.ts`、`*.test.mjs` 都要能被 `npm test` 的通配符匹配到。

梳理前有 20 个浏览器测试、2 个脚本、3 个单元测试文件没有任何工作流跑，其中 2 个已经坏了没人发现。

## 加新测试

- 单元测试：放在 `server/test/`（或子目录）、`server/demo/`，命名 `*.test.ts` / `*.test.mjs`，自动进 `npm test`。
- 浏览器测试、端到端脚本：在 `ci-checks.sh` 选一个组加一行（导入 `.ts` 的用 `node --import tsx`），在 `ci-scope.mjs` 登记测试文件和它测的功能文件对应的组，并在 `ci-scope.test.mjs` 加一条断言。注意组的时限。
- 不能进 CI 的：写进 `ci-coverage.test.ts` 的 `notInCI`，写明原因和什么时候手动跑。
- 不稳定的测试不要重跑了事：找到时序的原因。例如 2026-12 修的「开始会议沿用了已经读过服务器的同步」：测试里扣住服务器推送，就能每次重现。
- `ci-checks.sh` 统一设 `TZ=Asia/Shanghai`（和服务器的默认时区、开发者本机一致），测试进程、浏览器、本机服务器都按这个时区。CI 机器是 UTC，以前比较设备日期和服务器日期的测试在 UTC 16–24 点会差一天，白天跑永远发现不了。要在别的时区跑一组：`CI_TZ=UTC bash scripts/ci-checks.sh <组>`。

## 需要手动跑的

- `selfhost.yml`：改了运行环境（绑定、存储、沙盒、启动方式、登录回调）时，在功能分支上手动触发。
- `apple.yml` 以外的 App 真机、性能测试在 macOS 上做（见测试计划第 6 阶段）。
- live-* 测试需要模型地址，在本机设置好环境变量后手动跑。
