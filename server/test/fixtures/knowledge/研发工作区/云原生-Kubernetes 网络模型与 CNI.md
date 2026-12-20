## 网络模型与分层

Kubernetes 只规定网络语义，不规定实现：每个 Pod 有独立 IP，Pod 内容器共享网络命名空间，可通过 `localhost` 互访；不同节点上的 Pod 也应能直接按 IP 通信，通常不需要 SNAT。Service 的 ClusterIP 则是虚拟地址，没有对应网卡，也通常无法 `ping` 通。

可以把职责分成三层：

- **CNI**：给 Pod 创建网卡、分配 IP、配置路由，解决“Pod 怎么连上网”。
- **kube-proxy 或替代数据面**：把 Service/EndpointSlice 变成节点上的转发规则，解决“ClusterIP 怎么找到后端”。
- **NetworkPolicy**：由 CNI 实现的 Pod 级访问控制，解决“哪些流量允许通过”。

三者可以独立排障。例如 Pod IP 能访问、ClusterIP 不能访问，优先查 Service 转发和策略，而不是重装 CNI。

## CNI 如何给 Pod 接入网络

kubelet 创建 Pod 时，按 `/etc/cni/net.d` 中的配置调用 `/opt/cni/bin` 下的插件，传入容器 ID、网络命名空间路径等参数；删除 Pod 时执行反向操作。常见实现是创建 veth pair，一端进入 Pod，另一端接到节点网桥或直接路由，再由 IPAM 分配地址。

地址规划要提前确定。例如：

- Pod CIDR：`10.244.0.0/16`
- 每个节点分配：`/24`
- Service CIDR：`10.96.0.0/12`

`/24` 理论上有 256 个地址，但不能按 256 个 Pod 做容量规划；要给节点扩容、IP 回收延迟和特殊用途留余量。节点 Pod CIDR 可由 controller-manager 分配，也可由 CNI 自己管理，两套 IPAM 不应同时失控。

## Service、kube-proxy 与两种转发模式

kube-proxy 监听 Service 和 EndpointSlice 的变化，在每个节点生成转发规则。EndpointSlice 通常按约 100 个 endpoint 切分，后端是否就绪主要取决于 Pod 的 readiness，kube-proxy 不替应用做健康检查。

| 对比项 | iptables 模式 | IPVS 模式 |
|---|---|---|
| 实现 | 节点iptables 链与规则 | 内核 IPVS 转发表 |
| 规模变化 | Service、endpoint 增多时规则和刷新成本明显上升 | 查找更适合大量 Service，但同步仍有开销 |
| 负载均衡 | 后端按概率选择 | 支持 rr 等调度算法 |
| 运维要求 | 简单，默认常见 | 需内核模块支持，排障要会看 IPVS |
| 共同限制 | 都依赖 NAT/conntrack，长连接不会因后端变化自动重平衡 | Same |

选择标准可以很直接：Service 少、变化少的小集群用 iptables 即可；后端频繁扩缩容、节点规则同步变慢、长连接负载明显不均时，评估 IPVS，或使用 Cilium 等 eBPF 数据面替换 kube-proxy。不要只看基准测试，还要确认团队能排查内核转发问题。

## CNI 插件对比与选型标准

| 插件 | 优点 | 代价与适用场景 |
|---|---|---|
| Flannel | 部署简单，VXLAN 对底层网络要求低 | 默认不提供完整 NetworkPolicy，封装增加排障和 MTU 成本；适合小型、测试集群 |
| Calico | 支持 BGP、IPIP、VXLAN，策略能力成熟 | BGP 依赖网络配合，策略模型需要学习；适合自建生产集群 |
| Cilium | eBPF 数据面，可观测性、策略和 kube-proxy 替换能力强 | 对内核版本和运维能力要求较高；适合有持续演进能力的团队 |
| 云厂商 CNI | Pod IP 可纳入 VPC，打通云内网络 | 消耗 VPC 地址，并可能叠加安全组、子网和枚举限制 |

选型先回答四个问题：是否必须强制 NetworkPolicy、底层网络能否跑 BGP、单节点 Pod 密度及 IP 来源、出现故障时谁能抓包排查。性能指标只有在这些约束满足后才值得比较。

## NetworkPolicy 的语义与示例

