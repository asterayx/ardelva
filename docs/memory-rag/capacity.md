# P6 容量与双部署验证

2026-12-14 · [设计合同](implementation.md) · [合成夹具和运行器](../../server/test/mrag-capacity/) · [分轮数据](results/capacity/)

**本轮容量验收未通过。** 5 万段个人库的内存常驻问题明显改善，但一般查询的全维扫描、并发排队和组织语义覆盖仍需处理。没有托管 Cloudflare、标准 8 vCPU 自托管机或 24 小时稳定性实测。不能根据本报告承诺 50 人性能。

## 方法与边界

Linux 共享机器，cgroup 配额 4 CPU、16 GiB，Node 24.22.3、SQLite 3.54.1。运行时可能存在其他编译、测试和 I/O。同一测试进程使用一个同步 SQLite 数据库，按 1/10/50 同时入队，完成时延从整批起点计到每个请求返回，包含队列等待。这里的 50 表示同库突发请求。没有模拟 50 台客户端、50 个同时热驻的用户对象或真实网络。每档 P50、P95、P99 取最近秩，时间均为毫秒。样本少时 P95 为最大值。

- 个人库用 MemoryDB.insertChunks 构造 3 万笔记、1 万附件、1 万历史对话片段，每段 1,000 字符，直接调用 MemoryService.search。组织库 10 个空间，每个 5 千篇笔记，每篇 11,000 字符，用真实 materialize 分为 10 个重叠片段，调用 candidates、rankPassages。每次都排除 d0，核对候选与结果的房间、文档、修订。稀疏范围只允许目标所在的一个空间。权限输入为合成集合，未计成员解析或真实网络复核。
- 原文来自可重复生成的中文模板，每段带唯一合成编号。默认查编号，`--question` 附加中文条件避免个人纯编号快速路径。1024 维单热向量按序号取模，会产生大量同分和全零前缀。模型名仅用于选择实现，向量由进程内替身提供，未向任何模型发送请求。只看指定 ID 是否在个人前六、组织前八，不适合解释语义质量或量化损失。
- 磁盘 SQLite 使用 16 MiB 页缓存，首次查询在重新打开数据库后计时，initMs 另列，操作系统页缓存未清空。retainedDeltaMiB 为首次查询前后强制 GC 的 JS 堆和 ArrayBuffer 差值，负值代表 GC 波动。peakRssMiB 为进程启动以来的峰值，可能含构造语料的原生分配。deliveredRows 只数交给 JS 的记录，无法推算 SQL 扫描行数或 Cloudflare 账单。数据库字节数只含构造时的表和索引，未包含 R2、备份或完整版本历史。
- 目标为个人热查询 P95 ≤150、个人常驻增量 ≤32 MiB、组织热查询 P95 ≤500、每对象 SQLite 小于 10 GB。超时保护按上一批平均每请求耗时估计下一批，总量超过 maxBatchMs 或 RSS 超过 2 GiB 时跳过。保护只在批次边界生效。跳过、超限、漏召、部分覆盖均记录为未达标。运行器的 `--strict` 使这些失败返回非零，不允许把跳过统计成通过。

## 个人 5 万片段

| 代码与查询 | 首次 | 热 P95 并发 1 | 10 | 50 | 常驻增量 MiB |
|---|---:|---:|---:|---:|---:|
| [原始](results/capacity/personal-baseline.jsonl) c8766b6 | 4860 | 313 | 3606 | 12024 | 311.32 |
| [分页](results/capacity/personal-index.jsonl) 0f010f9 | 2812 | 1631 | 11917 | 保护跳过 | 0.09 |
| [实验性前缀压缩](results/capacity/personal-qwen.jsonl) 0f010f9 | 6361 | 252 | 2207 | 5376 | 25.20 |
| [编号快速路径](results/capacity/personal-id.jsonl) | 63 | 23 | 49 | 183 | 0.10 |
| [中文条件](results/capacity/personal-question.jsonl) | 3770 | 2315 | 18472 | 保护跳过 | 0.28 |
| [中文条件与实验性压缩](results/capacity/personal-question-qwen.jsonl) | 4022 | 92 | 726 | 6288 | 24.09 |

后三行使用集成 6c24901 加 676fd21 的个人检索改动。编号快速路径三轮每档各 100 次，900 次热查询均找回目标。[第二轮](results/capacity/personal-id-2.jsonl)和[第三轮](results/capacity/personal-id-3.jsonl)分别从同一合成库的副本启动，50 同时入队的 P95 为 39、19。首轮包含同一进程的建库过程。三轮负载波动显著，保留最慢一轮。其余每项每档分别为 3/10/50 个样本或因保护跳过。实验性压缩改善热查询，但首次构建仍可能耗尽 4 秒自动召回预算，需限时与增量预热。纯编号成绩不能外推到一般问题。

## 组织 50 万片段

