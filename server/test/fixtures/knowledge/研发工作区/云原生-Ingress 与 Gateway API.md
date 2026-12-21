## 核心原理与关键概念

### Ingress 是规则，不是数据面

Ingress 是 Kubernetes 的七层路由 API，只描述“哪个域名、哪个路径，转发到哪个 Service”；它自己不处理流量，必须由 Ingress Controller 监听资源变化，再生成 NGINX、Envoy 或云负载均衡的实际配置。因此，同样一份 Ingress，在不同控制器上的超时、重写、限流行为可能不同。

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web
spec:
  ingressClassName: public
  tls:
    - hosts: [app.qinglan.example]
      secretName: app-tls
  rules:
    - host: app.qinglan.example
      http:
        paths:
          - path: /api
            pathType: Prefix
            backend:
              service:
                name: api
                port:
                  number: 8080
```

这里有三个关键点：`ingressClassName` 决定由哪套控制器接管；TLS 证书来自同命名空间的 Secret，其中应包含 `tls.crt` 和 `tls.key`；后端写的是 Service 和端口，而不是直接写 Pod IP，扩缩容后仍由 Service 发现机制维护后端列表。

### TLS 终止与路径路由

TLS 终止通常发生在入口控制器：客户端到入口使用 HTTPS，入口到 Pod 默认使用 HTTP。优点是证书集中续期、入口可以统一做 Header 和访问控制；代价是入口到 Pod 的明文链路必须依赖可信网络。若合规要求证书只能由业务 Pod 持有，才考虑 TLS Passthrough，按 SNI 转发 TCP，但入口对 HTTP 路径、Header 的处理能力会受到限制。

路径匹配先看 `host`，再看 `path`。`Exact` 要求完全一致；`Prefix` 按路径段匹配，例如 `/api` 可匹配 `/api/users`，不应被理解成任意字符串前缀。生产中应避免多个 Ingress 抢占同一个 host 和 path，否则合并顺序、覆盖关系会增加排查成本。请求重写、请求体大小、读超时等能力，在 Ingress 时代常通过控制器注解实现，方便但不可移植。

### Gateway API 的角色划分

Gateway API 把入口拆成几个对象，核心不是“语法更新”，而是让基础设施和应用配置可以由不同团队管理：

| 对象 | 通常负责人 | 主要内容 |
|---|---|---|
| GatewayClass | 平台或基础设施供应商 | 定义一类网关实现及参数，类似 IngressClass |
| Gateway | 集群平台、运维 | 监听端口、协议、hostname、证书和入口地址 |
| HTTPRoute、GRPCRoute、TLSRoute 等 | 应用团队 | host、path、Header 匹配，后端 Service、权重和过滤器 |
| ReferenceGrant | 安全或平台团队 | 显式允许跨命名空间引用 Service、Secret 等对象 |

Route 通过 `parentRefs` 绑定到 Gateway；Listener 可用 `allowedRoutes` 限制来源。默认不应假设任何命名空间都能接入公共入口，跨命名空间绑定和证书引用都要显式授权。HTTPRoute 还原生支持多后端权重，适合格流，但具体协议、过滤器和 TLS 模式仍要对照所选实现的支持清单，不能认为 API 存在就一定可用。

## 常见问题与取舍

### 故障先按链路分层

建议按“是否到入口—入口是否有规则—规则是否绑定—后端是否健康”的顺序排查：

1. 用 `curl -vk --resolve app.qinglan.example:443:10.0.0.8 https://app.qinglan.example/api/health` 绕开 DNS，确认 IP、SNI 和证书链。
2. 查控制器日志及配置是否成功下发；Gateway 场景还要确认 Route 确实绑定到了目标 Listener。
3. 核对 host、path、Service 端口、Endpoints 和 Ready Pod。网关 404 不一定代表后端无路由，后端也可能返回自己的 404。
4. 按现象查专项参数：`502/504` 多查上游连接和超时，`413` 查请求体限制，WebSocket异常查 Upgrade 支持与空闲超时。
5. 证书问题重点查命名空间、Secret 键名、有效期和 ReferenceGrant，不要只看证书文件是否存在。

### 选型看治理成本，不看新旧

| 场景 | 更合适的选择 | 判断理由 |
|---|---|---|
| 单团队、少量 HTTP 服务、规则稳定 | Ingress | 对象少，现有运维和监控已经覆盖 |
| 多团队共享入口，需要清晰 RBAC | Gateway API | Gateway 与 Route 可分别授权，减少相互覆盖 |
| 需要 TCP、TLS Passthrough、GRPC 或精细金丝雀 | Gateway API | 模型更贴合需求，但必须验证实现能力 |
| 已深度依赖私有注解且运行稳定 | 暂缓迁移 | 迁移收益可能小于回归和培训成本 |

两者可以按 hostname 共存。迁移时每次只改变一个变量，不要同时切换 DNS、证书、控制器和路径重写；否则出现故障很难定位。

## 在青岚的实践

### 选型与责任边界

陈澄牵头定的原则是：存量 Ingress 不为迁移而迁移；新建的多团队公共 API、合作伙伴入口优先评估 Gateway API，每个需要的特性先在 staging 过清单。公共入口仍保留 `public`、`internal` 两类 IngressClass，Gateway 则按环境建立 `prod-public`、`prod-internal` 等实例。

平台团队拥有 GatewayClass、Gateway、DNS 和证书生命周期；陆明他们业务组只维护自己命名空间里的 Route。跨命名空间接入公共 Gateway，或引用统一证书库中的 Secret，必须提交平台评审并配置相应授权，不能靠把证书复制到几十个命名空间解决。

### 参数与接入约定

- TLS 统一在入口终止，生产启用 TLS 1.2/1.3；公网证书有效期按 90 天管理，提前 30 天续期，剩余 14 天仍未成功时告警。合作伙伴 mTLS 使用独立入口，由钟言在交付前核对客户端证书链。
- 新服务禁用 `ImplementationSpecific`，不鼓励把重写、限流、超时散落在业务 YAML 的私有注解中。历史 `/api` 前缀是否剥离必须在路由评审中写明，网关和应用不能双方都默认对方处理。
- 公共入口请求体默认限制为 20 MB；上传服务使用独立入口，限制为 200 MB。普通请求读超时为 60 秒，WebSocket 为 3600 秒。齐舟负责的移动端长连接单独配置，避免被全局超时影响。
- 金丝雀先把新版本权重设为 10%，观察 30 分钟：5xx 相对基线增加不超过 0.5 个百分点，p95 延迟增加不超过 15%，否则权重归零。有登录状态的灰度按 Cookie 或 Header 分流，不直接使用随机请求权重。

### 踩过的坑

第一次统一公共域名时，多个团队各自提交同 host 的 Ingress，不同 path 规则相互覆盖，还引发控制器频繁重载。现在公共 host 的入口变更由平台聚合评审，应用只提后端和路径需求。

另一次证书迁移中，Route 和证书不在同一命名空间，现象是域名仍旧提供旧证书。补查后才确认缺少跨命名空间引用授权。还有两类高频问题：网关和应用重复剥离 `/api` 前缀导致后端 404；控制器升级后请求体或超时行为变化，出现间歇性 `413`、`504`。因此叶航的交付清单固定包含一条带 SNI 的 `curl`、一条大请求体测试、一条长连接测试，控制器升级必须先在 staging 回归这三项。
