# P6 分级验收

2026-12-14 · [分级合同](scale-load.md) · [旧版原始记录](cf-acceptance.md) · [真实模型方案](tier-quality.md) · [持续负载与扩容评审](tier-soak-review.md)

面向 50 人组织。个人查询按用户分配个人对象，组织查询访问同一组织。小库每域每档 100 问，完整规模每域每档 3 轮各 100 问。两域的压力轮全部完成后，立即分别执行 100 问正常负载恢复。首问、热查询、恢复和撤权分别记录。旧报告采用原门槛，不计入本次达标数。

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
