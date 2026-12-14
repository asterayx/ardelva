# P6 统一复核与托管实测

**P6 未通过。** [4ad7775 同版复核](#4ad7775-同版复核)的个人小库 50 并发 P95 为 244.050 毫秒，旧指令答案 196/200。完整容量与 24 小时均未验证。较早结果保留如下。

这轮只在 Demo 分支通过 PR 验证，全部语料为合成数据。实验参数仅在测量进程启用，未把近似分区或个人热行开关带入普通用户服务。验收仍按[原始范围](implementation.md)、[冻结质量和权限要求](index-scale-review.md)及[负载矩阵](scale-load.md)。构建、质量、数据访问、容量和持续运行各自判定。

## 准确率

[同版本旧题](cf-regression.md)和千题测试使用 308382b。同一批题目上的分数不能相加，相关试验也不是独立盲测。使用 Demo 配置的私有模型，未发送个人或组织真实内容。新指令为生成试验，不表示已改变产品聊天默认行为。

| 检查 | 结果 | 判断 |
|---|---|---|
| 旧指令真实 200 题 | 命中 240/240，正题引用 180/180，拒答 20/20，答案 195/200 | [历史门槛未通过](results/scale/verdict-308382b.json)，比 198 少 3 项 |
| 新指令配对 200 题 | 与原 200 个输入摘要匹配，新生成 200 项，答案 198/200，引用 180/180，拒答 20/20 | [实验达到历史计数](results/scale/paired-grounded-200.json)，未覆盖旧指令的结果 |
| 迁移题 48 题 | 前六命中 48 项，首位 46 项 | [达到历史计数](results/scale/holdout-308382b.json) |
| 扩展千题 | Recall@6 为 992/1000，双文档找齐 100/100，编号及权限各 100/100，正题原始引用集合完全一致 886/900，负题严格拒答 100/100 | [本套门槛通过](results/scale/grounded-full.json)，答对且引用完全正确 986/1000 |
| 个人候选复用 | 追加回滚修复和候选复用后，千题有序候选与对应字段逐行相同 | [无新增检索差异](personal-window.md)，没有重复发送完整千题 |
| 稠密向量 | 1600 篇合成笔记的真实向量，800 问的全维前十命中 8000/8000 | [验证过的集合](results/scale/shard-final-embeddings.jsonl)内达到覆盖目标，未据此开启组织近似检索 |

扩展集复用已核验的 2600 个真实嵌入和 1000 个真实重排响应。生成 980 份新回答和同一输入、指令、模型、提交的 20 份抽样回答合并判分。全部回答原样保存，无错题重选。20 题初次计数异常见[原记录](results/scale/grounded-sample-attempt.txt)。[配对复核](results/scale/grounded-paired.json)未发现检索结果损失。14 个失败中，7 题为中文提问查英文资料，7 题为英文改述。8 题缺少前六范围内的正确证据，6 题虽有正确证据仍未答对。12 个回答是未能回答正题，2 个选了错误证据。拒答率必须与正题表现一起看。

在 server 下复核，不发出模型请求。compare.mjs 验证每题证据、范围、原始输出判分与各组汇总。第二步再核对有序结果和抽样复用，防止只比较总分。

```sh
D=../docs/memory-rag/results/scale
node --import tsx test/mrag-scale-quality/compare.mjs "$D/quality-replay.json" "$D/grounded-full.json"
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const read=n=>JSON.parse(readFileSync("../docs/memory-rag/results/scale/"+n+".json"));
const a=read("grounded-full"),b=read("grounded-sample"),c=read("quality-window");
assert.equal(a.rows.length,1000);
assert.deepEqual(a.failures,[]);
assert.equal(a.generationPolicy,"grounded-v1");
assert.equal(a.sha,b.sha);
assert.equal(a.system,b.system);
assert.deepEqual(a.rows.map(r=>[r.id,r.top]),c.rows.map(r=>[r.id,r.top]));
const reused=b.rows.filter(r=>typeof r.output==="string");
assert.equal(reused.length,20);
for(const r of reused)assert.deepEqual(a.rows.find(x=>x.id===r.id),r);
assert.equal(a.rows.filter(r=>r.judge.both).length,986);
assert.equal(a.rows.filter(r=>r.gold.length&&r.judge.citations).length,886);
assert.equal(a.rows.filter(r=>!r.gold.length&&r.judge.both).length,100);
JS
```

## 复现边界

- 客户端时延包括入队、网络、服务、响应读取和校验。模型质量与检索容量分开，受控单热向量的压测不包含外部大模型调用。Worker 的服务时钟在纯计算期间可能不前进，不能用零毫秒推算计费 CPU。
- 每人 5 万段、共享组织 50 万段的全规模矩阵与连续 24 小时稳定性仍是强制要求。此前档位中断时坚持停压。临时入口不得延长成长期凭据。一次中断不能靠拼接日志补齐。
- [稠密个人向量](personal-simd.md)、[组织分区实验](shard-simd.md)和[单组织串行预算](scale-org-stages.md)各有范围限制。全量测试必须另核对共享内存、存储、读写与费用。8 vCPU 自托管仍缺独立实测环境。

## 安全与代码回归

对 [PR #95](https://github.com/asterayx/ardelva/pull/95) 候选 39a1bc1 使用既有冻结种子重跑。与早期同源数据分别列示，不累加为更多独立样本。组织权威路径使用实际授权逻辑和进程内合成模型，未对外发送权限回放数据。

- [组织权威路径](results/scale/secure95-run.json)在 4 个组织、200 个身份和 32 类场景上运行 100000 次。75000 次正常返回，25000 次因状态变化被拦截，268750 条重排输入未出现禁止来源。复核了历史、跨账号、生成前复查、审计、组织错配和禁止复用。
- [分区测试](results/scale/secure95-shard-boundary.json)核对 100000 次搜索的 2517600 个引用，拒绝 20000 次重放，另通过 800 项异常状态检查。[协调器 19 项](results/scale/secure95-coordinator.json)覆盖逆序回包、缺少分区、无效来源、跨空间及请求期间的权限变化。冷启动实验另见[受控驱逐](cf-scale.md)。
- 本地类型检查和构建通过。[服务器 863 项](results/scale/check95.txt)与[专项 47 项](results/scale/strict-final95.txt)通过，两个测试集合有重叠。打包后执行[双 Worker 自检](results/scale/bridge-final95.jsonl)和[写入、重建及撤权检查](results/scale/store-final95.jsonl)，[出口记录](results/scale/bridge-status-final95.jsonl)显示无外发，匿名请求返回 404。

```sh
node --import tsx test/mrag-scale-secure/coordinator.mjs
node --import tsx test/mrag-scale-secure/shard-boundary.mjs
node --import tsx test/mrag-scale-secure/run.mjs
```

## 托管第三次运行

[PR #95 检查](https://github.com/asterayx/ardelva/actions/runs/49353766762)通过。Demo 合并提交 4746be6 的[发布作业](https://github.com/asterayx/ardelva/actions/runs/49357225654/job/151896442917)两次确认站点版本，独立确认 SSO 和匿名测量入口 404。[握手](results/scale/hosted-4746be6-status.jsonl)使用 HTTP/2。以下取自[原始样本](results/scale/hosted-4746be6.jsonl)及[复算结果](results/scale/hosted-4746be6-verdict.json)。

- 单用户小库个人 P95 101.564 毫秒，组织 191.079 毫秒。小库包含每人 1000 段、组织 5000 段。
- 50 人隔离档，组织首问发现 10 个冷分区，20 个恢复步骤后 10 个全部恢复，首问总耗时 865.881 毫秒。个人和组织各 50 个单并发热问的 P95 为 100.897 和 222.936 毫秒。
- 10 并发个人 50 问 P50 为 79.852 毫秒，P95 为 268.832 毫秒，最大 351.054 毫秒，8 问超过 150 毫秒。全部命中且无越权或部分覆盖。个人对象均未报告冷启动，处理计时均为 0，无法区分客户端传输、边缘网关、对象调度和内部同步计算各自的贡献。
- 依约停止，10 并发组织、50 并发、扩容与稳定性均未计为通过。两个档位分别清理了 2 个和 51 个对象。发布工作流为绿色不等于容量达标。

```sh
node test/mrag-scale/hosted-report.mjs ../docs/memory-rag/results/scale/hosted-4746be6.jsonl pilot
```

## 分段计时与对象调用复审

在第三次运行的五个个人 10 并发批次中，分别有 4、0、3、0、1 次超出 150 毫秒。每档各用户仅查询一次，不能用用户个人队列积压解释所有样本。一次 HTTP/2 连接与现有样本不足以区分 Worker 时钟、调度与链路等待。独立复核不支持据此延长缓存、额外保活、改变顺序或拆散批次。

隔离 Worker 试验用单次对象 RPC 传递同一组受限字段，省去内部 HTTP 请求构造和 JSON 编解码。外部 Demo 入口仍使用原票据和服务绑定。新旧内部调用共同经过对象内的归属、建库进度及撤权检查，控制和清理接口保持不变。未修改普通应用的对象调用。先验证[入口](results/scale/rpc-first.jsonl)、[驱逐](results/scale/rpc-first-recovery.jsonl)和[原 HTTP 适配](results/scale/rpc-first-store.jsonl)，再在 b83ca20 增加每问的索引计数与客户端阶段。

[最终本地逐问记录](results/scale/rpc-local.jsonl)、[时延复算](results/scale/diag96.jsonl)、[匿名与出站](results/scale/rpc-local-status.jsonl)、[分区驱逐](results/scale/evict96.jsonl)、[对象复核](results/scale/store96.jsonl)和[测量单测](results/scale/diag96.txt)均用合成数据。个人和组织小库单并发 P95 分别为 12.773 和 25.544 毫秒，不能替代托管复测。

| 数值 | 含义 |
|---|---|
| samplesMs | 每批共同准入至每问完成的原始客户端时延，仍用于硬门槛 |
| dispatchMs、finishMs、headersMs | 从准入到客户端发起调用、从构造流到本地写出完成、从构造流到收到响应头。后两项共享起点，不能累加 |
| routerMs、objectMs、serviceMs | 分别在 Demo 收到请求至内部结果返回、私有服务调用对象往返、对象内检索周围读取同地时钟。区间嵌套，不能相加或等同 CPU |
| requestedRows、vectorScans | 每问请求从 SQLite 取出的候选正文行号数量，以及发起全维分页的起始次数。只记录计数，包含首次装载，不能直接推断实际计费行数 |
| outsideRouterMs | 同一请求总耗时减去路由层时长，受网络、客户端和计时精度共同影响，不对两个分位数作差 |

从 server 下运行下式。计时复核与完整验收分开，缺失时长不得改用零或外推。

```sh
node test/mrag-scale/timing-report.mjs ../docs/memory-rag/results/scale/rpc-local.jsonl
node --test --test-isolation=none test/mrag-scale/{transport,load,router}.test.mjs
```

增加分段计数后再次运行[服务器测试](results/scale/check96.txt)，864 项全部通过。

## 单次 RPC 的分段复核

[PR #96](https://github.com/asterayx/ardelva/pull/96) 的[服务器、升级和浏览器检查](https://github.com/asterayx/ardelva/actions/runs/49359524856)通过，合入 demo@a46a607。仅隔离测量服务改用单次对象 RPC。容量仍按 150 和 500 毫秒原门槛统计。

[本机 22aaf88 隔离对照](results/scale/local-22aaf88.jsonl)在共享 4 vCPU、16 GiB 下运行。个人 10 并发的 50 问全部命中，未发生全量向量重扫，候选正文请求总计 42 行。客户端 19 问超过 150 毫秒，P95 为 217.037 毫秒，对象调用往返 P95 为 77 毫秒。[容量复核拒绝放行](results/scale/local-22aaf88-verdict.json)，清理了该档的 51 个对象。本机直接调用 Miniflare，缺少真实网络、Demo 网关和 HTTP/2 的耗时记录，不能把两项分位数相减当成网络开销。

```sh
node test/mrag-scale/local.mjs isolation
node test/mrag-scale/hosted-report.mjs ../docs/memory-rag/results/scale/local-22aaf88.jsonl isolation
```

### 托管共享连接

[同版 Demo 作业](https://github.com/asterayx/ardelva/actions/runs/49363224199)每次独立创建临时授权，保留每次失败。表中均为个人热查询端到端时长，单位毫秒。每行原始记录旁另存同前缀的传输状态、分段报告和容量判定。握手失败没有测量值。

| 作业 | 结果 | 样本 | P50 | P95 | 超限 |
|---|---|---:|---:|---:|---:|
| [151917846474](results/scale/hosted-a46a607-1.jsonl) | 初筛停止 | 10 | 71.863 | 168.638 | 1 |
| [151919328377](results/scale/hosted-a46a607-2.jsonl) | 初筛停止 | 10 | 95.835 | 171.537 | 1 |
| [151920427718](results/scale/hosted-a46a607-3-status.jsonl) | ABI 返回 404，未建库 | 0 | — | — | — |
| [151921544722](results/scale/hosted-a46a607-4.jsonl) | 50 个小库，10 并发停止 | 50 | 61.920 | 317.778 | 4 |

第四次的初筛个人、组织 P95 为 100.221 和 157.070 毫秒。50 个各 1000 段的个人库和 5000 段的组织库均通过库存核对。首次组织查询恢复全部 10 个分区，用时 512.170 毫秒。单并发个人、组织 P95 分别为 73.986 和 134.292 毫秒。10 并发个人 50 问均命中，无部分覆盖或越权，最长 524.416 毫秒。下列四个慢请求均只读一行候选，未重新扫描向量。该档发起调度小于 0.5 毫秒，本地流写完小于 1 毫秒。

| 批内序号（从 0 起） | 端到端 | Demo 路由 | 对象调用 | 端到端减路由 |
|---:|---:|---:|---:|---:|
| 6 | 317.778 | 39 | 32 | 278.778 |
| 9 | 318.192 | 37 | 29 | 281.192 |
| 29 | 524.416 | 265 | 30 | 259.416 |
| 34 | 310.555 | 32 | 27 | 278.555 |

即使扣除整段路由计时，这四次仍分别超过 150 毫秒。该残差包含客户端、网络、边缘调度及跨计时环境的误差，无法将其归因于某一网络设备或 Cloudflare 组件。[计时明细](results/scale/hosted-a46a607-4-timing.jsonl)与[验收拒绝记录](results/scale/hosted-a46a607-4-verdict.json)分开保存。两档各清理 2 和 51 个对象，未继续组织 10 并发和双域 50 并发。

### 独立连接对照方法

为检验共享 HTTP/2 会话的影响，托管测量客户端为每个模拟用户保留一个连接槽，两个域按同一用户复用，握手使用第 0 槽。按需连接，最多 50 槽。会话关闭后的下一次请求可能重建连接，因此分别报告槽数和累计打开数。独立模式下不切换到共享 HTTP 池。保留原共享模式供回归。没有增加预热、重试或跨批次平滑。口令校验、查询、权限、时限和停止规则均不变。不同作业可能位于不同地点，只能用于诊断，不能仅凭一次跨作业差异推断因果关系。

从 server 目录构建后运行。脚本返回非零时保留输出，复核具体停止位置。

```sh
export GITHUB_SHA=$(git rev-parse HEAD)
npm run build
node demo/build.mjs
node demo/scale-release.mjs --dry-run
node test/mrag-scale/bridge.mjs --isolation > /tmp/bridge.jsonl
node test/mrag-scale/hosted-report.mjs /tmp/bridge.jsonl isolation
```

[21 项专项测试](results/scale/independent-tests.txt)通过。[本机双 Worker 回环](results/scale/independent-local.jsonl)使用明文 HTTP/2 连接至本机，保留 Demo 路由和服务绑定。[确认](results/scale/independent-local-status.jsonl)打开并回收 50 个连接，匿名访问 404，对外请求为 0。50 库单并发个人、组织 P95 为 14.973、20.749 毫秒。个人 10 并发 50 问全部命中，P95 为 158.854 毫秒，[判定未通过](results/scale/independent-local-verdict.json)。51 个对象清理完毕。这一结果也说明本地共享主机存在自身的排队或计算开销。

## 4ad7775 同版复核

[PR #97](https://github.com/asterayx/ardelva/pull/97) 的头提交 c49984c 与 Demo 合并提交 4ad7775 树内容相同。保留[上一版测量](#托管共享连接)的全部四次记录。此次只调整压测客户端，检索和模型程序沿用上一版。

### 准确率与权限

用 Demo 私有端点对[冻结 200 题](results/scale/primary-c49984c.json)和[独立 48 题](results/scale/holdout-c49984c.json)分别实测。只发合成数据。旧指令和历史判分保持原样，启用实验性个人向量索引。200 题的嵌入、重排、生成分别发出 190、200、200 次请求，复用断点各 0 次。迁移题为 51 次嵌入和 48 次重排。

| 核验项 | 实测 | 最低要求 |
|---|---:|---:|
| 前六必需来源 | 240/240 | 240 |
| 正题引用集合完全一致 | 180/180 | 180 |
| 无依据时拒答且不引用 | 20/20 | 20 |
| 答案逐字一致 | **196/200** | **198** |
| 独立题前六和首位 | 48/48、46/48 | 48、46 |

[严格复算未通过](results/scale/verdict-c49984c.json)。[逐题差异](results/scale/answer-diff-c49984c.json)显示相对 738a38a，172 题的有序候选一致。Q051、Q069 在两版均失分。新增失分的 Q053 在“第五个工作日”前加上“课程结束后”，Q064 在 leash 前加上 a。两题有序候选与历史相同。没有改金标、去冠词、只取最佳一轮或用新指令成绩覆盖旧指令。不能从单轮差异推断检索改动导致模型输出波动，也未能证明无退化。

[严格回归](results/scale/strict-c49984c.txt) 47 项、[压测及评测相关测试](results/scale/suite-c49984c.txt) 37 项通过。GitHub 首次在[账号切换等待网络空闲](https://github.com/asterayx/ardelva/actions/runs/49366115273/job/151926110151)时超时，第二次在[本机文件夹首次创建目录](https://github.com/asterayx/ardelva/actions/runs/49366115273/job/151938266831)时收到未登录。工作区默认浏览器未安装，指定系统 Chromium 后[本机账号切换三次及两种文件夹模式](results/scale/browser-c49984c.txt)均通过。同一提交[第三次完整 CI](https://github.com/asterayx/ardelva/actions/runs/49366115273/job/151947808289)通过。未改超时、登录流程或断言，未确认两次间歇故障原因。

从 server 目录离线复算，第一条判定命令返回 1。浏览器测试使用回环服务和假模型。

```sh
D=../docs/memory-rag/results/scale
node test/mrag-scale/regression.mjs "$D/primary-c49984c.json" "$D/holdout-c49984c.json"
node test/mrag-scale/answer-diff.mjs "$D/primary-c49984c.json"
npm run test:mrag:strict
node --import tsx --test --test-isolation=none test/mrag-scale/*.test.mjs test/mrag-quality/*.test.mjs test/mrag-scale-quality/*.test.mjs
export CHROMIUM_PATH=/usr/bin/chromium
node test/web-session.mjs
node test/local-folder.mjs
node test/local-folder.mjs --sync
```

如需联网复验，先在 c49984c 的干净工作树下核查测试数据与目标服务。以下会产生模型用量。

```sh
export MRAG_SHA=$(git rev-parse HEAD) MRAG_PARALLEL=2
node --use-env-proxy --import tsx test/mrag-quality/run.mjs --live --qwen-index --answers --resume > /tmp/primary.json
node --use-env-proxy --import tsx test/mrag-transfer/run.mjs --live --qwen-index > /tmp/holdout.json
node test/mrag-scale/regression.mjs /tmp/primary.json /tmp/holdout.json
```

### 逐用户独立连接的托管结果

[发布和隔离测试运行](https://github.com/asterayx/ardelva/actions/runs/49375435918)共四个作业，均使用全新的临时授权和隔离运行标识，未拼接样本。Demo 发布成功只代表站点工作流通过。

| 发布作业 | 测量状态 | 回收 |
|---|---|---|
| [151961620256](results/scale/hosted-4ad7775-1.jsonl) | 单用户初筛个人 10 问均命中，P50 为 58.897 毫秒，P95 为 247.793 毫秒。最慢请求路由 17 毫秒，独立多用户阶段未启动 | 2/2 |
| [151963002958](results/scale/hosted-4ad7775-2-status.jsonl) | 正常站点版本检查成功，隔离自检 404，中止 | 没有建库 |
| [151964365292](results/scale/hosted-4ad7775-3-status.jsonl) | 自检成功，建库返回 404，清理期间也收到 404，[中断记录](results/scale/hosted-4ad7775-3.jsonl) | 仅确认 1/2 |
| [151965801637](results/scale/hosted-4ad7775-4.jsonl) | 通过初筛和两个域的 1、10 并发，个人 50 并发 P95 超限 | 2/2、51/51 |

同一提交重发时版本号未变，站点版本检查不能证明所有位置已经切换到新的一次性授权，404 原因未证实。未绕过或重放拒绝的请求。第三个作业未确认的对象可能未接收写入，若已接收，[合成对象](../../server/test/mrag-scale/store.mjs)在首次写入前注册两小时删除闹钟。没有成功删除回执，不能按已清理计。后续部署没有复用该运行标识。需为每次发布增加非敏感的独立版本标识，以及按运行标识记录的回收确认。

第四个作业[连接记录](results/scale/hosted-4ad7775-4-status.jsonl)为 50 槽，累计打开 50 个 HTTP/2 会话。单用户初筛个人和组织热查询 P95 为 92.737、96.217 毫秒。随后核实 50 个个人库各 1000 段、共享组织 5000 段。首次个人请求每个用户各 1 问，P95 为 237.466 毫秒。首次组织请求恢复全部 10 个分区，用时 312.255 毫秒。首次请求单独记录。

| 热查询 | 并发 | 问数 | P50 毫秒 | P95 毫秒 | 最大毫秒 | 超限问数 |
|---|---:|---:|---:|---:|---:|---:|
| 个人 | 1 | 50 | 78.816 | 125.708 | 147.102 | 0 |
| 组织 | 1 | 50 | 125.167 | 231.199 | 368.459 | 0 |
| 个人 | 10 | 50 | 85.821 | 133.950 | 275.530 | 1 |
| 组织 | 10 | 50 | 174.147 | 253.692 | 283.650 | 0 |
| 个人 | 50 | 50 | 86.727 | **244.050** | 278.867 | **10** |

本档 301 问含首次查询，未观察到漏召、越权或部分覆盖。未执行本档末尾的撤权探针。按[原规则](scale-load.md)最近秩法，50 问中第 48 个完成的请求需在 150 毫秒内完成。该批只有 40 个达标。[逐问对齐](results/scale/hosted-4ad7775-4-timing.jsonl)显示发起调度 P95 为 3.582 毫秒，收到响应头 P95 为 240.384 毫秒，Demo 路由 P95 为 44 毫秒，对象调用 P95 为 40 毫秒。没有全量向量重扫。逐个请求减去对应路由时长后，残差 P95 为 223.050 毫秒，有 6 个残差独自超过 150 毫秒。各段计时嵌套，不直接相加。独立连接没有消除长尾，不能由跨作业数据推定连接策略带来固定收益。

[容量判定](results/scale/hosted-4ad7775-4-verdict.json)为未通过。没有运行组织 50 并发、pilot、300 万段完整矩阵和连续 24 小时负载。单热向量负载、真实模型质量、严格权限用例分别核验，不得合并为全链路通过。不要把测量开关带入普通服务。

后续需要从目标用户所在地区的固定压测节点，经同一公网域名，以 1、10、50 并发分别实测带同等鉴权和响应体的空操作及真实查询，并保存各次入口地区、连接重建和清理确认。当前 GitHub 托管作业未固定位置，无法复现目标用户的网络条件。空操作只用于分离传输影响，不能替换完整端到端判定。即使外部时延改善，仍须先通过小档，再核算全量存储、分区、CPU 和费用。现有短时入口限 15 分钟，服务端显式禁止 full。需要独立持久调度、按时隙核验和可审计的自动清理，不能将本次短时授权扩展成长期凭据。自托管环境另行验收。

从 server 目录逐次复算。第一和第四次的容量命令返回 1，中断作业缺少完整日志，不计分。

```sh
for n in 1 4; do
  file=../docs/memory-rag/results/scale/hosted-4ad7775-$n.jsonl
  node test/mrag-scale/timing-report.mjs "$file"
  node test/mrag-scale/hosted-report.mjs "$file" pilot
done
```
