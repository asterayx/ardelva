# 证据与结果

**本专项真实模型调用为 0；没有 A–D 性能成绩，没有优化后成绩。** 下面分别是旧证据复算、现有业务指标、离线测试，不能合成一轮验收。

## 既有 Demo 归档离线复核

基线 demo@bcc8b0f；原始线上执行版本 87da2a457c7975832d2cfcdcc87aa0041bf0dafe。运行既有 experiments/gateway-pairs.mjs，并与归档 cf-87da2a4-pairs.json 做精确 diff，一致；该脚本内部同时核验基础/网关 verdict。500 问功能通过、1500 次模型调用计时覆盖完整是历史数据，本次没有重发请求。

| 并发 | E+R 逐问和 P50 ms | P95 ms | 检索预算 ms | 历史客户端检索 P95 ms |
|---|---:|---:|---:|---:|
| 1 | 564 | 1525 | 150 | 1786.496 |
| 10 | 751 | 1211 | 150 | 1398.099 |
| 20 | 883 | 1424 | 300 | 1555.280 |
| 50 | 945 | 1564 | 1000 | 1751.059 |
| 恢复10 | 714 | 1335 | 150 | 1472.488 |

E+R 上游和超限445/500，客户端检索超限471/500。详细 P50/P95/P99 在既有 [gateway verdict](../results/gateway/cf-87da2a4-gateway-verdict.json)；不另造新数据。正常档同问客户端减上游和的余量 P95=371.916ms，是跨边界描述量，不是保证可消除的网络开销。

## 本次现有指标快照

[service-metrics.json](results/service-metrics.json) 于 2026-12-15 12:17:51 Asia/Shanghai 读取，包含各服务生命周期累计 sum/count，不是本轮合成测试。以下均值由同一 metric 的 sum/count 算得，单位毫秒；TTFT 分母与完成请求分母不必一致。

| 服务 | E2E count | queue 均值 | inference 均值 | E2E 均值 | TTFT 均值 |
|---|---:|---:|---:|---:|---:|
| Embedding | 24575 | 48.965 | 30.715 | 84.728 | 不适用；pooling 暴露同 E2E 数值 |
| Rerank | 134976 | 329.466 | 18.036 | 361.218 | 不适用；pooling 暴露同 E2E 数值 |
| LLM | 7380 | 39.111 | 3365.990 | 3412.703 | 236.672（count=7387） |
| 实时 ASR | 565 | 0.015 | 49.959 | 53.957 | 18.040（count=566） |
| 普通 ASR | 未提供 | null | null | null | null |

全部当前 running/waiting=0，累计 request_num_preemptions_sum=0。R 的累计排队均值明显高于自身推理均值，是优先研究调度的证据，但：它们混合不同文本长度和历史业务，服务生命周期不同，可能按序列/pair统计，不能代替 HTTP 请求数、同问 P95 或 GPU kernel 耗时，也不能据此量化 Demo 的网络占比。

[deployment-summary.json](results/deployment-summary.json) 保存硬件、包版本、源码/config 摘要及现有 Prometheus 30分钟聚合。Tunnel 快照4连接、累计132140请求、971代理错误、394注册成功/21注册失败；现有指标没有分窗归属，不报告本轮错误率。补充 [Tunnel journal汇总](results/tunnel-journal-summary.json) 确认四槽HTTP/2、过去24h重试34/成功注册26；Demo时间窗未匹配到记录的错误类别，但缺同问关联。

## 离线验证

Node 24.22.3；计划矩阵3项测试、Python指标解析2项测试通过。覆盖独立五档恢复顺序、全部路线/场景和调用预算、每档语料覆盖、拒绝 live/endpoint 参数、缺测保留null、标签与敏感字段不出站、忽略非有限数。无真实模型调用。

[offline-plan.json](results/offline-plan.json) 是计划，120格/12000工作流/18000名义模型调用，另6000固定响应请求；所有 ready=false、liveAuthorized=false。ASR语音、实时请求适配器和业务保护控制未实现，不能宣称“现在即可运行完整基准”。

复核命令见 server/test/mrag-inference/README.md；[verification.txt](results/verification.txt) 保存本次离线检查结果。