[基线](results/capacity/org-baseline.jsonl)实建数据库 5,779,152,896 字节。全范围首问 46,263，单次热问 43,820，CPU 41,639，交给 JS 500,028 行，保护跳过 10 和 50 并发。查询只用精确编号。旧 SQL 与语义路径均扫描大量记录。

[倒排试制](results/capacity/org-index.jsonl)建成 5,811,007,488 字节，建库约 409 秒。此次探索为 `cbdd019` 上的开发中间状态，词法倒排已启用，向量仍全扫。词法 1/10/50 的热 P95 为 17/128/498，混合单问仍为 32,563。此中间版仅作定位参考，后续版本使用下面的有界查询。当前数据量下若同一 DO 存完整两套原文和索引副本，将超过 10 GB。需按新增派生物的实际大小计算升级余量。

同一合成库的三次有界读取如下。每档一批，热查询只有一条时为实测单次值。初轮将库复制到临时目录，后续轮直接以只读方式打开，均排除准备时间。SQLite 库包含纯笔记。组织语义路径对本轮命中资料的邻段另行打分，独立向量扫描最多 8192 段。起点随机，遇上限时明确标记部分覆盖。

| 条件 | 1 | 10 | 50 | 返回检查 |
|---|---:|---:|---:|---|
| [有界检索初轮](results/capacity/org-bounded.jsonl) 词法 | 131 | 604 | 3040 | 均命中 |
| 同轮混合 | 1757 | 10334 | 保护跳过 | 均命中，覆盖不完整 |
| [单空间授权](results/capacity/org-sparse.jsonl) 词法 / 混合 | 5 / 3172 | 未测 | 未测 | 均命中，混合部分覆盖 |
| [集成 acfcbfa](results/capacity/org-integrated.jsonl) 词法 | 54 | 130 | 1139 | 均命中 |
| 同轮混合 | 2488 | 12793 | 保护跳过 | 均命中，覆盖不完整 |

初轮和单空间授权使用 `6c24901` 加个人编号快速路径，均先于最后一轮集成。稀疏授权下混合首次查询达 22,848，SQL 返回向量条数受限仍可能扫描大量不符合范围的记录。启用倒排也不能确保语义覆盖。建议先按授权空间优化读取计划，并对多分片、尾部文档和纯语义题实测。各轮与其他构建和测试共享机器，不能将波动归因于单个代码改动。

## 50 请求补测和 SQL 方案对照

集成 `acfcbfa`，放宽批次保护、额外设进程超时。每项 50 个同时入队、单库单进程、各一批。两个进程和其他任务共享资源。原始轮次里标出的保护跳过仍保留。

| 问题 | P50 | P95 | P99 | CPU 总毫秒 | 结果 |
|---|---:|---:|---:|---:|---|
| [组织混合，编号](results/capacity/org-burst.jsonl) | 35769 | 60470 | 64647 | 44720 | 50 个命中，全部部分覆盖 |
| [个人，编号加中文](results/capacity/personal-burst-new.jsonl) | 54284 | 90260 | 92508 | 65399 | 50 个命中，未报告降级 |

[一次无效的个人重放](results/capacity/personal-burst.jsonl)发现新旧向量签名不兼容，首问只向 JS 交付 1,277 行，保护跳过后续档位。该次不计成绩。已在重放前检查样本签名及向量长度，确认会拒绝旧库，并按当前签名重新建库。

[实验代码](../../server/test/mrag-capacity/plans.mjs)和[原始记录与查询计划](results/capacity/org-plans.jsonl)在组织合成库上只读运行。两种改法均未写入业务路径。

- **单空间混合查询。** 现有查询从片段 rowid 开始，按序筛掉不可见空间，单空间只占十分之一时需经过大量无关行。试验在该语句中加入 rowid 子查询，利用现有 `space_items_list(space,modified)` 和片段 `(id,part)` 覆盖索引列出可能的 rowid。原查询的空间、删除、修订、时效、文档权限、自动处理授权和排序限制全部保留。固定两个环形起点，交叉执行顺序。第一组耗时从 8,765 降至 2,573，CPU 从 4,554 降至 1,096。第二组跨越行尾，耗时从 7,139 降至 4,626，CPU 从 2,305 降至 2,139。每对的 8,192 个向量及 1 个溢出探针按文档和段序号计算的 SHA-256 一致。两条路径均报告部分覆盖，仍超目标。预选本身需枚举范围内所有候选，跨尾可能执行两次，不建议用于全组织。下一步应按空间实际占比测试 1%、10%、50%、100% 和大量文档拒绝情形，测临时页与读行成本。
- **纯编号词法查询。** 在倒排和文本队列均为空时，精确匹配一个独立编号，先按可见范围与当前版本过滤，再读至多三段。仅当授权结果为同一文档的一至两个重叠段，且复查原文确有该编号，才对这几段调用原词法排序。按正常、试验、试验、正常顺序，每轮连续处理同一序列的 50 个请求，统一从本轮起点计完成时间。全组织 P95 从 599 / 533 降至 121 / 174，单空间从 646 / 912 降至 60 / 59。每轮均命中，另检查了拒绝文档、错误空间和附加条件。这个方案改变候选集合，只适合明确的精确查找。混合查询、附加条件、多份材料、重排、索引未就绪或匹配不唯一都应回到原路径，保留最终权限复核。上线前还需覆盖重名编号、授权变化、历史修订和真实语料。
- **判断。** 可先在现有架构内验证这两处局部改动。单空间混合检索仍未达标，保留语义覆盖和延迟的双重门槛，禁止据此放行 50 用户部署。

