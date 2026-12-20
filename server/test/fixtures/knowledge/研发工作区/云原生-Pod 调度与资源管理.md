## 调度与资源管理的基本模型

kube-scheduler 只处理尚未绑定节点、也没有直接指定 `spec.nodeName` 的 Pod。调度分两步：先用 Filter 插件排除资源不足、污点不匹配、亲和性不满足的节点，再对剩余节点评分，最后把 Pod 绑定到得分较高的节点。绑定后由对应节点的 kubelet 创建容器。

判断“放不放得下”时，调度器看的是静态账本：节点的 allocatable 减去已有 Pod 的 **requests**，而不是节点当前的真实负载。一个节点 CPU 使用率只有 20%，仍可能因为 requests 已分配完而无法接收新 Pod。initContainer 串行执行，所以计算 Pod 资源需求时，不是把所有容器简单相加，而是比较“应用容器请求量之和”和“单个 initContainer 的最大请求量”。

requests 和 limits 解决不同问题：

- **requests**：调度预留量，也是 HPA 计算 CPU 利用率的分母。
- **CPU limits**：通过 CFS 配额限制使用量，常见调度周期为 100ms；超限通常表现为节流和尾延迟上升，不会直接触发 OOM。
- **内存 limits**：不可压缩资源。容器超过限制可能被内核 OOM Killer 杀掉，Pod 状态出现 `OOMKilled`，是否重建还取决于重启策略和控制器。

因此，把 requests 配小、limits 配大，得到的是“容易调度、运行时可能争抢”；反过来则容易造成集群明明很空、Pod 却 Pending。

## requests、limits 与 QoS

QoS 不是用户直接设置的字段，而是 kubelet 根据 Pod 内所有普通容器和 initContainer 的 CPU、内存配置推导出来的：

| QoS | 判定条件 | 节点内存压力下的大致顺序 |
|---|---|---|
| Guaranteed | 每个容器都同时设置 CPU、内存的 requests 和 limits，且二者分别相等 | 最后考虑 |
| Burstable | 设置了资源配置，但不满足 Guaranteed | 在 BestEffort 之后，优先杀超出 requests 较多的 Pod |
| BestEffort | 所有容器都未设置 CPU、内存的 requests 和 limits | 最先考虑 |

一个容易忽略的规则是：只写 limit、没写 request 时，Kubernetes 会把对应的 request 默认成相同值。比如只写 `memory: 2Gi` 的 limit，调度时也会预留 2Gi，而不是按零预留。

QoS 影响的是 kubelet 驱逐顺序，不等于业务重要性。一个 Guaranteed 的日志采集 Pod，并不比 Burstable 的订单 Pod 更重要；业务重要性应由后面的 PriorityClass 表达。

## 亲和性、污点与容忍

亲和性用于表达“想去哪里、不想和谁在一起”：

- `nodeAffinity` 的 `requiredDuringSchedulingIgnoredDuringExecution` 是硬约束，不满足就不调度；`preferred...` 是软约束，`weight` 可取 1～100。
- `podAffinity`、`podAntiAffinity` 根据已有 Pod 的标签和 `topologyKey` 计算位置。常见 `topologyKey` 是 `kubernetes.io/hostname` 和 `topology.kubernetes.io/zone`。
- `topologySpreadConstraints` 更适合副本打散。`maxSkew: 1` 表示各拓扑域的符合条件 Pod 数量之差不超过 1；`whenUnsatisfiable` 可选择 `DoNotSchedule` 或 `ScheduleAnyway`。

“IgnoredDuringExecution”表示 Pod 运行后，节点标签或 Pod 标签变化不会因此触发重新调度。

污点则由节点拒绝某些 Pod。`NoSchedule` 只阻止新 Pod 调度进来；`PreferNoSchedule` 是软偏好；`NoExecute` 还会驱逐已有且不能容忍的 Pod。容忍只是“允许被考虑”，不保证一定调度到该节点，生产中通常还要配合 `nodeSelector` 或节点亲和性定向。`tolerationSeconds` 只对 `NoExecute` 有意义，可用于设置污点出现后最多停留的时间。

## 优先级与抢占

PriorityClass 用整数 `value` 表示相对优先级，数值越大越优先；也可以使用负数。未指定 `priorityClassName` 时，可能使用 `globalDefault`，否则优先级为 0。

