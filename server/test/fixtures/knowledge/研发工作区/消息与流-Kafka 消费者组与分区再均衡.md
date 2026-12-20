## 核心概念：组、分区与位移

消费者组由 `group.id` 标识，它同时定义了“谁共同消费”和“位移存在哪里”。同一个 topic 的一个分区，在同一时刻只能分配给组内一个消费者；组内实例数超过分区数时，多出来的实例会空闲。不同组消费同一 topic 互不影响，各自维护位移，这正是“一个事实数据、多个业务视图”的基础。

位移默认提交到内部 topic `__consumer_offsets`，不是写回业务 topic。 broker 上的 Group Coordinator 负责成员心跳、组状态和分配结果分发；组内会选出一个 consumer leader 计算具体方案，但 leader 不等于 Coordinator。

分区数决定这一组的最大消费并行度。8 个分区、16 个实例，最多只有 8 个实例真正带流量。分区内是有序的，跨分区没有全局顺序；增加分区还会改变 key 到分区的映射，因此不能把“扩容分区”当作无损扩容。

## 再均衡为什么会发生

再均衡是组重新计算“哪个实例负责哪些分区”的过程，常见触发条件如下。

| 触发条件 | 典型现场 | 主要影响 |
|---|---|---|
| 成员加入、主动关闭或崩溃 | 扩缩容、滚动发布、进程 OOM | 分区重新分配 |
| 订阅关系或元数据变化 | 正则订阅匹配到新 topic、.topic 元数据刷新 | 分配集合变化 |
| topic 分区数变化 | 业务扩容 | 触发重分区，且影响 key 顺序假设 |
| 心跳会话超时 | 长 GC、网络抖动、进程假死 | Coordinator 判定成员失效 |
| 两次 `poll()` 超过 `max.poll.interval.ms` | 慢 SQL、同步远程调用、大批量处理 | 成员被移出组并触发再均衡 |

需要区分两个超时。新版本客户端的心跳由后台线程发送，业务处理慢时更容易先撞到 `max.poll.interval.ms`，而不是单纯的心跳超时；但严重 GC、线程饥饿仍可能同时影响两者。默认基线通常是 `session.timeout.ms=45000`、`heartbeat.interval.ms=3000`、`max.poll.interval.ms=300000`，是否合理要看单批处理时间和故障检测目标。

### Eager 与协作式

传统 Eager 再均衡可以理解为全组 Stop The World：成员先放弃持有分区，完成 JoinGroup、SyncGroup 后再恢复消费。Sticky 策略即使尽量少移动分区，仍属于 Eager 协议。

协作式再均衡由 KIP-429 引入，常用策略是 `CooperativeStickyAssignor`，要求 broker 和客户端版本满足要求，且组内成员使用兼容的协作协议。它不是“不再均衡”，而是把全量撤销拆成多轮增量撤销：只收回确实需要移动的分区，不受影响的分区继续消费。

这带来一个很容易忽略的编码变化：`onPartitionsRevoked()` 的参数只表示本轮失去的分区，不能按 Eager 时代的习惯清空全部本地状态；`onPartitionsAssigned()` 也只处理本轮新增分区。位移提交、状态初始化和资源关闭都必须按参数中的分区集合执行。

### 静态成员

设置 `group.instance.id` 后，数组成员成为静态成员。进程在 `session.timeout.ms` 内以相同实例 ID 返回，Coordinator 会保留原分配，避免一次短暂重启引发全组再均衡。

静态成员解决的是“短暂重启”，不是“故障容错”。实例真的宕机后，其分区在超时前不会交给别人，lag 会持续增长；超过会话超时仍未返回，照样触发再均衡。实例 ID 必须稳定，用随机 UUID 等于没有开启，同一 ID 也不能同时运行两个活跃进程。

## 分配策略与常见问题的取舍

