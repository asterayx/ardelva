# 个人检索的本机多进程对照

2026-12-14 · 业务与测试基线 `6cba9b3` · [驱动](../../server/test/mrag-scale/load-processes.mjs) · [逐轮证据](results/scale/processes/) · [复算程序](../../server/test/mrag-scale/load-processes-report.mjs)

## 测量范围

本轮只测个人侧的 isolation 档。每个个人对象 1,000 段，50 个对象共 50,000 段。使用现有合成编号、中文条件、单热向量、个人检索实例及访问校验，未重建组织库。固定单个 Node 客户端，在同一台 Linux 4 CPU / 16 GiB 共享机器上分次启动 1、2 或 4 个独立 workerd 进程。用户号对进程数取模决定去向，同一用户的准备、检索和清理始终访问同一个对象。

- 每轮每档 50 问。逐库对数、首次查询后按 1、10、50 同时入队，每档连续完成 50 个不同用户的查询。50 档仅一批，P95 为第 48 个完成时间。超过个人 P95 150 毫秒就停止升级。保留超限轮次，按原流程超限后不再运行撤权探针，清理仍执行。
- 客户端和服务分开计时。总时长从同批共同入队到响应 JSON 解析和校验，包含调用端排队、Miniflare 本机传输、Worker 转发、对象调度、检索和回传。`rpcMs` 从实际调用 dispatchFetch 至读完 JSON。`serviceMs` 来自对象内检索代码，未涵盖进入该代码之前的等待。每问分别用总时长减去其对象内耗时得到 `otherMs`，再计算分位数。这部分混合本机传输、调度及其他开销，不能直接归为网络延迟。不同计时器精度可能产生毫秒级差异。
- 所有进程在本地回环地址运行，禁止对外调用。每次只运行一个配置。每组建库前和测量前检查共享 CPU，持续高占用时退出。每批 5 用户写入前检查临时目录和可用空间，临时文件达到 1.8 GB 或工作内存达到 12 GiB 即停。内存保护用 cgroup 当前使用量减去 inactive_file。workerd RSS 为所有本次子进程的采样和，包含重复共享页，未算客户端，也不代表峰值或独占资源。测量前后 CPU 统计包含首次查询和库存核验，不能当作 50 档单独用量。

## 实测

本机 2、4 进程均通过 10 并发，均未通过 50 并发。单进程复跑受共享负载影响，在 10 档即停止。表中除 RSS 和请求数外均为毫秒。

| 配置 | 客户端 P95 1 / 10 / 50 | 50 档服务内 P95 | 50 档逐问差值 P95 | 50 档 ≤150 毫秒 | 结束时 workerd RSS MiB |
|---|---|---:|---:|---:|---:|
| [联测单进程，仅列个人](results/scale/local-lexical.jsonl) | 23.5 / 120.8 / 637.4 | 15 | 未记 | 1 / 50 | 未记 |
| [单进程探索](results/scale/processes/workerd-1-busy.jsonl) | 57.2 / 366.2 / 停止 | — | — | — | 334.2 |
| [单进程](results/scale/processes/workerd-1.jsonl) | 27.8 / 198.0 / 停止 | — | — | — | 333.9 |
| [两进程，各 25 人](results/scale/processes/workerd-2.jsonl) | 15.6 / 55.5 / 255.1 | 10 | 249.4 | 2 / 50 | 442.2 |
| [四进程，各 12 或 13 人](results/scale/processes/workerd-4.jsonl) | 33.3 / 70.4 / 354.5 | 26 | 338.5 | 7 / 50 | 716.8 |

- 2 进程的服务内耗时累计 322 毫秒，4 进程累计 604 毫秒。两进程测量前一秒共享 CPU 约 0.10 核，四进程约 1.29 核，单进程复测约 2.45 核。不同轮资源争用不一致，每档只有一轮，不能由此推断两进程优于四进程。服务端时钟在 Worker 执行 CPU 工作时也可能停顿。
- 多进程改变返回时间分布。双进程各自最后一个请求在 240.4 / 255.2 毫秒完成。四进程分别在 276.5 / 200.6 / 354.6 / 274.8 毫秒完成。要定位是否为单进程事件循环或调度瓶颈，下一步应在独立机器固定总核数，交错复测相同配置并采集进程级调度等待。不能将这一现象外推到托管 Cloudflare。
- 本轮已执行的个人查询均命中，无超时、部分覆盖或越权。每次均清理 50 个对象，拦截器未发现外部请求。最终三次采样中临时目录最大约 476.3 MB。实验没有测 50 人各 5 万段、共享组织、密集真实向量、模型调用或 24 小时稳定性。

## 证据限制和复现

原始 [单进程联测](results/scale/local-lexical.jsonl) 包含组织查询和先行的 smoke 档，提供排查背景。另保留了[共享机器繁忙时的探索](results/scale/processes/workerd-1-busy.jsonl)，在 10 档即触发时延保护。该探索使用工具默认临时路径，scratchBytes 的 0 表示没有采到实际文件大小。该轮建库时另查到约 426 MiB。最终脚本改用显式独立的临时路径，核验实际对象数量并在测量前再次检查 CPU。

从 server 目录使用锁定依赖和 Node 24，在能访问本机回环与 Linux 进程资源信息的环境中逐条运行。出现性能失败时运行器保留记录，清理并以非零退出。需独立查看每次的 end 和 cleanup。复算程序检验原始序号、每个对象去向、逐问配对与门槛结果，输出一致不代表通过容量验收。

```bash
node test/mrag-scale/load-processes.mjs 1 > /tmp/mrag-one.jsonl
node test/mrag-scale/load-processes.mjs 2 > /tmp/mrag-two.jsonl
node test/mrag-scale/load-processes.mjs 4 > /tmp/mrag-four.jsonl
node test/mrag-scale/load-processes-report.mjs /tmp/mrag-one.jsonl /tmp/mrag-two.jsonl /tmp/mrag-four.jsonl
```
