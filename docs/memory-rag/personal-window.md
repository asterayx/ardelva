# P6 个人候选复用与回滚复核

基线为 demo@3317a88。向量索引需要显式选择，新增的正文复用仅在隔离合成 Worker 和测试中选择。两者都保留实时的来源范围、会话排除、模型出站和最终使用复核。

## 事务回滚

SQLite 回滚后，新事务可以再次使用尚未提交的 seq。先在事务内更新甲并检索，回滚后改乙，即使增加第三次写入，也不能根据最大的序号判断甲的旧分值可用。[两个失败样例](results/scale/personal-rollback-before.txt)显示原索引会把第一行列为匹配，当前精算结果为空。另有对话临时改为笔记后回滚的独立范围测试。复现需要在回滚前用同一个索引读到未提交变更，未观察到真实用户越权。

[修复](../../server/src/memory/qwenIndex.ts)为每个增量位置生成 128 位随机标记，与变更处于同一事务。保留最近 512 项及其前一个位置。恢复增量前验证上次读过的位置，标记缺失、不同或日志有缺口时重建或回退。沿用旧的两列变化日志，触发器写入单独表。增量处理抛错时丢弃不完整的实例。首次安装触发器的事务如果被撤销，后续读取重新初始化。代价是额外 SQL 读取和每次变更的一次标记写入及旧项清理。

[修复后的十项测试](results/scale/personal-rollback-after.txt) · [本机 workerd 测量](results/scale/personal-mark-smoke.jsonl) · [含范围与正文复用的十二项测试](results/scale/personal-window-tests.txt)

## 评审与改动

- 在候选检索、向量、正文、词项分数与最终复核边界计时。[初步对照](results/scale/personal-filtered.jsonl)在一千段中每百问共处理 16,084 个候选。直读两批分别有 399/822 和 305/598 毫秒用于读取候选行。对倒排无结果的汉字词跳过正文匹配未显示稳定收益。独立复审指出完整 IDF 分母、个人事实、大小写和子串匹配不能从有限倒排命中推断。未采用该捷径。
- 评审比较了延迟读取、按词记分和按对象保留小批只读行。前两种需要额外证明重排期间占位行和完整正文一致，或证明支持相同的 Unicode 子串语义。选择第三种，保留原评分、候选数目、排序、来源及会话限制。该实验涉及进程内的个人原文，不在普通用户对象中启用。
- [候选窗口](../../server/src/memory/chunkWindow.ts)由单个 MemoryDB 实例持有。按 256 行和估算 512 KiB 两种上限淘汰，超过 15 秒后下一次读即失效。该上限包含 UTF-16 字符和固定元数据预留，不代表准确堆内存。无跨用户共享、磁盘副本或查询结果缓存。同步段内读前读后均查当前标记，变化时全体失效。缺失项一次读取，按数字行号恢复一致顺序。调用者得到独立拷贝，任何带向量读取仍直接查库。撤销后旧行可能留在堆上直至下一次读取或对象回收，不可用于后续召回。
- [同库交错对照](results/scale/personal-window.jsonl)两轮直读分别耗时 457 和 590 毫秒，复用分别为 309 和 424 毫秒。每轮百问，返回给 JS 的 SQL 行数从 32984 降至 17384，含附加检查。所有返回 ID、词法分、向量分和融合分逐项相等。P95 受共享机器影响，两组有重叠。高重复率来自单热夹具，不代表自然资料的缓存命中率。

## 分级复测

[单进程双域](results/scale/window-isolation.jsonl)小库 50 个人各一千段，组织五千段。个人与组织 10 并发 P95 为 67.479 和 163.984 毫秒。个人 50 并发 254.787 毫秒，因此停止，未测该档组织，已清理 51 个对象。[双进程](results/scale/window95-2.jsonl)与[四进程](results/scale/window95-4.jsonl)单独复核个人 50 并发为 182.328 与 190.857 毫秒，均超过 150 毫秒。没有传输或答案检查失败，均清理 50 个个人对象。工作进程、队列和本机回环传输共同影响耗时，不能推断托管多租户延迟。不能用较小的服务内部计时替代客户端数据。

在 server 下运行 Node 24。前两组分别复核正确性和入口耗时。实际容量未达标时负载命令会返回非零。

```sh
node --import tsx --test --test-isolation=none test/mrag-personal-index.test.ts
node --import tsx test/mrag-scale/personal-window.mjs --filtered
node --import tsx test/mrag-scale/personal-window.mjs
node test/mrag-scale/local.mjs isolation
node test/mrag-scale/load-processes.mjs 2
node test/mrag-scale/load-processes.mjs 4
node test/mrag-scale/load-processes-report.mjs ../docs/memory-rag/results/scale/window95-{2,4}.jsonl
```

## 冻结题复核

在 3a391bc 的[千题结果](results/scale/quality-window.json)中，离线复用经摘要验证的 2,600 个真实向量与 1,000 份重排响应。与[原候选](results/scale/quality-replay.json)逐题比较，所有 top 列表顺序、金标、类别、干扰项与部分覆盖字段全部相同，Recall@6 仍为 992/1000，未发现新增漏召。该比较不发送新模型请求，未覆盖生成或持续运行业务，保留原先的 8 项漏召。

```sh
MRAG_TEST_WINDOW=1 MRAG_SHA=$(git rev-parse HEAD) node --import tsx test/mrag-scale-quality/run.mjs --live --qwen-index --replay --reuse-retrieval > /tmp/window.json
node -e 'require("node:assert/strict").deepEqual(require("/tmp/window.json").rows,require("../docs/memory-rag/results/scale/quality-replay.json").rows)'
```