复跑时在组织建库命令加 `--keepSnapshot`，将末行的目录名赋给 `SNAPSHOT`。以下进程超时使用 Linux 的 `timeout`。

```bash
timeout 180s node --expose-gc --import tsx test/mrag-capacity/run.mjs --domain org --size 500000 --snapshot "$SNAPSHOT" --levels 50 --maxBatchMs 180000
timeout 240s node --expose-gc --import tsx test/mrag-capacity/run.mjs --domain personal --size 50000 --levels 1,50 --question --maxBatchMs 220000
timeout 150s node --import tsx test/mrag-capacity/plans.mjs "$SNAPSHOT"
```

## 本地 workerd

[工作脚本](../../server/test/mrag-capacity/workerd.mjs)使用 esbuild 临时打包检索模块并注入 Miniflare，两个独立的 SQLite Durable Object，分别加载 1,000 个片段。关闭外部模型调用，计入 dispatchFetch 和响应读取。每档各一批，入队 1/10/50。全部返回目标，无降级。

| 运行 | 个人 P95 1/10/50 | 组织 P95 1/10/50 |
|---|---|---|
| [旧版编号](results/capacity/local-workerd-baseline.jsonl) | 42 / 411 / 609 | 117 / 1331 / 6881 |
| [新版编号](results/capacity/local-workerd-index.jsonl) | 7 / 130 / 154 | 22 / 381 / 3704 |
| [新版带中文条件](results/capacity/local-workerd-question.jsonl) | 128 / 1319 / 6377 | 68 / 784 / 3587 |

## 复现与长期验收

使用仓库锁定依赖，目录 `server/`，本地 workerd 需回环权限。每个 Node 进程独立，默认删除本次合成临时目录。完整组织库建议临时盘可用空间至少 16 GiB。首次建库可能需要数分钟。

```bash
node --expose-gc --import tsx test/mrag-capacity/run.mjs --domain personal --size 50000 --samples 100
node --expose-gc --import tsx test/mrag-capacity/run.mjs --domain personal --size 50000 --question --samples 3
node --expose-gc --import tsx test/mrag-capacity/run.mjs --domain personal --size 50000 --question --experimental --samples 3
node --expose-gc --import tsx test/mrag-capacity/run.mjs --domain org --size 500000 --compareLexical --maxBatchMs 30000
node --expose-gc --import tsx test/mrag-capacity/run.mjs --domain sparse --size 500000 --levels 1 --compareLexical --maxBatchMs 30000
node test/mrag-capacity/workerd.mjs 1000
node test/mrag-capacity/workerd.mjs 1000 --question
```

在相同数据库模式下需要重放时，首次加 `--keepSnapshot`，随后用 `--snapshot` 加末行返回的临时目录名。驱动会验证合成标记、数量及组织索引积压。个人检索使用副本，组织检索只读打开已完整建好的合成库。禁用生产数据和用户凭据。大文件通过夹具生成，提交逐轮汇总，不提交临时 SQLite 文件。

稳定性组件循环示例。每轮含三个并发档，轮间休息一秒。预试已验证短循环与严格失败码。本次没有运行 24 小时。

```bash
node --expose-gc --import tsx test/mrag-capacity/run.mjs --domain personal --size 50000 --question --samples 100 --strict --soak 86400
node --expose-gc --import tsx test/mrag-capacity/run.mjs --domain org --size 500000 --question --samples 100 --strict --soak 86400
```

正式准入还需执行三轮隔离负载、50 用户合计 300 万片段、后台索引与编辑、撤权、重启及 24 小时端到端稳定性，另报模型首字与整轮时延。自托管按 8 vCPU / 16 GiB、正常 CPU ≤70%、内存 ≤75% 记录单核队列和整进程树。托管 Cloudflare 在独立获准测试环境验证单 isolate 各对象叠加峰值、CPU 时间、读写行数、R2 和每千问成本。目标峰值 <96 MiB，平台限制见 [Workers](https://developers.cloudflare.com/workers/platform/limits/) 与 [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/limits/)。本地 Node RSS 和 Miniflare 均无法证明托管上限。
