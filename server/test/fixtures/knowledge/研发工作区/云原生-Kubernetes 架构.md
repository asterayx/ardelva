## 集群全景：声明式 API 与协调循环

Kubernetes 的核心不是“容器编排命令”，而是一套声明式状态机：用户把 Deployment、Service、ConfigMap 等对象提交给 API Server，集群保存**期望状态**；各组件持续观察实际状态，并通过重试、重建、迁移把实际状态拉向期望状态。因此，Pod 被删除后自动补齐是正常行为，控制器重复执行某个操作也必须是安全的，即接口设计要幂等。

一条典型路径是：`kubectl apply` 提交 Deployment，API Server 完成认证、RBAC 鉴权和准入校验后写入 etcd；Deployment 控制器创建 ReplicaSet，ReplicaSet 控制器创建 Pod；调度器为尚未绑定节点的 Pod 选择节点并写回绑定关系；目标节点的 kubelet 发现该 Pod，经 CRI、CNI、CSI 完成容器、网络和存储准备；kube-proxy 则根据 Service 与 EndpointSlice 维护集群内访问规则。整个过程是最终一致的，不是一次分布式事务。

理解几个概念能避免大量误判：调度看 `requests`，不看 `limits`；`Running` 不等于对外就绪，要看 Readiness 探针；Watch 依赖 ResourceVersion 增量同步，List 全量读取成本更高；etcd 保存的是集群状态，不是容器镜像和业务数据。

## 控制平面：四个组件各负什么责

### API Server：唯一的集群状态入口

kube-apiserver 提供 REST API，是认证、鉴权、准入控制和对象校验的统一入口。其他控制平面组件原则上不直接读写 etcd；etcd 只对 API Server 及备份、恢复等运维工具开放。API Server 本身无状态，可部署多个副本，前置负载均衡，但扩副本不能替代 etcd 性能治理。

生产中应重点关注三类配置：一是关闭匿名访问，使用证书或 OIDC 认证，并按命名空间收敛 RBAC；二是启用审计日志，记录谁修改了哪个对象；三是监控请求延迟、infight 请求数及 List/Watch 数量。出现“请求太大”时，先检查是否把大段配置塞进 ConfigMap 或 Secret，单个对象应控制在 1 MiB 以内，而不是直接调高 etcd 请求上限。

### etcd：一致性与容量共同决定集群上限

etcd 用 Raft 保存全部集群对象。写入需要 quorum 确认，3 节点集群容忍 1 个成员故障，5 节点容忍 2 个；节点数不是越多越好，成员增加会提高写入协调成本。生产应使用奇数成员、跨故障域部署，并保证磁盘延迟稳定，优先使用 SSD。

日常至少监控四项：成员健康、leader 是否频繁切换、数据库大小、fsync 与提案提交延迟。备份使用 `etcdctl snapshot save`，不能只复制运行中的数据目录；恢复也不是简单启动旧进程，而应按 etcd 恢复流程重建成员，再核对 API Server 的连接地址和证书。Secret 在 etcd 中默认仅是 Base64 编码，确有合规要求时应启用静态加密并接入密钥管理。

### 调度器：只负责把 Pod 绑定到合适节点

kube-scheduler 通常分两步：Filter 排除资源不足、不满足亲和性或存在不可容忍污点的节点，Score 对剩余节点打分，最后执行 Bind。它不负责拉镜像和启动容器。

资源语义必须统一：`requests` 参与可调度容量计算，`limits` 用于运行时约束。CPU 超过 limit 通常表现为限流，内存超过 limit 则可能触发 OOMKilled。Node 的可分配量还会扣除系统与 kubelet 预留，因此“节点还有空闲内存”不代表新 Pod 一定能调度上去。taints/tolerations 适合隔离节点池，topologySpreadConstraints 适合跨可用区打散，PriorityClass 和抢占则用于保护关键工作负载，不应把三者混作同一种手段。

### 控制器管理器：大量独立循环的集合

kube-controller-manager 运行 ReplicaSet、Deployment、Node、Job、Namespace 等多个控制器。每个控制器通过 API Server 监听对象变化，放入限速队列处理，失败后重试；多副本下通过选主避免同时执行相同逻辑。

以滚动发布为例，修改镜像会生成新 ReplicaSet，再按 `maxSurge`、`maxUnavailable` 调整新旧副本数。这里没有全局事务，所以副本数很少的服务若同时允许 surge 和 unavailable，可能出现短时可用副本为 0。控制器行为正常时也应通过事件、控制器日志和对象 generation/observedGeneration 判断是否卡住，而不是反复重启管理器。

## 节点侧：kubelet 与 kube-proxy