高优先级 Pod 因资源不足等原因无法调度时，调度器可以尝试选择低优先级 Pod 作为牺牲对象，删除它们以腾出位置。被抢占的 Pod 通常进入优雅退出流程，再由 Deployment、Job 等控制器决定是否重建。抢占不能消除硬亲和性、污点、PVC 等约束，也不保证高优先级 Pod 立即 Running。

优先级抢占与 QoS 驱逐是两套机制：前者解决“谁先获得调度机会”，后者解决“节点压力下先丢弃谁”。不要用提高 QoS 的方式代替业务优先级设计。

## 常见问题与取舍

| 现象 | 优先检查 | 常见处理 |
|---|---|---|
| Pending 且事件为 `Insufficient cpu/memory` | 所有 Pod 的 requests 总和、节点 allocatable | 降低虚高 request、增加节点或拆分节点池 |
| Pending 但资源看似充足 | 污点、硬亲和性、拓扑约束、PVC | 用 `kubectl describe pod` 看完整失败原因 |
| `OOMKilled` | 内存 limit、堆外内存、线程和直接内存 | 收敛运行时参数，按峰值工作集调整内存 |
| CPU 使用率不高但 P99 抖动 | CFS 节流指标、CPU limit | 放宽或取消延迟敏感服务的 CPU limit |
| 扩容时部分副本始终 Pending | 硬反亲和、`DoNotSchedule`、可用域数量 | 改为软约束，或提前补充对应拓扑域容量 |

request 没有放之四海皆准的值。可行起点是连续观察 7 天：CPU request 按工作时段 P95 上浮约 20%，内存 request 按峰值工作集上浮约 30%，再根据压测修正。持续七天若 request 超过实际 P95 的 2 倍，说明预留偏高；若 P95 已超过 request 的 80%，则应先评估扩容，而不是继续提高 limit 掩盖问题。

CPU limit 要按服务类型取舍：网关和同步查询对节流敏感，可只保留 request；批处理和共享节点池则适合设置 limit，例如约为 request 的 2 倍，防止单个任务吃满节点。Java 服务还要单独核算堆外内存，不能只按 `-Xmx` 填写容器内存。

## 在青岚的实践

陈澄牵头定的基线是：**禁止业务 Pod 使用 BestEffort；所有服务必须显式写 requests；内存默认 request 与 limit 相等。** 网关等少量核心服务使用 Guaranteed，普通业务服务使用 Burstable，CPU 只配 request，避免 CFS 节流放大移动端请求的尾延迟。批处理命名空间通过 LimitRange 补充默认 CPU limit，防止任务抢占整节点。

网关模板为 2 核、4Gi，requests 与 limits 相等，至少 2 副本：

```yaml
resources:
  requests: {cpu: "2", memory: 4Gi}
  limits:   {cpu: "2", memory: 4Gi}
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: DoNotSchedule
    labelSelector:
      matchLabels: {app: gateway}
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels: {app: gateway}
```

普通服务示例为 CPU request `500m`、内存 `1Gi` 且 request=limit，HPA 按 CPU 利用率 60% 在 2～8 副本之间伸缩。优先级只分四档：平台组件 `10000`、核心交易 `5000`、普通在线服务 `0`、离线批处理 `-1000`；系统保留的 `system-*` 不开放给业务。

专用节点池使用 `dedicated=batch:NoSchedule` 等污点，批处理 Pod 同时配置容忍和节点亲和性。无状态服务的 `not-ready`、`unreachable` 容忍时间可从默认 300 秒缩到 60 秒；有状态服务仍保留 300 秒，避免网络抖动造成频繁漂移。

我们踩过三个比较典型的坑。一是只设 limit 没设 request，创建时被复制成相同 request，活动扩容时出现 `0/8 nodes are available: Insufficient cpu`；现在发布前必须检查有效 request。二是曾用 required Pod 反亲和打散 12 个副本，但只有 8 个可用节点，扩容 Pending 17 分钟；随后改成“可用区硬约束、主机软约束”。三是 Java 服务按 `-Xmx` 填了 1Gi 内存，堆外部分导致反复 `OOMKilled`；陆明收敛 JVM 参数后，模板调整为 2Gi。

叶航已把 `kubectl describe pod`、`kubectl get events --sort-by=.lastTimestamp` 和 `kubectl get pod -o jsonpath='{.status.qosClass}'` 加入发布检查单。赵欣在大型活动前按“扣除一个节点后仍放得下计划 requests”核定每个可用区容量，李思每月比较 request 与真实 P95，持续偏高的模板进入缩配清单。
