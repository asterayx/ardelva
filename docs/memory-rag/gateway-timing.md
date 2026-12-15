# Demo 模型网关分段计时

2026-12-15 · [五档 500 问基线与判定](live-tiers.md) · [分级容量标准](scale-load.md)

## 复测前登记

上一轮正常 10 并发的向量与重排两阶段逐问合计 P95 为 1681 毫秒。需要判断主要等待发生在网关获取上游响应头之前还是其他环节。沿用同一批合成问题、相同三模型、公开 Demo API、临时身份、清理要求和时延阈值。重新从第一问开始。不开通访问统计后台的权限，网关两个发布分支和生产部署均保持不变。

### 网关代码核对

只读检查 [asterayx/ardelva-gateway 的 tg 版本 7690595](https://github.com/asterayx/ardelva-gateway/blob/7690595acfbf2ac25ffd1c7e75465d7c85fb10f2/worker.js)。master 面向 t-reasoning-gw，main 面向另一个网关。此版本对旧域名有显式映射，新域名 tg.ardelva.ai 走环境指定值或默认源。真实域名绑定、当前网关版本和环境覆盖无法仅凭源码确认。

- 第 354–364 行设置响应头。第 916–952 行从网关发起上游 fetch 计至拿到响应头，包含网络、上游排队和上游处理。没有 GPU、队列和网络各自的计时。
- 第 963–1034 行区分响应类型。JSON 通常先读完再转发，SSE 流式透传。因此同次调用的 Worker 首字节减去网关首字节，会包含缓冲、转发和调度等成本。首字节与首个可见生成字符分别测量。差值保留负数，不能单独解释成公网 RTT。
- [采样](../../server/src/probeGateway.ts)仅在有效临时身份的检索或问答中启用。进入与返回均核验。限定三个完整 HTTPS POST URL。每次尝试仅保留操作种类、Worker 等待响应头毫秒数、经状态复核的网关上游毫秒数、三字母机房代码和成功标志。失效或缺失报头保留 null。机房标识来自网关请求，不能据此确定 GPU、Durable Object 或用户所在地。

### 证据与交叉复核

[运行器](../../server/test/mrag-live/run.mjs)在同一发布作业按序输出 MRAG_LIVE 与 MRAG_GATEWAY 两组记录。每次仅保留前缀后的紧凑 JSON。第二组按问题索引从 0 至 499 对齐，记录检索和生成，建库调用不计入。归档时检查两组来自同一作业、逐问相邻、发布提交与首尾版本相符。[复核器](../../server/test/mrag-live/gateway-report.mjs)先执行 live-v1 完整性和基础判定，再检查每个诊断记录的字段和范围。

每档各模型分别报告尝试次数、成功次数、成功问数、上游计时覆盖率、各分位数和机房分布。按问合计所有成功向量和重排调用的上游首字节时间，再取最近秩 P95。只有两个模型均成功且每次成功都有上游时间时，该问才完整。缺测时只给观测子集和超限问数范围，整档该分位数留空。诊断不改变基础检索判定，不能签发完整矩阵或 24 小时结论。

### 本地测试

[网关原有 21 项](results/gateway/proxy-unit.txt) · [Demo 专项](results/gateway/demo-unit.txt) · [本机 500 问](results/gateway/workerd.json)

本机联调用 8e03339 作为构建标识，包含本分支工作区修改。使用真实 Worker 构建和经 SHA-256 锁定的网关代码，在本地替换上游网络，模拟端点返回结果。合成用户 50 个，向量化 600 次、重排 500 次、生成 500 次、诊断记录 500 条，未访问远程模型。带 CLI 子进程的专项测试在支持进程创建的环境中运行。曾中断一次不支持该子进程的本地尝试，未计入成绩。

在 server 目录运行 Node 24，将 GW 指向上述提交的独立网关检出目录。省略 workerd.mjs 的参数时直接模拟模型，检查网关报头缺失的路径。

```sh
(cd "$GW" && node worker.test.mjs)
node --import tsx --test test/mrag-live/*.test.mjs test/mrag-gateway.test.ts test/mrag-probe.test.ts test/mrag-search-timing.test.ts test/profile.test.ts
npm run typecheck
export GITHUB_SHA=$(git rev-parse HEAD) WRANGLER_SEND_METRICS=false
npm run build && node demo/build.mjs
node test/mrag-live/workerd.mjs "$GW/worker.js"
node test/mrag-live/gateway-report.mjs "$LIVE_JSONL" "$GATEWAY_JSONL"
```