NetworkPolicy 是**加法白名单**，不是带优先级的防火墙。策略选中某个 Pod 后，对应方向就进入隔离状态；多条策略对同一流量取并集。`Ingress` 和 `Egress` 要分别声明，否则容易以为“写了 ingress 就连出站也限制了”。

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: api-allow-from-web
  namespace: prod
spec:
  podSelector:
    matchLabels: {app: api}
  policyTypes: ["Ingress"]
  ingress:
  - from:
    - podSelector:
        matchLabels: {app: web}
    ports:
    - port: 8080
```

这条策略允许同命名空间中 `app=web` 的 Pod 访问 `app=api` 的 **8080 容器端口**；其他来源访问该 Pod 的入站流量被拒绝。默认拒绝可使用空 `podSelector: {}` 并声明需要隔离的方向，但必须同时设计 DNS、监控和运维访问的放行规则。

另一个常见误区是照抄 Service 的 `port: 80`，而容器实际监听 8080。策略应以目标 Pod 的容器端口和真实后端地址为准。还要注意：API server 接受策略，不代表 CNI 已生效；不支持 NetworkPolicy 的插件可能完全不执行它。

## 常见问题、排查顺序与取舍

推荐按下面顺序定位 Service 不通：

1. 查 Service 对应的 EndpointSlice 和 Pod readiness，确认后端地址与端口存在。
2. 在节点上直接访问 `PodIP:容器端口`，绕过 Service。能通说明应用和 Pod 路由基本正常。
3. 再访问 ClusterIP，查 kube-proxy 日志、iptables/IPVS 规则及 conntrack。
4. 查 NetworkPolicy、CoreDNS 和跨节点路由。
5. 如果小包正常、大包或 TLS 握手偶发卡住，重点查 MTU。

VXLAN 通常增加约 50 字节开销，底层 MTU 为 1500 时，Pod MTU 常设为 1450；IPIP 等封装开销不同，应重新计算，不能照搬。NAT 还会消耗 conntrack 表项，表满会表现为间歇丢包或连接超时，因此要监控使用率，而不是只调大参数掩盖问题。

overlay 的取舍是部署简单、排障和 MTU 成本较高；underlay/BGP 的取舍是转发清晰、地址规划和交换机配合更重。eBPF 不是免费升级，内核兼容性和团队经验同样进入成本。

## 在青岚的实践

生产集群统一采用 **Calico + kube-proxy IPVS**。自建机房暂不跑 BGP，使用 VXLAN；公有云交付可以采用厂商 CNI，但叶航要求在交付前回归 NetworkPolicy 和跨节点访问，避免“同一套 YAML 在两套环境行为不同”。Cilium 只在内核 5.10 及以上的新集群试点，陈澄明确不把它混进当季的大客户交付。

内部参数约定如下：

| 项目 | 约定 |
|---|---|
| 网段 | Pod `10.244.0.0/16`，节点 `/24`，Service `10.96.0.0/12`；客户网段必须登记去重 |
| MTU | 底层 1500 时 Pod MTU 设为 1450 |
| 转发 | IPVS，调度使用 rr；仅测试集群保留 iptables |
| 容量 | 单节点 Pod 不超过 200 个；IPAM 和 conntrack 使用率超过 80% 告警 |
| 策略 | 业务 namespace 默认拒绝入站和出站，再按模板放行调用方、DNS 和监控 |

我们踩过四个值得写进清单的坑。第一次大促扩容时仍使用 iptables，后端频繁变化且长连接集中在旧 Pod，陆明随后把生产集群切到 IPVS。第二次是 VXLAN 未调整 MTU，小请求正常、大响应偶发超时，抓包后才定位到封装开销。第三次是默认拒绝出站后忘记放行 CoreDNS，策略要允许 `kube-system` 中 DNS Pod 的 53/UDP 和 53/TCP，否则现象会像业务随机故障。第四次是策略写了 Service 端口而非容器端口，导致规则看似存在却没有放行预期流量。

林夏还要求灰度 namespace 默认隔离，避免灰度 Pod 被生产调用方意外访问。新集群上线前必须完成五项测试：跨节点 Pod 互访、Service 扩缩容、DNS 解析、NetworkPolicy 正反案例、大包传输；赵欣负责把 kube-proxy 同步耗时、IPAM、conntrack 和 DNS 失败率接入统一告警。
