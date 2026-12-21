# 个人库 5 万段索引试验

2026-12-14。基线 `demo@5f1036e`，首轮实现 `189607e`，多账号缓存调整 `f708632`。承接[容量复审](index-scale-review.md)和 [P6 合同](implementation.md)。

**结论为保留默认精确路径，暂不启用实验索引。** 合成稠密向量的 100 次检索全部与全维参考逐项一致。加入 50 个同时入队请求后，本地个人混合检索 P95 为 703 至 860 ms，超过 150 ms 门槛。合成对照不能替代真实模型认证或线上容量验收。

## 检索与更新

- 只有 `MRAG_QWEN_INDEX=on`、Qwen3-Embedding-8B、1024 维近单位向量才尝试构建。起始规模为 257 至 50000 段，按当前服务签名装入。模型变动、容量溢出或变更日志不连续时重建或回退。默认不开启，停用后无需迁移原文或恢复备份。已建的变更表和触发器仍会记录最近 512 次修改，只含行号和单调序号。
- 个人服务仍独占当前账号的 SQLite，按范围排除来源类型和指定对话后再累计候选。禁用重排且只有完整编号时保留原有直查。其他问句保留词法与语义两路。全文索引流式读取匹配行号，来源过滤仍在截断之前。重排与返回时复核当前正文。评分和使用之间不依赖常驻原文。
- 每 16 个维度共享一个 8 位比例码，每个分量使用 4 位，覆盖全部 1024 维。若仅一个分量非零，则仅存其坐标和原始 Float32 值，点积无损。每个 isolate 为所有账号的索引数值数组合计预留至多 32 MiB，最多同时保留 64 个持有者。超额时释放最久未访问的索引。不同用户不能读取对方的向量。SQLite 始终保留原始向量和正文。
- 以 `v` 表示原向量、`w` 表示按实际存储比例码还原的向量。查询 `q` 满足平方范数在 0.999 至 1.001 之间。柯西–施瓦茨不等式给出点积绝对误差不超过 `1.001 × ||v-w||₂`，另加 `1e-9` 舍入余量。取得分下界第 256 名与既有 0.2 阈值中的较高者作为界限。少于 256 名时沿用 0.2。保留所有上界达到该界限的行，包括同分项。词法候选即使低于此界限也单独计算精确分。精算后按原始点积降序、行号升序截断。无法排除的候选超过 2048 条时直接退回原全维分页，避免不确定项被错误丢弃。非单位或不支持维数的输入也走精确路径。
- 重建按 256 条分页。触发器在来源事务中记录新增、替换、删除、更新和行号移动。后续查询合并相同行号，读取最新行并替换缓存槽位。重置、清空和代次变化均不能恢复旧行。冷启动仍会读全量，同一用户热查仍会在内存扫描所有获准压缩码。这里没有假设 50 个活跃对象分别独占 128 MiB。

## 多账号轮换复查

首轮每个 isolate 仅保留一个持有者，轮换用户会触发反复全量读取。调整后按实际分配的数值数组字节数计费，账号各自维护索引与 SQLite 归属。每个槽位的行号、来源、单坐标和精确数值占 11 字节，增加最多 256 个空闲槽位且总数不超过 5 万。行号超出无符号 32 位范围时回退精算。若出现稠密向量，按需分配整页压缩存储并收取相应配额。50 个 5 万段的单热索引仅数组约需 26.23 MiB，稠密索引仍可能一个就占去约 29 MiB。该限制只约束常驻索引数组，不包括检索临时对象、运行时开销及垃圾回收前的内存峰值。

[独立轮换探针](../../server/test/mrag-capacity/personal-rotation.mjs)使用本地 Miniflare 的 10 个独立个人 SQLite DO。每人使用独立合成编号区间，每问附带常见中文词。逐问轮换用户，走混合检索，校验目标、精确向量分和其他所有命中的所属编号区间，统计向量全量扫描起点。[两次结果](results/personal-index/rotation.jsonl)如下。该实验使用单热向量和模拟嵌入，单次只发送一问，不能证明密集向量或高并发达标。

