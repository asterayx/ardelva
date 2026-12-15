# Demo 的分组选测与发布

提交到功能分支时，面向 `demo` 的 PR 按全部改动选择检查组。合并后，Demo 发布工作流比较**当前线上版本到待发布提交**的全部差异，避免最后一次提交只改测试时漏掉更早的运行时代码。Actions 的 Summary 列出选中的组、是否复用检查和是否需要发布。

## 日常验证

| 改动示例 | 检查范围 |
| --- | --- |
| Web 样式、翻译、静态资源、NoteIcon 或 Outline | `ui` 快检，包含类型、翻译、Web 边界、构建、内嵌资源、Demo 登录和 Chromium 分享回归 |
| 检索算法、文档解析 | 核心、服务端端到端、企业、跨浏览器和旧版升级 |
| 网页 Markdown 渲染 | 核心、内嵌网页、企业、分享和跨浏览器 |
| 账号切换测试脚本 | 核心和账号隔离 |
| 官网代码或官网测试 | 仅官网组。与应用共用的 `server/web/symbol.svg` 还会跑核心组 |
| 个人库同步 `personalSync.ts` | 核心、内嵌网页、个人库、企业、分享、跨浏览器和业务流程。企业组覆盖同一设备的双账号隔离 |
| 同步状态提示 `ReplicaStatus.tsx` | 核心、内嵌网页、个人库和跨浏览器 |
| 分享链接组件 | 核心、内嵌网页、分享和跨浏览器 |
| 仅选测脚本 `ci-scope.mjs` 或其测试 | 在 `scope` 中运行策略测试，跳过业务矩阵，不生成可用于发布的验证记录 |
| 仅调整 `ci-checks.sh` 中某几组的命令 | 比较基线和当前提交，仅运行命令变化的组。公共逻辑、组名或无法识别的结构变化会全测 |
| PR 编排 `server.yml` | 策略测试和核心组，验证矩阵调用与汇总 |
| 认证、共享同步入口、权限入口、数据库结构、依赖、公共执行环境、Demo 发布工作流或未识别的代码 | 全部 12 组 |
| 仅原生工程、文档或测试 | 各自的 PR 检查，通常不触发 Demo 发布 |

[选组规则](../server/scripts/ci-scope.mjs)对混合改动取并集。任何需要全测的路径都会覆盖局部选测。新增模块时，在规则中指定对应回归组并补充[策略测试](../server/test/ci-scope.test.mjs)。`core` 包括类型检查、单元测试、构建、部署配置、私有化组织验证、内嵌资源一致性和 Demo 登录。

合并后，只有 CI 配置、测试、文档或官网变化时，不自动部署 Demo。如果线上版本仍落后于应用代码，会继续验证和发布这些待上线的改动。无法确认线上基线时保留全量验证。手动指定发布仍可重新部署。

## 失败重跑和发布复用

[PR 检查](../.github/workflows/server.yml)和 [Demo 发布](../.github/workflows/demo.yml)共用[分组工作流](../.github/workflows/server-group.yml)。每组使用同一提交的独立工作区。某组失败时其他组继续运行。在该次 Actions 运行里选择 **Re-run failed jobs**，只重试失败组及后续汇总。代码发生修改后会按新版 PR 全部差异重新选组。

所有选中组都成功后，汇总任务才记录整个 Git tree 和验证范围。只复用同仓库、已知工作流、相同代码树且未过期的成功记录。全量验证可覆盖局部验证，局部验证只覆盖相同组合。发布仍构建产物、核对最新分支并检查线上版本、SSO 和匿名访问。

在 `server` 目录可运行 `node --test test/ci-scope.test.mjs` 检查策略。安装对应环境依赖后，可用 `bash scripts/ci-checks.sh session` 等命令复现[单组验证](../server/scripts/ci-checks.sh)。升级组需要准备旧版工作区。

## 浏览器环境

- `api` 和 `upgrade` 跳过浏览器安装。`web`、`site` 和 `sharing` 使用 Playwright 官方镜像内的 Chromium、Firefox 和 WebKit。升级 Playwright 时同步更新 `server-group.yml` 中的镜像标签，策略测试会核对锁文件。
- 其余组只安装 Chromium Headless Shell。缓存按系统、运行器镜像、架构和 Playwright 版本隔离。由 `core` 或 `ui` 写入缓存，未命中时使用项目锁定的 CLI 下载。
- `node scripts/ci-chromium.mjs` 启动 Chromium 并打开页面，明确缺少系统库时补装一次再检查。其他启动错误和业务测试失败直接上报。

## 夜间与正式发布

- 每天 UTC 18:23（北京时间次日 02:23），`server.yml` 固定当时的 Demo 版本并执行全部 12 组，单独排队，不发布。GitHub 使用默认分支上的定时工作流。
- 面向 `master` 的服务端 PR、正式分支的服务端推送和手动正式发布均全测。正式发布仍需手动确认并校验最新 `master` 和来源 PR。
- 在 Actions → demo → Run workflow 选择 `demo` 分支，设置 `force_full=true` 可强制全测且不复用结果。设置 `publish=false` 可只检查不部署。需要无差异也全测时同时设置这两项。
- Apple 工作流当前被仓库管理员手动禁用。Swift 改动仍需在 Xcode 编译。
