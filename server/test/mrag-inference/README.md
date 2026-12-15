# 私有推理专项：离线准备

提供不联网的计划生成器，以及只读取既有 loopback /metrics 的采集器；不包含真实模型请求适配器、凭据或自动调度。即使传入 `--live` 也会拒绝。完整方案见 [benchmark-plan](../../../docs/memory-rag/inference-infrastructure/benchmark-plan.md)。

在仓库根目录、Node 24 执行：

```sh
node server/test/mrag-inference/plan.mjs
node --test server/test/mrag-inference/plan.test.mjs
python -m unittest discover -s server/test/mrag-inference -p 'test_*.py'
node docs/memory-rag/experiments/gateway-pairs.mjs
```

计划直接读取已有 synthetic.json，按原始文件 SHA-256 锁定，避免复制语料漂移。ASR 尚缺可审计的合成语音与金标，不以静音或正弦波代替语音准确率测试。

后续适配器必须先绑定审查确认的模型版本、接口与参数，提交离线契约测试和停止控制。用户明确通知“可以开始压测”之前，禁止真实请求，包括单并发探针、预热、固定响应公网测试和 ASR 素材的在线生成。过去的 Demo 压测授权不自动授权本专项。

collect-metrics.py 只在已授权的私有主机 SSH 会话中通过标准输入执行，不写远端文件。其内置端口来自本次审查；只 GET 已有监控端点，输出白名单聚合量，不采集业务正文或标签。不要在 CI 中把它当模型基准执行。