| 每人段数 | 首轮全读次数 | 首轮 P95 | 热问全读次数 | 100 次热问 P50 / P95 | 错误 |
|---|---|---|---|---|---|
| 1000 | 10 | 71.58 ms | 0 | 12.47 / 33.30 ms | 0 |
| 10000 | 10 | 338.16 ms | 0 | 10.84 / 21.84 ms | 0 |

## 首轮结果与限制

共享 4 CPU 环境，Node v24.22.3、SQLite 3.54.1。无远端服务调用。其他编译、测试与容量任务并行，数据包含排队、垃圾回收和负载波动，未剔除慢样本。

| 用例 | 结果 | 限制 |
|---|---|---|
| [稠密向量对照](results/personal-index/dense.jsonl) | 100 问中精算 Top10 的 1000/1000 条进入最终向量候选。每次最多 256 个结果的 ID、顺序和分数均等于穷举。全维 P50/P95 为 527.39/1570.43 ms，实验路径为 105.22/317.50 ms。 | 128 簇合成向量，50 问以尾部维度为主，25 问排除对话。只测向量阶段。先跑参考再跑实验，共用 SQLite 页缓存。不是自然语言答案质量测量。 |
| 同一对照的读放大和 CPU | 平均每问读取 257.07 个原始向量，精算参考 31800 个。热查平均 CPU 126.22 ms，参考 554.37 ms。修改后热读 395 行，删除后 393 行。 | 排除大对话需另读行号，单问最多向 JS 交付 10314 行。交付行数不能当作云端计费行数。 |
| 冷查与内存 | 稠密冷查 2113.03 ms，强制 GC 后堆和 ArrayBuffer 增量 28.92 MiB，含参考、造数和本机 SQLite 的进程峰值 RSS 237.42 MiB。 | [早期 12 问](results/personal-index/dense-pilot.jsonl)热查 P95 109.81 ms，样本扩大后未保持。没有托管 isolate 峰值实测。 |
| [混合检索](results/personal-index/mixed.jsonl) | 1/10/50 同时入队各做 3 轮，每轮 100 问。P95 范围依次为 24.50–37.59、130.32–232.66、702.90–859.83 ms。共 900 问零漏号、零降级。 | 同一用户对象，单热合成向量，编号加附加问题，走实际 MemoryService.search 与模拟嵌入，关闭重排。不是 50 个独立账号或稠密模型并发结果。GC 后差值可因垃圾回收出现负数。 |
| [本地 workerd](results/personal-index/workerd.jsonl) | 1000 段。新增后可查，修改一条向量后在第 1024 维命中该行，删除后即消失。 | 使用本机 Miniflare 与真实 SQLite DO，禁止外部网络。只验证兼容性。 |

[专项测试](../../server/test/mrag-personal-index.test.ts)覆盖尾部、同分、排除对话、增量更新、复用与移动行号、切换模型与主体、变更溢出、词法独有候选及量化界限无法排除时的整库精算。六项通过。个人记忆、笔记及该专项前五项合计 139 项通过。严格边界、离线评测检查与类型检查通过。

## 重放

在 server 目录执行以下命令。向量对照与混合检索均在临时 SQLite 中运行。混合检索第一次建库输出的 snapshot 名称只在本机有效，再使用该名称执行三轮热测。最后清理自己创建的临时快照。

```bash
node --import tsx --test test/{mrag-memory,mrag-personal,mrag-personal-index,mrag-lifecycle,memory*,notes}.test.ts
node --import tsx test/rag-review/boundaries.mjs --strict
node --import tsx test/mrag-eval/run.ts --check
node_modules/.bin/tsc --noEmit
node --expose-gc --import tsx test/mrag-capacity/personal-index.mjs
node test/mrag-capacity/personal-workerd.mjs
node test/mrag-capacity/personal-rotation.mjs 1000
node test/mrag-capacity/personal-rotation.mjs 10000
node --expose-gc --import tsx test/mrag-capacity/run.mjs --domain personal --size 50000 --experimental --question --samples 10 --keepSnapshot
for round in 1 2 3
do
  node --expose-gc --import tsx test/mrag-capacity/run.mjs --domain personal --size 50000 --experimental --question --samples 100 --snapshot "$SNAPSHOT"
done
```
