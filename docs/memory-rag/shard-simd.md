# 密集向量的单分区 SIMD 实验

2026-12-14 · 引擎 `607c461` · [标量基线与真值定义](shard-index.md) · [索引](../../server/src/rag/shardIndex.ts) · [Wasm 源码](../../server/src/rag/shardSimd.wat) · [编译产物](../../server/src/rag/shardSimd.wasm)

**5 万行全授权检索的平均进程 CPU 用时降至标量路径的 17.1%，仍未达到 5 ms 级的稳定热查目标。** 真实合成嵌入、随机密集和近重复压力三组的候选质量达到既定门槛。仅建议在影子试验中使用，保留 Float32 原向量和失败时的原路径。不能据此承诺 50 并发下的整链时延。

## 启用边界

1. 本轮保留现有稠密近似候选的影子策略。仅当受信任的入口调用 `installShardSimd(module)` 时，之后新建的 1024 维索引才可启用 SIMD。模块只来自同一构建中的静态导入。不接受 URL、用户或数据库提供的二进制。未注册和其他维度沿用标量算法。已有实例不随全局注册变化。模块不支持时，入口应回到不导入它的上一构建，不能指望在模块静态加载失败后再切换。
2. `accelerated` 标识索引具备 SIMD 密集路径，`exact` 继续独立标识无损稀疏索引。单热、一般稀疏向量保持原始算法。密集数据继续走 4 位编码、近似 Top256 和外部当前 Float32 精算。不得用候选粗分做最终融合，不得将近似命中视作全量精算，授权水位和撤权逻辑均由调用方维护。
3. 每页最多 128 行，先逐行检查可见性。只将通过检查的密集槽位编号提供给 Wasm，内核逐个读取相应的 512 B 编码。空批不调用。禁止在 SIMD 搜索的授权回调里写索引或嵌套执行搜索。授权抛错不返回部分命中，私有查询、槽位表和临时分值在退出时清零。
4. 同一份编码直接放在独立实例的线性内存里。页 0 存查询和临时数组，后续每 64 KiB 容纳 128 条。需要时增长并重新绑定所有视图，最大 392 页。引擎的 `bytes` 在 5 万条密集数据时为 26640112 B，含固定临时页。全单热不分配 Wasm 内存。对有大空洞的混合库，页分配按最高槽位增长，删除只清空内容，整区释放后才能回收。
5. 将每个查询按峰值量化到有符号 8 位并重新单位化。每 32 维的偶、奇坐标分组，以两次 `relaxed_swizzle` 取出行内的 4 位编码。查表索引均在 0 至 15 内。将行权值平移 15 后作为第二操作数，范围为 0 至 30，两项乘积之和绝对值至多 7620，1024 项累加绝对值至多 3901440。末尾扣除 `15 × sum(q)`。这样不会因 x86 中间饱和或字节符号选择产生不同的整数结果。独立整数参考实现逐行比较过正负极值、同分与跨页结果。

## 实验口径

[五项原有单测和三项 SIMD 单测](results/scale/shard-final-tests.txt)全部通过。[本地 Miniflare](results/scale/shard-final-workerd.jsonl) 用静态 CompiledWasm 模块建满 5 万条合成密集数据，检查同分稳定、仅可读尾部 20 行和全部拒绝三种范围，禁止对外网络访问。此项只验证本地 workerd 的兼容性与授权先行，未部署或测量托管延迟。

真值测试沿用同一合成输入、SHA-256、随机种子和 99% 门槛。全授权与 10% 授权分别用独立穷举 Top10 对照 Top256。真实嵌入子集仍为 1600 条合成笔记，10% 下仅剩 160 条。紧簇为这批实测向量及其扰动扩充，不能替代 5 万条独立语义文档。实测合成笔记的全授权 Top8 仍命中 798/800 个金标。以下时间只含授权回调、分区候选评分和截断，不含 Float32 精排、读盘、模型或排队。

