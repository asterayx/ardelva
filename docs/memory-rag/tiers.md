# P6 分级验收

[网关分段复测](gateway-timing.md#线上结果)已完成。正常 10 并发时，向量与重排的上游首字节逐问合计 P95 为 1211 毫秒，500 问功能通过，检索五档超限。

2026-12-14 · [分级合同](scale-load.md) · [旧版原始记录](cf-acceptance.md) · [真实模型方案](tier-quality.md) · [持续负载与扩容评审](tier-soak-review.md)

面向 50 人组织。个人查询按用户分配个人对象，组织查询访问同一组织。小库每域每档 100 问，完整规模每域每档 3 轮各 100 问。两域的压力轮全部完成后，立即分别执行 100 问正常负载恢复。首问、热查询、恢复和撤权分别记录。旧报告采用原门槛，不计入本次达标数。

**2026-12-15 更新，P6 不放行。** [Demo Worker 三种真实模型并发实测](live-tiers.md)第二轮 500/500 问功能通过，五档检索 P95 均超限。[本机入库构建与短测](counts-review.md)完成个人 250 万段和小库两分钟混合测试。此前 [CF 隔离长连接](tier-capacity-results.md)通过小库 50 人及中型库 10 人，使用模拟嵌入。托管 300 万段双域和连续 24 小时尚未完成。

## 本地回环结果

[双 Worker 原始数据](results/tiers/local.jsonl) · [判定](results/tiers/local-verdict.json) · [逐问计时](results/tiers/local-timing.jsonl) · [匿名及连接检查](results/tiers/local-status.jsonl)

| 并发 | 个人 P95 毫秒 | 组织 P95 毫秒 | 上限（个人 / 组织） |
|---|---:|---:|---:|
| 1 | 11.774 | 13.996 | 150 / 500 |
| 10 | 54.387 | 224.562 | 150 / 500 |
| 20 | 162.355 | 265.924 | 300 / 800 |
| 50 | 265.212 | 577.673 | 1000 / 2000 |
| 恢复 10 | 62.500 | 193.899 | 150 / 500 |

初筛之后，个人各 1000 段、组织共 5000 段的小库隔离档完成 1051 问，双域撤权与恢复验证通过。50 个 HTTP/2 会话，51 个对象完成回收，无对外访问。仅本机回环使用明文 HTTP/2，不能代表真实公网或 300 万段部署。验证了新旧发布标识不一致时拒绝访问底层存储。

[小库分区驱逐](results/tiers/evict-smoke-v2.jsonl)和[中型库分区驱逐](results/tiers/evict-pilot-v2.jsonl)使用本机 workerd。中型库 5 万段十区重启恢复耗时 1497.089 毫秒，200 页读完，按原期限逐页复核当前授权与版本。单问最多三路并行。完整档的 50 万段超出该恢复路径能力，必须拒绝不完整结果。[冷恢复测试](results/tiers/recovery-v2.txt)、[严格回归](results/tiers/v2-strict.txt)和[配套测试](results/tiers/v2-tests.txt)分开列出，后者已含冷恢复测试。

## 托管测量约束

同一合并提交重发时，每次为 Demo 和隔离 Worker 分配相同的新运行标识。客户端只在不含凭据的 HEAD 连续三次确认该次发布后发起认证。HEAD 不接触数据，无法查询或建库。入口仍限指定演示域名和版本，短时凭据独立生成，服务端绑定标识也必须匹配。认证失败、查询超时和部分覆盖不重试。真实接口不启用测试开关。

测量记录只保留请求时长、计数和从响应头提取的三个字母边缘地区汇总，不保留请求标识。完整清理后，若运行成功或仅因 P95 停止，另做一组不访问对象的链路对照。对照与最后测量批次并发相同，保留鉴权、连接和服务绑定，返回固定模拟载荷。用于识别传输波动，不从真实时延扣除。任何权限或传输故障不继续发压。

从 server 目录复核，本地构建从 git 提交读取版本。结果保存为事件 JSONL，日志中只提取 MRAG_SCALE 或 MRAG_TRANSPORT 后的 JSON，分别保存。

```sh
export GITHUB_SHA=$(git rev-parse HEAD) WRANGLER_SEND_METRICS=false
npm run build && node demo/build.mjs && node demo/scale-release.mjs --dry-run
node test/mrag-scale/bridge.mjs --isolation
node test/mrag-scale/evict.mjs
node test/mrag-scale/evict.mjs --pilot
npm run test:mrag:strict
node --import tsx --test --test-isolation=none test/mrag-scale/*.test.mjs test/mrag-quality/*.test.mjs test/mrag-scale-quality/*.test.mjs
node test/mrag-scale/hosted-report.mjs ../docs/memory-rag/results/tiers/local.jsonl isolation
node test/mrag-scale/timing-report.mjs ../docs/memory-rag/results/tiers/local.jsonl
```

## 46d8251 的真实模型与短时混合负载

[预登记](tier-quality.md)后在干净提交上各执行一次。合成题仅发送至 Demo 私有模型服务。个人检索启用个人向量索引与候选窗口，尚未使用持久化派生快照。组织题按冻结方案使用许可内词法候选与重排，另做跨成员验证。

| 判定 | 结果 | 原门槛 |
|---|---:|---:|
| 200 题原样答案一致 | 198/200 | 198 |
| 前六包含必需来源 | 240/240 | 240 |
| 正题引用完整 | 180/180 | 180 |
| 无依据时按规范拒答 | 20/20 | 20 |
| 迁移题前六与首位命中 | 48/48、46/48 | 48、46 |

[200 题原始报告](results/tiers/primary-46d8251.json)共调用 190 次嵌入、200 次重排、200 次生成，无断点复用。[48 题原始报告](results/tiers/holdout-46d8251.json)共 51 次嵌入和 48 次重排。[按原要求复核通过](results/tiers/verdict-46d8251.json)。[逐题对比](results/tiers/answer-diff-46d8251.json)有 164 题与基线候选相同，Q051 转为正确，Q053 增加了时间限定语而失分，Q069 仍失分。通过历史计数不表示每题都改善或重复运行一定同分。保留上一版 196/200 的结果。

[10 人同时向组织提问](results/tiers/org-real-46d8251.txt)使用本机隔离 Worker 和相同私有模型。十人各自的模拟标记、单号、余额、有效修订均通过，未观察到隐藏或草案内容出站。首字 P95 为 2667 毫秒，完成为 2826 毫秒。该组含模型推理，未经过托管 Worker 公网入口。

在 server 目录可离线复核评分。最后一条命令使用合成数据并实际调用模型，另行记账。

```sh
D=../docs/memory-rag/results/tiers
node test/mrag-scale/regression.mjs "$D/primary-46d8251.json" "$D/holdout-46d8251.json" --tiered
node test/mrag-scale/answer-diff.mjs "$D/primary-46d8251.json"
NO_PROXY=localhost,127.0.0.1 node --use-env-proxy test/live-rag.mjs --space-memory --cross-review
```

### 两个真实时隙的本机预演

[混合驱动](../../server/test/mrag-scale/mixed.mjs)按每分钟一次调度。首轮重建，次轮写入，每轮按域同时发起前台请求和后台操作，随后撤权再恢复。记录客户端调用区间，可检验请求重叠，不能用此证明服务端同时执行。合成库按结束和故障两种路径回收。

- [单用户](results/tiers/mixed-first.jsonl)完成两个时隙，持续 120.002 秒。[调用记录](results/tiers/mixed-first-status.jsonl)和[复算](results/tiers/mixed-first-verdict.json)仅覆盖初筛规模。
- [50 个小库](results/tiers/mixed-isolation.jsonl)首轮通过，第二个时隙 49 个个人对象报告冷启动。个人 50 并发全部命中，P95 为 1319.369 毫秒，超过突发上限。运行 61.321 秒时停止，没有继续组织第二轮。[请求记录](results/tiers/mixed-isolation-status.jsonl)与[拒绝结果](results/tiers/mixed-isolation-verdict.json)保留。清理 51 个对象。无对外请求。

```sh
node test/mrag-scale/mixed.mjs smoke
node test/mrag-scale/mixed.mjs isolation
node test/mrag-scale/hosted-report.mjs "$D/mixed-first.jsonl" smoke
node test/mrag-scale/hosted-report.mjs "$D/mixed-isolation.jsonl" isolation
```

### 个人对象冷启动实验

根据上述第二分钟的冷启动故障，交叉评审同意仅在本机合成 Worker 对比派生快照。真实服务、Demo 和托管压测默认关闭。新增的 [QwenIndex](../../server/src/memory/qwenIndex.ts) 选项只影响冷初始化，不改变查询、排除范围、词法融合、精算和正文获取。原始权威记录仍在各自对象。无任何跨个人复用。

[快照清单](../../server/src/memory/indexSnapshot.ts)绑定对象、模型签名、持久变更序号、随机见证值、表规模、实际向量槽位、编码版本及顺序页摘要。每页最多 256 行，混合和稠密页保留原有 Float64 残差，单页至多 152320 字节。只有完整扫描的索引可以生成快照。先写页再写清单，摘要仅用于检测意外损坏，不承担授权职能。30 分钟后不再读取旧快照，过期不等于磁盘内容已删除。变更触发器在同一事务清空派生页，撤权、回滚或页校验异常时不能放行失效结果。每小时强制重建前显式清空内存和快照，并要求观察到真实向量全扫。没有写入正文、用户提问或最终回答。

[22 项个人索引对照](results/tiers/cold-index-suite-all.txt)覆盖跨用户、作用域、会话排除、模型切换、稀疏和稠密混合、摘要损坏、断页、回滚和删除。 [57 项严格检查](results/tiers/cold-strict.txt)、[53 项配套检查](results/tiers/cold-tests.txt)、[服务端类型检查和 886 项测试](results/tiers/cold-server.txt)均通过，各组有重叠。

| 每人段数 | 无快照冷查询 ms | 有快照冷查询 ms | 有快照写后冷查询 ms | 有快照撤权探针后冷查询 ms |
|---|---:|---:|---:|---:|
| [1000](results/tiers/evict-personal-1k.jsonl) | 30.683 | 51.426 | 48.443 | 55.663 |
| [10000](results/tiers/evict-personal-10000.jsonl) | 217.903 | 57.628 | 150.922 | 149.793 |
| [50000](results/tiers/evict-personal-50000.jsonl) | 598.479 | 216.839 | 762.726 | 831.582 |

同一查询编号、同一语料的单次观察。1000 段单次测试中快照路径反而更慢。1 万、5 万段观察到向量全扫次数从 1 到 0，写入与撤权后均恢复到 1，重建也执行全扫。未以此估算真实稠密库的收益、费用或总体 P95。

[50 个小库重新演练](results/tiers/mixed-snapshot.jsonl)时，第二分钟仍有 49 个冷启动，个人 50 问仅一次从头扫描向量，P95 为 931.394 毫秒。组织 P95 为 704.466 毫秒。[客户端重叠记录](results/tiers/mixed-snapshot-status.jsonl)与[复核](results/tiers/mixed-snapshot-verdict.json)覆盖 1251 问和两个时隙，共 120.003 秒，0 外发并回收 51 个对象。未对第二分钟的小库改动增加保活。机器状态和调度不同，不能把时延差全归因于快照。不能把这一轮与另一版的模型、托管记录拼为满规模验收。

```sh
node --import tsx --test --test-isolation=none test/mrag-{personal-index,snapshot}.test.ts
for n in 1000 10000 50000; do node test/mrag-scale/personal-evict.mjs "$n"; done
node test/mrag-scale/mixed.mjs isolation --snapshot
node test/mrag-scale/hosted-report.mjs ../docs/memory-rag/results/tiers/mixed-snapshot.jsonl isolation
```

## 首轮 CF 分级实测与传输对照

[PR #99](https://github.com/asterayx/ardelva/pull/99) 的 [CI](https://github.com/asterayx/ardelva/actions/runs/49412133726)通过。核对合并提交 0fe0afa 与 46d8251 的文件树一致。[本机完整执行到 pilot](results/tiers/tiers-through-pilot.jsonl)通过[复算](results/tiers/tiers-through-pilot-verdict.json)。本机中型档 10 人各 1 万段，组织 5 万段，个人、组织 10 并发 P95 为 63.459 和 130.010 毫秒。

[CF 作业 152103104716](https://github.com/asterayx/ardelva/actions/runs/49415254142/job/152103104716)使用 HTTP/2。连续三次确认运行标识，初筛通过，清理两个对象。随后核实 50 个小库和共享组织，首问恢复全部 10 个组织分区。个人、组织单并发 P95 为 93.151、147.025 毫秒。个人 10 并发的 100 问全部命中，P95 为 253.777 毫秒，14 问超过 150 毫秒。按分级合同停止，清理 51 个对象。没有组织 10 并发、高峰、压力或恢复成绩。

[事件](results/tiers/cf-0fe0afa-1.jsonl) · [容量未通过](results/tiers/cf-0fe0afa-1-verdict.json) · [对齐时长](results/tiers/cf-0fe0afa-1-timing.jsonl) · [链路对照](results/tiers/cf-0fe0afa-1-status.jsonl)

14 个超限请求中路由最长 45 毫秒，逐问扣除路由计时仍全部超过 150 毫秒。清理后不接触对象的路径对照 100 问 P95 为 195.145 毫秒，6 问超过 150 毫秒。50 个客户端总共打开 50 个连接，边缘地区计数 MSP 489、PIT 156，含控制流量。不能从汇总推断故障属于某个地区。

### WebSocket 对照设计评审

仅在隔离部署中对比 WSS 长连接。评审发现用户 0 同时参与个人和组织建库及清理，持续运行中还会同时收到写与读。控制操作必须独立，继续使用原 HTTP/2 通道。每用户独立的 WSS 只处理只读查询和路径对照，首问计入握手，不额外预热，不切换协议补测。保持相同版本检查、鉴权、检索代码、问题序列、客户端共同准入、截止时间和分级时延门槛。未开启个人冷启动快照。不同传输的结果分开报告，不能直接推断普通应用已获得同等性能。

入口升级前检查来源、用户槽及短期票据，拒绝带普通登录态或 Origin 的请求。每帧重新核对票据、时限、用户槽、递增序号及绑定版本；每个连接最多一个在途查询，拒绝控制操作。服务端消费完整应答后再次确认版本及时间，禁止将异常详情转发给连接。UTF-8 发帧最多 512 字节，回帧最多 4096 字节。记录 frameMs 表示构建客户端请求至收到整帧，包含新连接握手。与 headersMs 区分，验收使用共同准入至读取校验完成的总时长。

[22 项控制和连接测试](results/tiers/ws-controls.txt)覆盖过期、断连、错序、过大消息和越权拒绝。本地通过明文回环 WebSocket 转发到两个构建的 Worker。[1051 问](results/tiers/ws-local.jsonl)通过[小库复核](results/tiers/ws-local-verdict.json)，[分段耗时](results/tiers/ws-local-timing.jsonl)与[会话回收](results/tiers/ws-local-status.jsonl)分别存档。此处验证帧和绑定，不含公网 TLS。按本页构建步骤完成 dry-run 后执行。

```sh
node test/mrag-scale/bridge.mjs --isolation --socket
node --test --test-isolation=none test/mrag-scale/{router,socket,transport,recovery}.test.mjs
node test/mrag-scale/local.mjs pilot
```
