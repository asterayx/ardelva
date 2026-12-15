# 给总负责人：第一阶段交接

Repository：https://github.com/asterayx/ardelva

Branch：`feature/p6-inference-infrastructure`；PR base：`demo`。

原审查基线 Commit SHA：`bcc8b0f3e84c87ca54738cd35f0c149cfa220fde`。审查成果 Commit SHA：`c33a1037d1b76eb9df66820c5a0af230a57e0a66`。

PR：[草稿 #115](https://github.com/asterayx/ardelva/pull/115)，base=demo，未合并、未部署。任务分支另同步 `origin/demo@92df96b553b8b1e4602b6b2feeaa0f99f597f92d`，不覆盖并行提交；审查语料与六份参考文档未变。最终交付 head 以 PR 为准。

## 已完成工作

读取指定六份文档及网关计时代码；经环境支持的 Tailscale CONNECT 完成 SSH 只读审查；核实硬件、GPU/模型分配、参数、8000 路由、框架、监控与 Tunnel 可访问状态。保存脱敏快照及源码/config 摘要。离线复算旧500问证据；提交 A–E 测试计划、固定响应对照、优化候选、离线矩阵和只读指标采集器。

## 关键发现（实测/只读）

- 8×RTX PRO 5000 72GB，双路 EPYC 9355。LLM TP8 占全部卡，每卡60980MiB；E TP4叠加0–3，R TP2叠加4–5，普通/实时ASR各叠加一张卡。卡显存90–93%。不是模型独占GPU部署。
- E/R/ASR为BF16；LLM配置NVFP4、运行量化实现inkling2。实际ASR为Qwen3-ASR-1.7B，有Transformers普通转写与vLLM实时服务。
- E max seq4；R max seq2、batch tokens1024。普通ASR队列40、batch2、8ms凑批。vLLM来源存在PYTHONPATH覆盖和4项tracked修改，包版本不足以锁定部署。
- 8000为FastAPI/httpx统一代理，128连接池、900秒timeout、streaming转发。Gateway Worker源码对JSON缓冲完整正文。
- Tunnel配置HTTP/2、4个当前LAX连接；累计注册成功394、代理错误971。journal四槽最近注册均http2，24h重试34/成功注册26；不将累计计数归因于本次Demo。
- Prometheus已抓取CPU/GPU/LLM；E/R/实时ASR可直接读metrics，普通ASR缺metrics，8000无请求级分段计时。

## 实测数据及边界

2026-12-15 12:17:51 Asia/Shanghai，累计指标均值：E queue/inference≈48.965/30.715ms；R≈329.466/18.036ms；LLM≈39.111/3365.990ms。它们不是本次合成请求，也不是P95；R可能按pair/sequence计数。仍无法拆出Demo的四段占比。

旧Demo归档精确复算一致：E+R五档P95为1525/1211/1424/1564/1335ms，预算150/150/300/1000/150ms；P6仍不放行。本次新增真实模型调用0、服务变更0。离线3项矩阵测试+2项指标解析测试通过。

## 代码推断与优化假设

代码推断：8000存在池等待/转发边界，ASR同步FIFO与失败单条回退；尚无本次请求时间验证。

假设：共享GPU、E/R多卡通信、R小调度上限、跨NUMA以及公网/JSON缓冲可能影响尾延迟。优先验证，不宣布根因或保证达标。独占卡、副本、NUMA/调度与QUIC方案均未执行。

## 尚未确认

完整权重revision、实际加载构建制品、GPU高峰竞争、Tunnel错误与请求的配对归因、线上Worker绑定及部署版本、普通ASR计时、同问queue/inference/forward/network分解、完整混合负载影响。短期低负载不能授权压测。

## 建议下一步与决策

1. 总负责人交叉评审 benchmark-plan：请求模板/候选数、固定响应隔离路由、监控补齐、业务SLO和停止阈值、是否允许仅性能超限时诊断性升压。
2. 确认ASR普通/实时范围与质量门槛；准备离线合成语音。实现真实适配器前锁定构建与模型制品；不放松原质量、召回、重排和授权。
3. 用户明确通知“可以开始压测”后，仍先核实当时业务基线，按批准的分阶段预算执行。矩阵名义18000模型调用及6000固定响应请求，不含预热/回归/重复；不得一次自动全跑。
4. 重大架构与生产变更等待交叉评审；本PR仅研究/审查与测试准备，不合入demo/master。

评审状态见 [review-record](review-record.md)。总负责人负责应用/Worker/RAG/P6总体验收；本专项不能签发P6通过。
