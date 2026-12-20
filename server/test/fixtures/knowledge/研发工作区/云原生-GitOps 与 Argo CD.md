## GitOps 与 Argo CD 的工作原理

GitOps 不是“部署时顺便用一下 Git”，而是把**Git 作为集群期望状态的唯一入口**：想要什么、运行几个副本、使用哪个镜像，都由仓库中的声明式文件描述；集群内的控制器持续拉取、比较并纠正差异。CI 仍负责构建、测试和镜像扫描，但不直接持有生产集群的高权限执行 `kubectl apply`。

### 声明式期望状态

Argo CD 是运行在 Kubernetes 中的持续交付控制器。它从 Git 拉取普通 YAML、Helm 或 Kustomize 渲染结果，与集群实际状态比较，再执行同步。这里要区分两个状态：

- **Synced / OutOfSync**：集群资源是否与 Git 渲染结果一致。
- **Healthy / Progressing / Degraded**：资源本身是否可用，例如 Deployment 是否完成滚动、Pod 是否就绪。

“Synced 但 Degraded”是常见情况：镜像已经写进 Git，也已同步到集群，但新 Pod 因镜像拉取失败或 Readiness 探针失败而不可用。因此发布判断不能只看绿色的 Synced。

### 同步与漂移检测

同步策略决定控制器能做什么：

```yaml
syncPolicy:
  automated:
    prune: true      # 删除 Git 中已移除的资源
    selfHeal: true   # 纠正手工修改集群造成的漂移
  syncOptions:
    - CreateNamespace=true
```

Argo CD 默认以分钟级周期刷新和比较，常见默认重同步周期为 3 分钟；配置 Git Webhook 可把仓库变更感知缩短到秒级。它不是准入防火墙，不能保证手工修改在毫秒内被发现。

漂移也不一定是故障。HPA 调整副本数、Operator 写回状态、集群补齐默认值，都可能产生差异。对确需外部系统管理的字段，应使用 `ignoreDifferences` 精确忽略，例如 HPA 接管时的 `/spec/replicas`；不能为消除告警而忽略镜像、ConfigMap 或资源限制。

### 回滚的正确边界

Argo CD 保留应用部署历史，可通过界面或 `argocd app rollback` 回到先前版本。但它回滚的是 **Kubernetes Manifest**，不会回滚数据库数据、对象存储、外部支付单据，也不自动处理 CRD 兼容性。

所以常规回滚应优先 `git revert` 并走 PR；控制台回滚适合紧急止血， afterward 必须补齐 Git 变更，否则下一次自动同步可能把应用“升回去”。

## 多环境怎么组织

推荐用同一份 base 描述共性，用 overlays 或环境 values 描述差异，通过 PR 把变更从 dev 依次推广到 staging、prod，而不是在集群间复制实际配置：

```text
deploy/apps/payment/
├── base/                 # Deployment、Service、通用配置
└── overlays/
    ├── dev/              # 1 副本、开启调试
    ├── staging/          # 接近生产的资源规格
    └── prod/             # 镜像版本、HPA、PDB、生产域名
```

多集群、多服务时可用 ApplicationSet 按集群或目录生成 Application；用 AppProject 限制每个应用可访问的源仓库和目标集群。密钥不应明文进入 Git，可采用 External Secrets、SOPS 或 Sealed Secrets，Argo CD 只同步其声明。

## 常见问题与取舍

| 问题 | 判断标准 | 通常的处理或取舍 |
|---|---|---|
| CI 还需要吗 | 是否仍负责测试、构建、漏洞扫描 | 需要；CI 更新镜像 tag 的 PR，Argo CD 负责交付 |
| 为何频繁 OutOfSync | 差异是否仅来自 HPA、Operator 或默认值 | 精确忽略字段；不要整体关闭比较 |
| 是否开启自动 Prune | 删除资源是否可逆、是否有数据面影响 | 非生产可开启；生产删除类变更人工确认 |
| App of Apps 还是 ApplicationSet | 是否频繁增删应用、是否需要统一参数 | 新服务优先 ApplicationSet；父子应用必须登记删除顺序 |
| 是否自动回写镜像 | 是否允许机器直接推主干、如何避免覆盖热修复 | 优先发 PR；production 不建议无人审核自动合入 |

推模型实现简单，但凭证分散在 CI，且难以持续纠偏；拉模型审计和权限边界更清晰，代价是要处理渲染性能、密钥、Git 延迟和漂移误报。没有必要为了“全自动”牺牲生产可控性。

## 在青岚的实践

### 选型与仓库约定

青岚统一使用 Argo CD 承接 Kubernetes 交付，Flux 仅在两个历史项目保留，不再新增。陈澄确定该选型，主要看重其应用拓扑、RBAC、多集群管理和 ApplicationSet 能力。

业务仓库与 `deploy` 仓库分离。陆明维护的 CI 负责构建镜像、生成 SBOM并扫描，然后向 `deploy` 发修改镜像 tag 的 PR；禁止 CI 直接推 `main`。生产 PR 须由服务 Owner 和陈澄审批，客户专属集群还需钟言确认变更窗口。

### 同步参数与告警

| 环境 | Automated | Prune | SelfHeal | 发布方式 |
|---|---|---|---|---|
| dev | 开 | 开 | 开 | 合并后自动同步 |
| staging | 开 | 开 | 开 | 合并后自动同步，跑 30 分钟回归 |
| prod | 关 | 关 | 关 | 工作日 10:00—18:00 由叶航或值班研发手动 Sync |

生产删除资源必须在 PR 中单独说明影响，并双人确认。HPA 接管的 Deployment 只忽略 `spec.replicas`；忽略项每季度由陈澄复审。

生产合并后允许 30 分钟待同步窗口。超过 30 分钟仍 OutOfSync，或无发布单的漂移持续 15 分钟，告警进入值班群；赵欣负责按服务收敛重复告警，不是简单调低阈值。

### 回滚约定

错误率连续 5 分钟超过基线 3 倍、P95 延迟上升 50%，或出现明确资损，即可进入回滚判断，由叶航指挥、陈澄确认影响。无状态服务优先提交 `git revert` PR，合并后手动同步；紧急时可通过 `argocd app history` 找到上一个 Synced 版本并回滚，但 30 分钟内必须补齐 Git  revert。回滚后连续观察 10 分钟，同时检查 Synced、Healthy 和核心业务指标。数据库变更只能向前修复，CRD 升级先确认旧版本控制器兼容。

### 踩过的坑

- 生产曾全量开启 `prune + selfHeal`，HPA 扩出的副本被改回 Git 中的固定值。现在仅 dev/staging 全开，生产按上述参数执行。
- CI 曾直接推送镜像 tag，覆盖了一次人工热修复。现在统一改为 PR，热修复分支和版本号必须人工核对。
- 有服务把明文 Secret 放进 overlays。现已迁移到 External Secrets，仓库只保留引用，历史提交同步完成密钥轮换。
- 删除 App of Apps 父应用时残留了子应用。现在删除前必须导出子应用清单，先删子应用、确认无残留，再删父应用。
- 有一次只做了控制台回滚而未修改 Git，自动同步恢复后故障复现。现在把“Git 与集群最终一致”列为回滚完成的必要检查项。
