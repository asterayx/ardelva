## 原理与关键概念

HPA（Horizontal Pod Autoscaler）只做一件事：周期性读取指标，算出期望副本数，再通过工作负载的 `scale` 子资源修改副本数。它不直接删除 Pod，也不保证新 Pod 多快可用。控制器默认每 15 秒同步一次，因此“指标变化 → 副本数变化 → 新 Pod 就绪”是一段有延迟的链路。

### 指标来源

| 指标类型 | 常见提供者 | 适合场景 | 注意点 |
|---|---|---|---|
| CPU、内存资源指标 | Metrics Server，经 `metrics.k8s.io` 暴露 | 通用无状态服务的保底扩缩容 | 数据是近似瞬时值，有采集延迟，不适合精确计费 |
| Pod、自定义对象指标 | Prometheus + prometheus-adapter，经 `custom.metrics.k8s.io` 暴露 | 按 QPS、并发、处理延迟扩缩容 | PromQL 窗口决定灵敏度与毛刺程度 |
| 外部指标 | 队列、网关、云服务指标，经 `external.metrics.k8s.io` 暴露 | Kafka/RabbitMQ 积压、外部任务队列 | 指标与 Pod 没有天然对应关系，目标值要换算 |

CPU 利用率的分母是 **requests，不是 limits**。HPA 逐 Pod 计算“实际使用量 / request”，再取平均值。只写 limit 不写 request，CPU 扩缩容就可能无法计算。内存也可以做利用率指标，但进程持有内存不主动释放，扩容容易、缩回困难。

### 扩缩容算法

单指标的核心计算可写成：

```text
desiredReplicas = ceil(currentReplicas × currentMetricValue / desiredMetricValue)
```

配置多个指标时，分别计算期望副本数，取最大值，避免某个维度已经过载而其他维度把扩容“拉低”。计算结果还会经过默认 10% 的容忍度：指标与目标值差别很小时不调整，减少无意义抖动。

这个公式决定了两个常见误解：一是它按比率扩容，不是按“还差多少请求”线性补齐；二是它只看自己配置的指标，不知道数据库连接池、下游限流是否已经到极限。

### 稳定窗口与扩缩容速度

缩容默认有 300 秒稳定窗口：窗口内取历史建议副本数的**最大值**，所以负载下降后通常不会立即缩，而是保守地等一段时间。扩容默认没有稳定窗口；默认策略允许每 15 秒最多增加 100% 副本或 4 个 Pod，两种策略取变化量较大的那个。

可以通过 `behavior` 分别配置 `scaleUp`、`scaleDown` 的稳定窗口、步长和 `selectPolicy`。步长类型支持 `Pods` 和 `Percent`。调大扩容步长能缩短响应时间，但会放大毛刺成本；调慢缩容能减少抖动，代价是低峰保留更多副本。

### 与 VPA、集群扩缩容的配合

HPA 管副本数，VPA 管 Pod 的 requests/limits，集群扩缩容管节点数。三者必须按职责拆开：

- 不要让 HPA 按 CPU/内存自动扩缩容，同时让 VPA 以 Auto 模式修改同一份 CPU/内存 requests。VPA 改变 requests 后，HPA 的利用率分母也会变，可能出现副本数来回跳。
- 若必须同时使用，让 VPA 只输出推荐，或让 HPA 改用 QPS、队列积压等业务指标。
- HPA 扩出的 Pod 若没有 requests，集群扩缩容很难准确判断缺口；Pod 长时间 Pending 时，要先查节点容量，而不是继续调大 `maxReplicas`。
- 节点扩容通常比 Pod 扩容更慢，需要预留冗余容量。节点缩容还会受 PDB、本地盘、低优先级占位 Pod 等影响。

## 常见问题与取舍

