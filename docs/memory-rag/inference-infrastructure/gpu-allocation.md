# GPU、模型和调度实况

2026-12-15 12:13 Asia/Shanghai 的 nvidia-smi 快照。型号均为 NVIDIA RTX PRO 5000 72GB Blackwell，73415 MiB/卡；GPU 利用率及显存带宽利用率均 0%。显存占用不是计算利用率。

| GPU | 总显存使用 MiB | 占用率 | LLM 进程 MiB | 共享模型进程 MiB | NUMA |
|---|---:|---:|---:|---|---:|
| 0 | 67666 | 92.2% | 60980 | Embedding TP0：6634 | 0 |
| 1 | 67679 | 92.2% | 60980 | Embedding TP1：6634 | 0 |
| 2 | 67647 | 92.1% | 60980 | Embedding TP2：6634 | 0 |
| 3 | 67647 | 92.1% | 60980 | Embedding TP3：6634 | 0 |
| 4 | 68265 | 93.0% | 60980 | Rerank TP0：7252 | 1 |
| 5 | 68271 | 93.0% | 60980 | Rerank TP1：7252 | 1 |
| 6 | 67181 | 91.5% | 60980 | vLLM 实时 ASR：6168 | 1 |
| 7 | 66085 | 90.0% | 60980 | Transformers 普通 ASR：5072 | 1 |

温度 23–25°C，功耗 2.40–13.14W；只说明这个窗口负载低。总显存使用含设备/运行时开销，不要求等于进程列表之和。

0–3 在 NUMA0，4–7 在 NUMA1；组内 NODE、跨组 SYS，topo 未显示 NVLink。八卡 PCIe 能力 Gen5 x16，空闲时协商显示 Gen1 x16；低代次可能是节能状态，不能据此判断满载瓶颈。本轮没有跑链路带宽或 P2P 测试。LLM TP8 跨两 NUMA，其余 E/R TP 位于同一 NUMA；四个 vLLM 命令均显式 --no-numa-bind。

| 实例 | 精度/量化 | TP/PP/DP | max len | max seq | batch tokens | memory fraction |
|---|---|---|---:|---:|---:|---:|
| inkling-2-small | BF16 compute；配置 NVFP4；运行量化实现 inkling2 | 8/1/1 | 1048576 | 32 | 8192 | 0.82 |
| Qwen3-Embedding-8B | BF16，无量化 | 4/1/1 | 32768 | 4 | 32768 | 0.10 |
| Qwen3-Reranker-4B | BF16，无量化 | 2/1/1 | 32768 | 2 | 1024 | 0.095 |
| Qwen3-ASR-1.7B 实时 | BF16，无量化 | 1/1/1 | 4096 | 2 | 1024 | 0.10 |
| Qwen3-ASR-1.7B 普通 | BF16，Transformers/SDPA | 单 GPU，自定义队列 | 每 chunk 最多生成 1024 token | 每批至多 2 | 非 vLLM 调度 | 未配置 vLLM fraction |

Embedding：pooling runner、convert=embed、LAST+activation、enforce-eager。Rerank：pooling runner、Qwen3ForSequenceClassification、no/yes classifier、原 Qwen3 reranker 模板、chunked prefill、enforce-eager；显式 KV bytes=2550136832，关闭 extensible KV。实时 ASR KV bytes=536870912、单次 audio=1、MM processor cache=0；编译 mode=0、FULL_DECODE_ONLY、capture sizes=[1,2]。

LLM：dspark speculative decoding，7 draft tokens、greedy draft。四个 vLLM /metrics 均报告 prefix caching=True、cache_dtype=auto；LLM/Embedding/Rerank/实时 ASR 的 block size 为 4/64/64/64，num GPU blocks 为 5184/768/540/73。auto 不能凭空写成已核实 KV 精度。memory fraction 不是跨进程硬隔离，不表示相加即可保证没有 OOM。

各 E/R/ASR 服务 OMP_NUM_THREADS=4；观察到 LLM TP workers 为 16。本轮没有证据证明 CPU 争用或模型动态卸载；启动/配置、采样和监控均不能替代混合负载实验。