| 策略 | 协议 | 优点 | 代价与适用判断 |
|---|---|---|---|
| `RangeAssignor` | Eager | 实现简单，单 topic 连续分区分配直观 | 多 topic 时容易倾斜，成员变化可能移动较多分区 |
| `RoundRobinAssignor` | Eager | 多 topic 统一轮询，订阅一致时较均衡 | 组内订阅差异大时不一定理想 |
| `StickyAssignor` | Eager | 尽量保留原分配，减少无效移动 | 仍有全组暂停，不能消除再均衡抖动 |
| `CooperativeStickyAssignor` | Cooperative | 兼顾粘性和增量撤销，适合频繁滚动发布 | 对 listener 正确性、版本一致性要求更高 |

生产问题通常不是“策略选错一个类”，而是用参数掩盖处理问题。把 `max.poll.interval.ms` 从 5 分钟调到 30 分钟，可能让再均衡告警消失，却让慢消费积压 30 分钟才被发现；把 `session.timeout.ms` 调大，也可能推迟真实宕机的检测。判断时应同时看单批处理耗时、再均衡频率、lag 回落速度和故障检测时长，不能只看一个指标变绿。

位移语义同样要明确。`enable.auto.commit=true` 且默认约每 5 秒提交一次，可能提前提交尚未处理完的位置，也可能处理完尚未提交而重复消费。更稳妥的通用做法是关闭自动提交，在一批数据真正处理完成后提交；即使这样，系统仍应按至少一次投递设计幂等键、去重表或事务边界。

## 在青岚的实践

### 选型与命名

我们的集群和客户端统一到 Kafka 3.6 后，新接入的常驻消费服务默认使用 `CooperativeStickyAssignor`。只有单 topic、实例数固定、且已经验证移动成本可忽略的老批处理作业允许保留 Range；新服务不沿用旧配置复制粘贴，这是陈澄定的基线。

`group.id` 统一写成 `<业务>-<服务>-<环境>`，例如 `order-fulfillment-prod`。禁止两个服务为了“一起消费”共用 group，也禁止把换 group 当成改名称：换 group 就是换一套位移，没有已提交位移时会按 `auto.offset.reset` 决定起点，因此该参数必须显式配置。

### 参数基线

```properties
group.id=order-fulfillment-prod
partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
enable.auto.commit=false
auto.offset.reset=latest
session.timeout.ms=45000
heartbeat.interval.ms=3000
max.poll.interval.ms=300000
```

常规服务的单批目标是 p99 低于 10 秒，每批最多 500 条；超过就先拆批或把慢调用移出主消费循环，而不是直接放大超时。确有慢批任务时，`max.poll.interval.ms` 最多临时放到 `600000`，同时必须配置 lag 告警和处理耗时告警。

有本地状态、且滚动重启通常可在 40 秒内完成的任务，可使用静态成员，`session.timeout.ms` 先按 60000 评估。该值还受 broker 的 `group.min/max.session.timeout.ms` 约束，不能只改客户端。`group.instance.id` 使用 StatefulSet 的稳定标识，Deployment 中的随机 Pod 名称不满足要求。

### 踩过的坑与发布约定

陆明复盘过一次协作式升级事故：旧 listener 在 `onPartitionsRevoked()` 里清空全部分区状态，又对未撤销分区执行了 seek，结果不是重复就是跳号。现在约定 listener 只操作参数中的分区，撤销前同步提交已经处理完成的位置，新增分区才初始化状态。

另一次事故是把静态成员的 `group.instance.id` 写成每次启动生成的 UUID，滚动发布仍然次次再均衡。还有团队把 `max.poll.interval.ms` 调到 30 分钟掩盖慢 SQL，最终积压超过 40 分钟才恢复。这类调整现在必须在变更单里写明“故障检测会变慢多少、lag 告警如何补偿”。

叶航要求涉及组策略、分区数或静态成员的发布放在低峰执行：每批只换 1 个实例，观察 10 分钟，确认 lag 持续回落、再均衡次数符合预期，再继续。同一 group 在 10 分钟内超过 2 次再均衡、lag 超过 50000 且持续 10 分钟，或最大/最小实例分区数差值超过 2 且持续存在，都要先查原因，不能只重启消费者了事。
