# 个人稠密向量的静态 SIMD 对照

2026-12-14，代码 `1ef1971`。本机 workerd 使用隔离 SQLite Durable Object 与静态 CompiledWasm 绑定，禁止外部网络。业务入口不安装该模块，默认精算与显式实验开关均维持原状。

## 误差与权限

[组织分片实验](../../server/src/rag/shardSimd.wat)的 int8 查询和码表服务于粗排。直接套用会在个人库的点积上下界之间引入未经计量的误差。这里复用静态装载、按资格分批、清空临时区的做法，并为[个人量化索引](personal-index-scale.md)单独实现 [SIMD 内核](../../server/src/memory/personalSimd.wat)。

1. 仅当实验索引符合签名、维度和范数条件且注入可信模块时，才用 SIMD 计算原有 16 维分组的投影。先过滤来源范围、当前排除的对话、已移除槽位。只把合格的稠密行复制到固定 192 KiB 临时内存，最多 256 条。该内存独立于索引数组预算，不随数据量增长。全程同步，退出时清零，单坐标稀疏行继续精确计算。
2. 每个查询坐标按基数 16384 连续舍入三次，每次保留有符号数字并减去已编码部分。重构的绝对误差至多为 2⁻⁴³，1024 维向量的误差范数至多为 32 × 2⁻⁴³。每组内的整数点积绝对值至多为 16 × 7 × 16401，落在有符号 32 位范围内。逐块使用 Float64 组合三个点积并乘原比例码。
3. 每个还原分量的绝对值至多是原值的两倍。由原向量范数平方不超过 1.001 得还原向量范数小于 2.002。因此额外投影误差小于 8 × 10⁻¹²，纳入原有的 10⁻⁹ 数值余量。每行的残差范数、0.2 门槛、256 名下界、2048 条精算上限和同分顺序均保持不变。仍用 SQLite 中的 Float32 全维向量精算。
4. 未安装或无法实例化时走现有 JS 界限计算。执行抛错或出现非有限分值时丢弃这次筛选，退回全维精算。只允许从构建产物静态注入受信任的内核。仅验证导出函数存在无法证明任意第三方模块的数学行为。

## 实测

[对照脚本](../../server/test/mrag-capacity/personal-simd-workerd.mjs)在同一用户对象上逐问比较穷举、JS 和 SIMD。奇偶题反转运行顺序，计时包括本机请求、查询向量生成、返回和解析。共享 CPU 上未剔除慢问。每次均检查全体返回行号、顺序、精确分和值域外词法候选得分，同时核对 SIMD 处理的行数等于指定范围内的实际条数。另有[边界测试](../../server/test/mrag-personal-simd.test.ts)检查非连续行、禁止复制被过滤数据、擦除临时区、强负坐标、尾维、静态模块不可用及执行异常回退。

- [1000 段冒烟](results/personal-index/simd-smoke.jsonl)的 6 问全部一致。
- [5 万段首轮](results/personal-index/simd-pilot.jsonl)的 20 问全部一致，其中 SIMD 在 17 问快于 JS。穷举、JS、SIMD 的热 P95 依次为 846.95、241.13、136.51 ms。
- [5 万段扩展对照](results/personal-index/simd-100.jsonl)的 100 问全部与穷举结果一致。SIMD 在其中 91 问快于 JS。全量构建和首查为 1518.42 ms，SQLite 文件为 230973440 字节。下表为热问耗时，单位 ms。

| 作用域 | 问数 | 全维穷举 P95 | JS P95 | SIMD P50 | SIMD P95 | SIMD P99 | SIMD 快于 JS |
|---|---:|---:|---:|---:|---:|---:|---:|
| 全部 5 万段 | 50 | 801.85 | 200.45 | 62.35 | 136.25 | 260.04 | 48 |
| 笔记及文档 3 万段 | 25 | 639.12 | 247.61 | 42.45 | 170.27 | 191.44 | 24 |
| 对话排除指定会话后 1 万段 | 25 | 371.62 | 88.07 | 55.12 | 72.07 | 279.08 | 19 |
| 合计 | 100 | 742.71 | 197.23 | 56.51 | 136.25 | 260.04 | 91 |

该实验支持进一步验证静态加速。只测单用户、单请求的向量阶段，合成语料有明确簇结构。热问整体 P95 低于 150 ms，但文档范围 P95 仍高于门槛，且完整检索还要支付词法、取文、权限复核和可选重排成本。不能据此宣称个人检索、真实密集嵌入、托管并发或 24 小时稳定性通过验收。不同用户轮换时仍有缓存淘汰风险。授权稀疏时需要复制较多不连续行，暂不承诺固定加速倍数。

## 复现

在 server 目录执行以下命令。WAT 使用 WABT 1.0.39 的 wat2wasm 编译，已提交的 337 字节文件 SHA-256 为 `cd83c41725db6035bea43eb7a6fa1c31d507324f896a46fb37393be4769b7c8f`。执行测试可直接使用该文件。只有复核编译产物时需要本地 WABT。

```bash
wat2wasm src/memory/personalSimd.wat -o /tmp/verify-personal-simd.wasm
cmp /tmp/verify-personal-simd.wasm src/memory/personalSimd.wasm
node --import tsx --test test/mrag-personal*.test.ts
node_modules/.bin/tsc --noEmit
node test/mrag-capacity/personal-simd-workerd.mjs 1000 6
node test/mrag-capacity/personal-simd-workerd.mjs 50000 20
node test/mrag-capacity/personal-simd-workerd.mjs 50000 100
```
