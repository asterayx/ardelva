# Ardelva 开发分支约定

**共用功能、修复、Cloudflare 改动和相关文档从最新的 `origin/demo` 开独立分支，PR 的目标是 `demo`。** `master` 对应正式站，不能用作日常开发起点。`vps` 是长期下游分支，VPS 专属开发和同步按下文执行。只读审查无需切换分支。

## 知识库设计约束

**服务器是已提交数据的唯一权威来源（SSOT）。** Web、iOS 和 Mac 的本机保存只代表修改已在设备上持久化。涉及知识库读写、同步、AI 产物或派生视图时，遵循 [SSOT 设计约束](docs/architecture/README.md#ssot-设计约束)。每个动作只用一个写入入口，数据不一致时修复同步路径，禁止双写或跨来源拼接补偿。

代码评审可按[评审清单](docs/code-review-checklist.md)选取相关检查项，涉及同步时可参考[三端 SSOT 审查记录](docs/ssot-code-review.md)中的故障场景。

## 开始新任务

Codex 新会话默认以远端 `demo` 为开发基线。预置的 `work` 分支、当前 HEAD 和缓存的 `origin/HEAD` 都可能过期。每次新任务都显式 fetch 目标基线，VPS 任务将下例的分支基线和 PR 目标换成 `vps`。若平台分配了干净的任务分支，且 `git merge-base --is-ancestor HEAD origin/demo` 成功，可用 `git merge --ff-only origin/demo` 对齐，再为当前分支设置 `gh-merge-base` 为 `demo`。若基线分叉，保留原分支并从 `origin/demo` 新建任务分支。

先查看 `git status --short --branch`。工作区有其他改动或多个 Agent 并行时，使用独立 worktree，保留已有工作。下例中的 `feature/member-search` 要换成本任务的唯一分支名。

```sh
git fetch --no-tags origin refs/heads/demo:refs/remotes/origin/demo &&
git switch --no-track -c feature/member-search origin/demo &&
git config --local branch.feature/member-search.gh-merge-base demo
```

- 显式获取目标分支，即使当前克隆只跟踪 `master`。获取失败时先解决同步问题，不要从旧缓存或当前 HEAD 开工。
- 在首次修改前核对 `git rev-parse HEAD origin/demo`（VPS 任务用 `origin/vps`）输出的两个提交号相同。并行工作可将上面的切换命令换成 `git worktree add --no-track -b feature/member-search ../ardelva-member-search origin/demo`，进入新目录再核对。
- 继续已有任务时沿用该任务分支。平台已分配分支时核对基线，保留已有提交和未提交修改，不要重置、强推或覆盖别人的工作。

## 提交与发布

- 推送前在 `server/` 下运行 `npm run precheck`（约半分钟：类型检查、设计刻度、三端英文、测试登记、App 构建产物没过期）。这几项在 CI 里要等几分钟才报错，再修再等一轮。
- 根据改动运行相关测试。获准推送时只推送任务分支，创建共用改动 PR 时明确选择 `demo`，例如 `gh pr create --base demo --head feature/member-search`。核对 PR 的 base，避免工具默认选中 `master`。
- 不直接推送到 `demo`、`vps` 或 `master`。合入 `demo` 会自动测试并更新演示站。仅在用户明确批准正式发布时，才从 `demo` 向 `master` 提交发布 PR 或执行生产部署。

## VPS 长期分支和同步

- `demo` 维护共用业务、协议、网页、默认服务策略、平台接口和 Worker 实现。新增部署选项在未配置时须兼容原有账号、登录和搜索。共用修复先合入 `demo`，随后同步到 `vps`。
- `vps` 维护 Node.js / SQLite、Docker、Python 工具容器、安装发布和 VPS 管理后台（含动态 SSO）。专属任务从最新 `origin/vps` 开分支，PR 用 `--base vps`。实例域名、密钥、数据库和 Tunnel 配置留在部署环境。
- 如果先在 VPS 发现共用问题，从最新 `origin/demo` 单独提取最小改动及测试，可用 `git cherry-pick -x` 移植纯共用提交。混合提交按文件或改动块拆分。禁止整条 `vps` 合回 `demo` 或 `master`。

### 将 demo 更新同步到 vps

共用修复合入后及时同步，VPS 发版前再检查一次。用干净工作区，将示例中的分支名换为唯一名称。固定本次同步的 demo 提交，审查新增历史，再做真正的合并。

```sh
git status --short --branch
git fetch --no-tags origin refs/heads/demo:refs/remotes/origin/demo refs/heads/vps:refs/remotes/origin/vps
git switch --no-track -c sync/demo-to-vps-123 origin/vps
git config --local branch.sync/demo-to-vps-123.gh-merge-base vps
demo_sha=$(git rev-parse origin/demo)
git log --oneline HEAD.."$demo_sha"
git merge --no-ff "$demo_sha"
```

如果已包含该提交则无需 PR。冲突逐处解决，保留上游业务修复与下游平台实现，重点复核网关、鉴权、存储迁移、设置页和生成资源。用 `git add` 标记解决后执行 `git merge --continue`。不要整树选一边。核对 `git diff --stat origin/vps...HEAD`，按需重建并提交内置资源。

```sh
(cd server && npm run precheck && npm run vps:build && npm run vps:test)
git merge-base --is-ancestor "$demo_sha" HEAD
git push -u origin HEAD:refs/heads/sync/demo-to-vps-123
gh pr create --base vps --head sync/demo-to-vps-123
```

检查通过后用 **Create a merge commit** 合并同步 PR，禁止 squash、rebase 和强推。合并后再次 fetch 两条分支，用 `git merge-base --is-ancestor "$demo_sha" origin/vps` 验证同步点。若远端只允许 squash，先解决合并方式限制。

CF 完整验证及演示站发布沿用原工作流。日常同步只做上述快检、Node 回归和受影响的专项测试。完整 VPS 容器 CI 仅在从已验证的 `vps` 提交发布安装包、推送 `vps-vX.Y.Z` 标签时触发。同步不打发布标签，不更新客户实例。
