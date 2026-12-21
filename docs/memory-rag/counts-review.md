# P6 补充实验与持续测量复核

2026-12-15 · [分级原标准](scale-load.md) · [真实模型](live-tiers.md)

## 个人库冷启动

首次加载可能需要两次大读取。向量候选索引的派生快照只减少一条路径。向量补算任务仍在初始化时统计片段总数、当前签名下已有向量的数量和对话段数量。旧查询包含 BLOB 是否为空的判断，大表中需要逐行检查。实验使用 SQLite 局部索引保存已有向量的签名，并独立索引来源。三个计数在同一条 SQL 获取，数据库事务同步维护索引，没有增加记忆写入入口。索引计数查询仍随命中量增长，不能等同于常数时间。

只在本机隔离服务启用。默认配置不建这两个索引，托管及普通应用不启用快照。快照只持有候选派生数据，校验签名、来源对象、变更游标及摘要。第二项实验在入库阶段直接构建快照，强制驱逐对象，不调用用户查询，不缓存答案，首问和后续问题均保持原规则。前台撤权、更新、重建不允许复用旧结果。

以下为工作区断连前的观察。工作区恢复后已取回原始文件，见文末。中断的建库尝试缺少结束记录，完整复测另起一轮。

- 单人 5 万段本机驱逐后，不开启快照时单次约 757 毫秒，开启快照加统计索引约 46 毫秒。开启后数据库占用从 423026688 到 423841792 字节。写入和撤权后的首问均重新全扫一次，分别约 501 和 520 毫秒。单次对照同时变更两项设置，不能分离单项收益。
- 50 人共 250 万段、同样开启两项实验，全部核对容量后第 3 个首问超过 4 秒，记录 4521.119 毫秒。停止升压，已清理 50 个库。之后增加入库建索引并驱逐的独立对照，本机连接中断，未收到结束或清理确认，不能按成功统计。数据均在临时本机命名空间，未使用托管账号。

在仓库根目录运行，使用 Node 24 和 server 依赖。大库要求 Linux cgroup v2，专用临时工作区及充足磁盘，禁止在真实资料目录中做实验。两次大库实验应单独运行。

```sh
(cd server && node test/mrag-scale/personal-evict.mjs 50000 --counts)
node docs/memory-rag/experiments/personal-full.mjs --snapshot --counts
node docs/memory-rag/experiments/personal-full.mjs --snapshot --counts --stage-index
```

## 持续测量交叉评审

原复核可以接受错误的心跳耗时、超过时隙的维护、缺失容量字节数及前台与后台没有交叠的短测。新测量逐项记录进入适配器及退出的相对时间，要求每个时隙每个域至少一条查询确实与写入或重建交叠。该交叠只代表客户端请求在途，不能证明服务端 SQL 执行同时发生。复核对照操作顺序、各问实际时长、时隙、容量与维护上限。历史短测按可还原的批次时段复核，完整 24 小时必须具有逐问记录，不能使用旧归档拼接。

```sh
cd server
node --import tsx --test test/mrag-index-counts.test.ts test/mrag-scale/load.test.mjs test/mrag-scale/hosted-report.test.mjs
```

## 取回原始数据后的复测

断连前记录来自以 2808c5a 为基线的本地实验草稿。[单人驱逐记录](results/live/index-counts-eviction.jsonl)中 423026688 和 423841792 字节分别为开启统计索引后、创建快照前后的值。未开启两项实验时为 415780864 和 415789056 字节。50 人首次尝试的[逐问记录](results/live/counts-full.jsonl)及[失败判定](results/live/counts-full-verdict.json)保留了第三次首问超时。之后的[中断记录](results/live/counts-stage.jsonl)只到 36/50 人建库，缺少逐库清理回执。没有把前两次测量中的数据用于后续通过判断。

### 本机单域容量

从 [086d708](https://github.com/asterayx/ardelva/commit/086d70884666b33b88d2bb226dbd33fae4ffeceb) 新建全部合成库，运行上面的第三条命令。4 个本机 workerd 分别处理 13、13、12、12 个用户，共 250 万段。建库和准备共 504186 毫秒，其中入库后构建索引及驱逐的分批计时共 17413 毫秒。50 个 SQLite 库合计 21197168640 字节。[原始数据](results/live/counts-replay.jsonl) · [独立复核](results/live/counts-replay-verdict.json) · [26 项回归测试](results/live/counts-regression.txt)

| 场景 | 样本数 | P95 毫秒 | 上限毫秒 |
|---|---:|---:|---:|
| 各库首问 | 50 | 175.790 | 单问截止 4000 |
| 基准 1 | 3 × 100 | 31.413 | 150 |
| 正常 10 | 3 × 100 | 86.728 | 150 |
| 高峰 20 | 3 × 100 | 169.498 | 300 |
| 突发 50 | 3 × 100 | 284.191 | 1000 |
| 恢复 10 | 100 | 84.077 | 150 |

三轮取各轮 P95 的最大值。共 1350 问，撤权检查通过，清理 50/50，零出站。入库构建后强制驱逐，正式首问前的库存核对会重新访问对象，查询时确认的冷启动次数为零。此项只支持本地单域、合成单热向量、指定准备方式下的结论。驱逐后首次业务请求的成本仍需单测。前后轮次之间工作区曾中断，不能将所有差异唯一归因于某个索引。

### 本机混合短测

在 server 目录分别运行以下命令。测试仅使用隔离小库，每个个人库 1000 段，组织 5000 段。先做 smoke，随后完成分级与恢复、撤权，再运行两个各一分钟的时隙，按原规则遇到失败停压。每个时隙的每个域各 50 问。时间单位为毫秒。

```sh
node test/mrag-scale/mixed.mjs isolation --snapshot
node ../docs/memory-rag/experiments/mixed-indexed.mjs isolation --snapshot
```

| 实验 | 第一分钟个人 / 组织 P95 | 第二分钟个人 / 组织 P95 | 结果 |
|---|---:|---:|---|
| [快照](results/live/dispatch-mixed.jsonl) | 248.759 / 572.566 | 1189.430 / 未执行 | [超限停止](results/live/dispatch-mixed-verdict.json)，[在途记录](results/live/dispatch-mixed-status.txt) |
| [快照和统计索引](results/live/dispatch-indexed.jsonl) | 226.134 / 616.860 | 574.579 / 620.295 | [通过两分钟](results/live/dispatch-indexed-verdict.json)，[在途记录](results/live/dispatch-indexed-status.txt) |

两次第二分钟个人域均有 49 次确认冷启动。添加统计索引后，isolation 共 1251 问、持续阶段 120002.083 毫秒，两个域在每个时隙都能验证前台请求与维护请求在途时间交叠。smoke 和 isolation 分别回收 2 和 51 个对象，零出站。该对照没有覆盖托管环境或连续 1440 个时隙，实验索引保持关闭。结合[真实模型并发报告](live-tiers.md)评估，数据层加速无法消除私有模型的调用时间。