| 输入 | 全授权命中 | 10% 授权命中 | 全授权 P50 / P95 ms | 全授权进程 CPU P50 / P95 ms | 10% 授权 P95 ms | 常驻增量 MiB |
|---|---:|---:|---:|---:|---:|---:|
| [随机密集](results/scale/shard-final-dense.jsonl) | 1000/1000 | 1000/1000 | 7.59 / 15.68 | 7.63 / 17.61 | 4.34 | 27.51 |
| [单热回归](results/scale/shard-final-one-hot.jsonl) | 1000/1000 | 1000/1000 | 0.52 / 1.83 | 0.53 / 4.47 | 2.58 | 2.85 |
| [真实合成嵌入](results/scale/shard-final-embeddings.jsonl) | 8000/8000 | 8000/8000 | 0.60 / 2.32 | 0.63 / 2.44 | 0.21 | 1.17 |
| [近重复紧簇](results/scale/shard-final-clusters.jsonl) | 8000/8000 | 8000/8000 | 9.32 / 40.22 | 12.85 / 44.33 | 8.34 | 27.51 |

[独立配对测试](results/scale/shard-final-paired.jsonl)在同一进程建立两个索引，使用相同的 5 万行随机密集输入，按授权范围各预热 20 次。每轮回放相同的 100 题并逐题交替先后顺序，累计 3 轮。只测候选，未在配对进程中穷举。与真值实验的时间分别报告，均受共享环境中其他进程的压力影响。

| 范围 | 标量平均 CPU ms | SIMD 平均 CPU ms | CPU 加速倍数 | 标量 P50 / P95 ms | SIMD P50 / P95 ms |
|---|---:|---:|---:|---:|---:|
| 全授权 | 84.79 | 14.52 | 5.84 | 113.66 / 268.03 | 12.57 / 52.10 |
| 10% 授权 | 14.09 | 4.77 | 2.95 | 15.07 / 40.61 | 4.67 / 10.79 |

共享 CPU 环境下 `process.cpuUsage()` 包含 GC、编译和进程内并行工作，可能高于墙钟时间。保留[首轮随机密集](results/scale/shard-simd-dense.jsonl)、[单热](results/scale/shard-simd-one-hot.jsonl)、[合成嵌入](results/scale/shard-simd-embeddings.jsonl)、[紧簇](results/scale/shard-simd-clusters.jsonl)和[workerd 记录](results/scale/shard-simd-workerd.jsonl)。初版用原查询范数换算近似分值，修订后改为量化查询的实际范数，避免混合稀疏数据时分值偏移。初版 Node 的 `heapUsed + arrayBuffers` 漏算 Wasm 线性内存，禁止使用初版常驻增量做容量计算。修订版使用构建前后 GC 后的 `heapUsed + external` 差值，包含线性内存和类型化数组，仍未包括权威库、宿主、请求峰值及其他共存对象。

## 重放

仓库已包含 295 字节的 Wasm 构建产物，普通构建不需要 WABT。复核源码可在已安装 WABT 1.0.39 的环境从 `server` 目录执行以下命令。

```bash
wat2wasm --enable-relaxed-simd src/rag/shardSimd.wat -o /tmp/verify-shard.wasm
cmp src/rag/shardSimd.wasm /tmp/verify-shard.wasm
```

其余测试从 `server` 目录执行，不向模型服务发送请求。Miniflare 需要本机回环监听。

```bash
node --import tsx test/shard-index.test.ts
node --import tsx test/shard-simd.test.ts
node test/mrag-scale-index/workerd.mjs
node --import tsx test/mrag-scale-index/paired.mjs
node --expose-gc --import tsx test/mrag-scale-index/run.mjs dense --simd
node --expose-gc --import tsx test/mrag-scale-index/run.mjs one-hot --simd
node --import tsx test/mrag-scale-quality/archive.mjs
node --import tsx test/mrag-scale-quality/vectors.mjs
node --expose-gc --import tsx test/mrag-scale-index/run.mjs /tmp/mrag-scale-ann.json --simd
node --expose-gc --import tsx test/mrag-scale-index/run.mjs /tmp/mrag-scale-ann.json --clusters --simd
```
