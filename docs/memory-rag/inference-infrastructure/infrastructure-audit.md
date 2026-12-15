# 第一阶段只读审查

2026-12-15 12:12–12:24 Asia/Shanghai。**已完成可访问范围的只读审查，有明确证据缺口；未执行模型测试。** SSH 最初在身份认证层失败，用户安装本次临时公钥后成功。VPN 注册、代理 DNS 和 TCP 均正常。未改变服务配置、重启进程或读取业务正文。

## 十项审查

| 项目 | 实测/只读证据 | 边界 |
|---|---|---|
| 1 硬件 | 双路 AMD EPYC 9355，64 物理核/128 线程、2 NUMA；内存 252944 MiB、可用 172194 MiB；八张 RTX PRO 5000 72GB Blackwell，各 73415 MiB；驱动 595.99.02 | nvidia-smi 的 CUDA 13.2 是驱动兼容信息，不是框架构建版本 |
| 2 GPU 分配 | LLM TP8 覆盖所有卡；Embedding TP4 在 0–3；Rerank TP2 在 4–5；实时 ASR 在 6；普通 ASR 在 7 | 详见 gpu-allocation；快照利用率全部 0%，不代表业务期没有竞争 |
| 3 模型与精度 | Embedding-8B、Reranker-4B、Qwen3-ASR-1.7B 均 BF16；前两者及实时 ASR 的启动日志 quantization=None；LLM 为 Inkling2，BF16 计算，权重配置 modelopt/NVFP4，运行日志量化实现 inkling2 | 本地模型没有找到 revision 标记；config 摘要不等于完整权重版本证明。普通 ASR 源码未设置量化 |
| 4 框架 | vLLM 包元数据 0.1.dev1+gc418b5235.cu135；PyTorch 2.14.0+cu132；Transformers 5.24.1；FastAPI 0.136.3、Uvicorn 0.54.0、httpx 0.29.0 | vLLM 进程 PYTHONPATH 指向另一源码树 HEAD 0cb2de498f39976557184f49626a9e4cf8ea4b0a，且有 4 个 tracked 修改，不能仅凭 wheel 版本复现运行环境 |
| 5 进程/容器 | 推理、8000 网关均为宿主机 Python/vLLM 进程；监控为 Docker；另有 RAGFlow 及其数据服务共机。vLLM 各实例 PP=1、DP=1，未观察到独立负载均衡副本 | ASR 是两条不同服务实现，不能当作普通转写的两个等价副本 |
| 6 统一入口 | 8000 为 FastAPI/Uvicorn gateway:app，CPU 进程；按路径路由到本机 chat/embedding/reranker/asr，WebSocket 另走实时 ASR | 磁盘源码及进程对应；未发送请求验证路由、未证明磁盘文件在进程启动后未变化 |
| 7 调度 | E: max sequences=4、tokens=32768、eager；R: sequences=2、tokens=1024、chunked prefill、eager；LLM sequences=32、tokens=8192、TP8；各 vLLM 实例禁用自动 NUMA bind | 参数明细见 gpu-allocation；没有修改任何参数 |
| 8 Tunnel | cloudflared 2026.10.0；systemd active/running、NRestarts=0；配置 protocol=http2、回源 loopback 8000；4 个活跃连接、当前均 LAX | 后续经无交互只读权限取得journal，四槽最近注册均为http2；24h内34条重试、26条成功注册；systemd零重启不等于零重连 |
| 9 监控 | Prometheus 30d retention，实际监听 19090；dcgm/node/vllm 三目标 up；vLLM 历史仅确认 LLM。E/R/实时 ASR 自有 /metrics，普通 ASR /metrics=404 | 8000 缺分段 tracing；普通 ASR 无已确认的 queue/infer metrics；Tunnel 未在现有 Prometheus 查询到历史 |
| 10 瓶颈信号 | 全卡共享；R 累计 queue 均值远高于 inference；LLM 跨 NUMA；swap 已用 7994/8191 MiB，但两次 1 秒 vmstat 增量 si/so=0；无观察到当前 vLLM 抢占 | 无同问分段证据，不宣布根因；显存预分配、CPU 低负载与无抢占不能排除高峰问题 |

## 现有业务负载观察

12:16 左右查询已有 Prometheus 的过去 30 分钟数据：LLM success increase≈1.003（Prometheus 外推值，不是整数请求账单），等待队列最大 0；CPU busy≈0.2645%；DCGM 八卡利用率均值/最大值均报告 0。指标采样可能漏掉短突发，且 E/R 没有历史覆盖，不能据此判定服务器已进入可压测闲时。

同窗 swap-in≈1931.7 页、swap-out=0；不能用累计 swap 占用推断此刻内存颠簸。审查期间 E/R 累计计数自行增加，确认仍有业务流量；本专项没有推理请求。

## 现状路由与实现

| 8000 路径 | 只读源码目的服务 | 备注 |
|---|---|---|
| /v1/embeddings 等别名 | loopback 8004，vLLM pooling | LAST pooling、activation=true |
| /v1/rerank、/v2/rerank、/score 等 | loopback 8005，vLLM pooling | Qwen3 sequence classification，no/yes classifier，原 reranker 模板 |
| /v1/audio/* | loopback 8006，Transformers Qwen3 ASR | 普通文件转写 |
| /v1/realtime WebSocket | loopback 8007，vLLM realtime ASR | 5 秒 segment 配置 |
| 其他路径 | loopback 18000，inkling-2-small | 默认 chat 路由 |

8000 复用一个 httpx AsyncClient，trust_env=False，max_connections=128，timeout=900s/connect=10s，流式读取请求和响应，无此代理代码中的自动重试。长 900s 不能代替专项的单问 deadline；连接池等待需单独测量。普通 ASR 同步 handler 使用 FIFO Queue(maxsize=40)，兼容请求每批最多 2 条，凑批等待 8ms；失败双条批次会逐条回退，可能额外执行计算；不是无重试保证。

## 仍需补证

权重发布 revision/完整制品清单、实际加载源码的可复现构建、Tunnel错误与具体请求归属（24h注册/重试时间线已补充）、GPU 高峰争用、请求级 queue/infer/forward/network 四段。模型配置 SHA-256 已保留于 results/deployment-summary.json；没有读取或 hash 大型权重文件，避免业务磁盘压力。

不导出 env、完整 cmdline、docker inspect、日志全文、主机地址、用户名、GPU UUID、隧道 ID、真实请求。只在服务器端提取白名单字段。系统命令、现有指标 GET 与少量模型日志前部及353行Tunnel日志在服务器内过滤之外未执行远端工作。