| 现象 | 优先检查 | 取舍 |
|---|---|---|
| 目标指标显示 `<unknown>` | Metrics Server、聚合 API、RBAC、是否缺 requests | 先修指标链路，不要用调大副本数掩盖 |
| 业务积压但 CPU 很低 | 下游慢、锁竞争、I/O、队列消费能力 | 换 QPS、并发或队列积压指标，CPU 仅作兜底 |
| 副本数频繁抖动 | 瞬时指标毛刺、窗口太短、缩容步长太大 | 用 2～5 分钟速率或均值，拉长缩容窗口；接受更高低峰成本 |
| 尖峰来临时扩容跟不上 | 指标延迟、镜像拉取、启动和就绪时间 | 预热、定时扩容或常备冗余；反应式 HPA 不能消除冷启动 |
| 已到 `maxReplicas` 仍告警 | 节点资源、下游连接池、限流、单 Pod 容量 | 上限应由下游容量倒推，不是越大越安全 |
| 内存扩容后不缩回 | 进程缓存、内存碎片、Go/Java 回收策略 | 慎用内存利用率，优先业务指标 |

自定义指标也不是窗口越长越好。例如用 5 分钟平均 QPS 会过滤毛刺，但流量上升后平均数滞后，扩容更晚；用 1 分钟速率更灵敏，却可能因单次重试风暴误扩容。一般从 2 分钟窗口开始，再结合大促回放数据调整。

## 在青岚的实践

### 选型与基线参数

生产集群统一用 Metrics Server 提供资源指标，HTTP 服务通过 Prometheus 和 prometheus-adapter 提供 QPS 指标，队列类服务使用 KEDA；需要缩到 0 的任务才交给 KEDA，常规常驻服务仍用原生 HPA。节点扩缩容使用 Cluster Autoscaler。基线由陈澄牵头维护，陆明负责指标适配器和大盘。

所有服务发布前必须填写 requests/limits，缺 requests 的变更在 CI 中拦截。普通无状态服务默认 `minReplicas: 2`、CPU 目标 60%；扩容保留较激进的默认策略，缩容按下面的基线收敛：

```yaml
behavior:
  scaleUp:
    stabilizationWindowSeconds: 0
    selectPolicy: Max
    policies:
      - type: Percent
        value: 100
        periodSeconds: 15
      - type: Pods
        value: 4
        periodSeconds: 15
  scaleDown:
    stabilizationWindowSeconds: 300
    policies:
      - type: Percent
        value: 25
        periodSeconds: 60
```

冷启动超过 30 秒的 Java 服务，把缩容稳定窗口改为 600 秒、缩容步长改为每 60 秒最多 10%。QPS 目标按单 Pod 压测容量的 60% 设置：单 Pod 稳定扛 150 QPS，就把每 Pod 目标设为 90。队列目标按“单 Pod 消费速率 × 允许积压秒数”换算，例如单 Pod 每秒消费 20 条、允许积压 30 秒，目标就是每 Pod 600 条。

副本数连续 10 分钟等于 `maxReplicas`、Pod Pending 超过 2 分钟、指标不可用超过 5 分钟，都进入值班告警，由赵欣维护告警规则。叶航把 requests 检查、HPA 配置和告警接入放进交付清单；钟言在大客户上线或大促前确认业务峰值与下游容量。

### 踩过的坑

1. 订单服务曾只写 limit，HPA 一直拿不到 CPU 利用率，流量上升时没有扩容。现在除了 CI 拦截，还会在发布后检查 HPA 的 `AbleToScale`、`ScalingActive` 条件。
2. 某服务同时开启 VPA Auto 和 HPA CPU 扩缩容，requests 被自动修改后，利用率基准漂移，副本数反复变化。现在 VPA 只跑推荐模式，是否采纳走每周评审。
3. 活动尖峰时 HPA 已经扩容，节点却跟不上，新 Pod 大量 Pending。我们在非核心集群预留两个低优先级占位 Pod，共约 8 CPU、16 Gi，给节点扩容留出缓冲；同时拆分启动探针和就绪探针，避免慢启动 Pod 被反复重启。
4. 有服务把 `maxReplicas` 按业务峰值直接拍到 100，把数据库连接池打满。现在按“可用连接数 ÷ 单 Pod 最大连接数”倒推：数据库最多 800 连接，预留 200 给其他服务，单 Pod 最多用 20 个，则该服务上限设为 30。
5. 缩容时长连接曾被直接断开。除了调小缩容步长，还给网关类服务配置 `preStop` 下线等待，并把 `terminationGracePeriodSeconds` 设为 60；只调整 HPA 参数解决不了连接耗尽问题。
