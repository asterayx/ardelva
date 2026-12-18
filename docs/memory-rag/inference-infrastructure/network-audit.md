# 网络与 SSH 只读诊断

2026-12-15。VPN 位于云端平台代理，执行器没有 Tailscale 接口。经环境支持的外层 HTTP CONNECT 将原始目标域名送往代理，在 TCP 内建立 SSH，未自行安装 VPN 或改变路由。

| 层 | 观察 | 判断 |
|---|---|---|
| 注册 | Running、routing_ready=true、failure=null | 已注册并可路由 |
| DNS/TCP | 原域名 CONNECT 到 22 返回 200，SSH banner 为 OpenSSH | 代理 DNS、TCP 正常；不是推理网络时延测试 |
| SSH 传输 | 首次记录公钥后，重试均严格核对同一主机密钥 | 首次信任没有独立管理员指纹核验 |
| SSH 认证 | 初次 publickey/password 拒绝；用户安装专项公钥后成功 | 原阻塞已解决；使用 Tailscale 网络上的普通 OpenSSH，不宣称已验证 Tailscale SSH 身份功能 |

临时身份、主机地址、主机密钥及网络路由表不进入仓库。

## 调用链证据

用户提出：应用 Worker → tg Gateway Worker → 回源域名 → Cloudflare Tunnel → loopback 8000 → 模型服务。

已经核实私有机 cloudflared 配置包含 HTTP 回源 loopback 8000；8000 的监听进程及磁盘路由代码已匹配各模型服务。网关仓库 master 为 `7690595acfbf2ac25ffd1c7e75465d7c85fb10f2`，与旧报告引用一致。**线上 Worker 当前版本、域名绑定与环境覆盖尚未通过控制面核验**，不把仓库源码当线上配置。

网关源码 worker.js 916–952 从 fetch 发起计至上游响应头；1025 起 JSON 读取完整正文再转发，SSE 流式透传。私有 8000 网关则对响应使用 StreamingResponse。各边界混有连接、排队、处理、缓冲；不能以 originMs 当 GPU 时间，也不能相减两个 P95 得网络成本。

## Tunnel 实况与缺口

- 实测二进制版本 2026.10.0；systemd active/running，ActiveEnterTimestamp 为 2026-11-29 17:19:16 CST，NRestarts=0。
- 只读配置：protocol=http2、connectTimeout=30s、keepAliveTimeout=300s。初次普通权限未读到journal，后续以现有无交互只读权限取得过去24h的353行；四槽最近注册均明确protocol=http2，与当前4×LAX指标一致。主机存在 8 条对端 7844 TCP 已建立连接，但未逐 PID 归属，不能据此把全部连接认作本 Tunnel。
- /metrics 当前 ha_connections=4，活跃 edge_location 聚合为 LAX 四连接；历史位置标签还包含 SJC，值为 0 的标签不能计作当前接入。
- 截至采样，累计 request_errors=971，注册成功=394，注册失败=21（dup_edge_conn=3、server_error=18）。这是进程累计，不等于本轮测试或过去 24h 错误率；注册成功次数也不能直接当重连次数。
- 一次状态计数包括 502=15、503=3、500=1；不证明来自模型服务，也不归因于本次 500 问。详情见去标签的 metrics snapshot。systemd 零重启不代表链路稳定。
- 现有 Prometheus 未见 cloudflared 历史序列。缺少按时窗的指标增量；已补充 [journal分类汇总](results/tunnel-journal-summary.json)：24h内ERR=176、WRN=68、context canceled=173、connection reset=18、timeout=3、重试连接34、成功注册26。类别重叠，不可相加；未导出错误正文或请求。既有Demo窗口（UTC 02:23:09–02:28:23）没有匹配这些类别，不能据此证明无网络等待或抖动。

历史 SJC/LAX 网关 colo 与 Tunnel 接入区是两种观测，不能据此推断 GPU 物理机房或用户所在地。服务器所在地尚未确认；不采用基于主机名的地理推断。

## 后续对照

固定响应必须绕过模型但保留相同鉴权、代理与 JSON/SSE 传输边界；需隔离部署及总负责人评审，不在当前生产服务新增路由。HTTP/2 与 QUIC 仅在另批实验 Tunnel 比较，不能修改当前生产协议。Cloud CONNECT 仅支持 TCP，不能用来模拟 QUIC；未来实验需具备正常 UDP 出口的授权主机。
