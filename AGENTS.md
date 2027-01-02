# Ardelva 开发分支约定

**共用功能、修复、Cloudflare 和 VPS 改动及相关文档从最新的 `origin/demo` 开独立分支，PR 的目标是 `demo`。** `master` 对应正式站，不能用作日常开发起点。`vps` 仅保留为迁移前的回退基线。只读审查无需切换分支。

## 知识库设计约束

**服务器是已提交数据的唯一权威来源（SSOT）。** Web、iOS 和 Mac 的本机保存只代表修改已在设备上持久化。涉及知识库读写、同步、AI 产物或派生视图时，遵循 [SSOT 设计约束](docs/architecture/README.md#ssot-设计约束)。每个动作只用一个写入入口，数据不一致时修复同步路径，禁止双写或跨来源拼接补偿。

代码评审可按[评审清单](docs/code-review-checklist.md)选取相关检查项，涉及同步时可参考[三端 SSOT 审查记录](docs/ssot-code-review.md)中的故障场景。

## 开始新任务

Codex 新会话默认以远端 `demo` 为开发基线。预置的 `work` 分支、当前 HEAD 和缓存的 `origin/HEAD` 都可能过期。每次新任务都显式 fetch 目标基线。若平台分配了干净的任务分支，且 `git merge-base --is-ancestor HEAD origin/demo` 成功，可用 `git merge --ff-only origin/demo` 对齐，再为当前分支设置 `gh-merge-base` 为 `demo`。若基线分叉，保留原分支并从 `origin/demo` 新建任务分支。

先查看 `git status --short --branch`。工作区有其他改动或多个 Agent 并行时，使用独立 worktree，保留已有工作。下例中的 `feature/member-search` 要换成本任务的唯一分支名。

```sh
git fetch --no-tags origin refs/heads/demo:refs/remotes/origin/demo &&
git switch --no-track -c feature/member-search origin/demo &&
git config --local branch.feature/member-search.gh-merge-base demo
```

- 显式获取目标分支，即使当前克隆只跟踪 `master`。获取失败时先解决同步问题，不要从旧缓存或当前 HEAD 开工。
- 在首次修改前核对 `git rev-parse HEAD origin/demo`输出的两个提交号相同。并行工作可将上面的切换命令换成 `git worktree add --no-track -b feature/member-search ../ardelva-member-search origin/demo`，进入新目录再核对。
- 继续已有任务时沿用该任务分支。平台已分配分支时核对基线，保留已有提交和未提交修改，不要重置、强推或覆盖别人的工作。

## 提交与发布

- 推送前在 `server/` 下运行 `npm run precheck`（约半分钟：类型检查、设计刻度、三端英文、测试登记、App 构建产物没过期）。这几项在 CI 里要等几分钟才报错，再修再等一轮。
- 根据改动运行相关测试。获准推送时只推送任务分支，创建共用改动 PR 时明确选择 `demo`，例如 `gh pr create --base demo --head feature/member-search`。核对 PR 的 base，避免工具默认选中 `master`。
- 不直接推送到 `demo`、`vps` 或 `master`。合入 `demo` 会自动测试并更新演示站。仅在用户明确批准正式发布时，才从 `demo` 向 `master` 提交发布 PR 或执行生产部署。

## 双运行时开发与验证

- Cloudflare 和 VPS 在同一个 `demo` 提交维护业务、协议、数据迁移、前端和测试。不要再定期互相合并分支。保持未配置时的登录、存储和默认服务策略。实例域名、密钥、数据库和 Tunnel 配置留在部署环境。
- 运行时差异放在 `server/src/platform/` 和 `server/runtime/node/`。可选功能通过绑定和登录响应公布，后端每次独立鉴权。避免将 Node 依赖打进 Worker 或浏览器。详见[运行时边界](docs/architecture/node-docker-runtime.md)。
- 涉及公共路径时，除原有快检和 Worker 回归外，在 `server/` 运行 `npm run vps:build && npm run vps:test`。针对 API 运行 `ARDELVA_TEST_RUNTIME=node npm run test:e2e` 和 `ARDELVA_TEST_RUNTIME=node npm run test:im`，使用独立测试目录。
- 合入 `demo` 仅自动更新演示站。VPS 安装包单独从通过验证的提交打 `vps-vX.Y.Z` 标签发布。日常开发不发标签，不更新客户实例。