kubelet 是节点上的执行代理：向 API Server 注册 Node，获取应在本节点运行的 Pod，调用 containerd 等 CRI 运行时创建容器，并配合 CNI、CSI 完成网络和挂卷。它同时执行 Startup、Liveness、Readiness 探针，上报节点与 Pod 状态，并在内存、磁盘压力时驱逐 Pod。`maxPods`、系统预留、kubelet 预留和驱逐阈值必须一起设计；只调大 `maxPods` 而不核对 Pod CIDR、VPC 可用 IP 和 conntrack 上限，会把资源问题转移成网络故障。

kube-proxy 监听 Service 和 EndpointSlice，在节点上配置 iptables、IPVS 或 nftables 规则，实现 ClusterIP、NodePort 等转发。常见模式下它不负责逐包用户态代理。CNI 解决 Pod 地址和基础连通，kube-proxy 解决 Service 负载均衡，CoreDNS 解决集群内名字解析，三者不能互相替代。iptables 模式简单，但 Service 和端点规模很大时规则同步成本上升；IPVS 更适合大规模集群，代价是排查时还要理解 IPVS、conntrack 和主机网络配置。

## 常见问题与取舍

| 现象 | 优先判断 | 排查与处理顺序 |
|---|---|---|
| Pod 长期 Pending | 调度约束还是资源不足 | `kubectl describe pod` 看事件；核对 requests、污点、亲和性、PVC 绑定，再查调度器日志 |
| Pod Running 但 Service 超时 | 端点是否就绪、转发规则是否生效 | 查 Readiness 和 EndpointSlice；确认后端 Pod IP 可达，再查 kube-proxy、conntrack 和主机防火墙 |
| CrashLoopBackOff / OOMKilled | 应用异常还是内存 limit 过小 | 先看上次日志和退出码；区分内存越限与 CPU 限流，按真实峰值调整，不在 unaware 情况下统一放大 limit |
| API Server 变慢 | etcd 慢还是请求模式异常 | 对比 etcd fsync/提交延迟；检查大 List、频繁 Watch 和失控控制器，必要时临时限流 |
| 升级后节点异常 | 版本偏斜与运行时兼容性 | 每次只升一个小版本，先控制平面后节点；kubelet 不应高于 API Server，升级前阅读目标版本的弃用项 |

高可用也有明确取舍：控制平面与 etcd 同节点部署，结构简单、运维路径短，但故障域耦合；独立 etcd 便于扩展和备份隔离，却增加成员管理与证书复杂度。自定义调度器只应在默认插件无法表达约束时引入；已有 Pod 分布不均时，先检查是否缺少扩缩容触发条件，再考虑 Descheduler 这类再平衡工具。

## 在青岚的实践

生产集群统一采用 3 个控制平面副本和独立的 3 成员 etcd，跨三个可用区；测试集群可以使用堆叠 etcd，但不复用生产备份和证书体系。etcd 每 6 小时执行一次快照，保留 7 天，每周由陆明组织一次隔离恢复演练，演练结果记录恢复耗时和数据完整性，而不只记录“备份成功”。数据库大小达到配额 70% 告警、85% 时暂停非必要变更，逐成员完成清理与碎片整理。

API Server 审计日志保留 30 天，生产变更由陈澄评审。业务接入使用统一资源模板：普通 Java 服务起步配置为 `requests: 1 CPU / 2 GiB`、`limits: 2 CPU / 4 GiB`，再根据一周的 P95 和峰值调整；禁止只配 limit 不配 request。副本数小于 3 的服务滚动发布默认 `maxUnavailable=0`、`maxSurge=1`，关键服务另配 PodDisruptionBudget 和跨可用区打散策略。

标准节点池 kubelet 维持 `maxPods=110`，预留约 `500m CPU / 1 GiB` 内存给系统与 kubelet；驱逐阈值参考 `memory.available<500Mi`、`nodefs.available<10%`，大内存机型单独评审。kube-proxy 生产使用 IPVS，小型测试集群保留 iptables；切换模式先在预发连续观察 48 小时，并由齐舟验证移动网关的长连接、灰度和 ClusterIP 访问。

踩过的坑已经写入评审清单：一是把 Liveness 探针配置成检查下游依赖，下游抖动曾引起整批 Pod 重启，现在约定 Liveness 只检查本进程，依赖检查放 Readiness；二是滚动策略照搬模板，把双副本服务的可用副本压到 0，现在先看副本数再看百分比；三是备份长期没有恢复演练，真正恢复时才发现端点和证书说明过期，因此恢复手册与快照任务拥有同样高的变更优先级。涉及客户维护窗口时，由叶航在变更单中同步上述检查项和回退条件。
