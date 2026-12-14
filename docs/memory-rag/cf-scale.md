# P6 Cloudflare 分区检索设计与复核

基线为 demo@5f1036e。延续[容量复审](index-scale-review.md)，优先实现企业分区及个人库精算。保留原有 200 题和 48 题门槛，另外冻结新题。任何禁止来源、过期版本、未授权调用、未解释的部分覆盖、停止加压或未完成稳定性验证，均不得判定通过。

## 首批实现约束

- 组织是唯一事实、成员、审核和文档权限权威。每个组织和空间使用独立的内部检索对象。仅发送批准范围内的派生向量和必要定位信息。全文、用户密钥、原问题和其他空间的拒绝名单都不能作为索引内容。模型签名先摘要。每次内部 RPC 绑定对象、版本、主体、请求随机数、过期时刻。外部 HTTP 不得选择分区或直接调用 RPC。
- 每次提交改变来源、模型索引、权限或时间边界时，使旧代无效。分页构建，严格检查连续游标和代次，未完整收到末页不得服务。单空间首版 5 万段上限，超限拒绝使用该分区。暂用整代重建，评估写入成本后再考虑增量。
- 预选前排除禁止文档和已过期条目。分区不返回正文，只返回有界引用和分数，Org 再读权威记录核对版本、许可和时效。查询中撤权要中止，缺分区、签名不匹配和超时不能拼凑结果。冷启动和不支持的部署可走原检索，保留 partial。密集近似算法未通过独立真值复核前仅作对照。保留精确 Float32 路径和编号保护。
- 验收分为真实服务质量、个人和组织安全、目标负载、托管稳定性。合成负载的向量替身只用于单独计量本地检索成本，不能代表真实模型延迟或正确性。第一批先在隔离环境分级试压，达到停机门槛须保留失败样本。绝不对演示资料库批量写入。

## 运行与隔离

在 server 目录用 Node 24 运行 `node test/mrag-scale/local.mjs isolation`。另可指定 pilot 或 full，注意 300 万段的数据库、日志及中间文件可能超出本地磁盘。驱动按 [负载表](scale-load.md) 逐档测试，上一档失败停止后续准备。isolation 专门检查 50 个个人对象和一个共享组织的小库并发，不能代替 full。请求包含编号和中文常见词，个人查询走 MemoryService，组织查询走当前授权、词法候选、分区 RPC、权威库复查和排序。每问检查目标、来源范围、版本、部分覆盖。此测试用单热向量隔离检索开销，排除真实模型、客户端界面、会话与登录。单热索引的 CPU、内存和召回不能代表稠密向量。

仅限 GitHub Actions 的 demo 合并标题包含 `[mrag-scale]` 时，部署无公网入口的 ardelva-demo-mrag。临时对象命名空间和合成嵌入代码与正常服务分开，无用户存储或模型凭证。首次部署前检查服务标识，后续检查用途和绑定。演示域名入口拒绝普通登录态、跨域、错误版本和过期请求。仅接受短时随机凭据，通过标准输入传给无 Cloudflare 环境变量的测量进程。测量请求经新建的服务请求转发，日志仅保留统计。脚本完成或失败时尝试清空合成对象，预置闹钟兜底。入口 15 分钟失效，常规发布移除入口和绑定。托管首轮最高到 pilot，full 在服务端禁止。24 小时验证需早期档位通过后使用独立持续调度和持久化证据，不能把短时票据续期或拼接日志作为替代。

- [缓存修正前](results/scale/local-before.jsonl) 在 10 个个人对象各 1 万段顺序轮换时，100 问全部命中，P95 546.687 ms。单个 isolate 只保留最后一个持有者，轮换导致反复装载向量。
- [按字节限制多持有者后](results/scale/local-isolation.jsonl) 本地 workerd 小库单并发个人 P95 14.259 ms，组织 31.577 ms。个人 10 并发 P95 223.339 ms，零问失败，超过门槛停止，51 个对象已清理。两次的规模不同，不能直接计算加速比。共享机器及本地 workerd 的排队不能代表 Cloudflare 托管表现。

## 第二轮候选

- 个人索引的十人轮换已验证不再每问全读向量。[真实稠密向量对照](personal-index-scale.md)、[个人 SIMD](personal-simd.md)、[分区 SIMD](shard-simd.md)、[房间归属复核](index-authority-review.md)分别计量。实验加速模块仅在合成 Worker 静态加载，先核验实际导出、受限行过滤和已知点积。未给普通业务开启实验开关。
- [第二次词法优化后](results/scale/local-lexical.jsonl)小库个人 10 并发 120.789 ms，组织 252.041 ms。个人 50 并发 637.351 ms，服务内 P95 15 ms。[多进程测量](scale-processes.md)在 2 和 4 个 workerd 中仍未通过。另有 [组织 50 万段控制实验](scale-org-stages.md) 和 [加速模块加载复测](results/scale/local-static.jsonl)。后者小库个人 10 并发 P95 187.797 ms，提前停止。单热语料不会触发稠密向量内核，不据此推算其性能。不同轮次的 CPU 争用、进程调度与模拟网络均有变化。
- 托管客户端改用 HTTP/2，每个问题各自占一个流，计时包含排队和读完整个应答。禁止重定向、重试和报错时输出请求体。新计数记录 SQLite 字节数和每问客户端耗时减去服务内耗时的分位数。服务时间基于 Worker 时钟，执行纯 CPU 任务时可能不前进，不能用来推算计费 CPU。托管测量不改变普通产品传输。
- 从 server 目录用 `node test/mrag-scale/hosted-report.mjs FILE pilot` 检查单次发布的 JSONL，只取每行 MRAG_SCALE 后的 JSON。初版没有模块检查，用末尾参数 v1 标识。缺阶段、缺回收、失败或日志截断均无法放行。小规模成功仅表示指定阶段通过。发布流水线的部署成功和检索性能通过分别记录。
- 首轮基于 [PR #93 的检查](https://github.com/asterayx/ardelva/actions/runs/49335101315)，升级通过，WebKit 在 Web 布局矩阵末尾报告未捕获的本机笔记副本读取错误。保留原浏览器断言，在下一候选运行全量 CI，首次失败版本未发布。

## Demo 首次托管测量

[PR #93 复验](https://github.com/asterayx/ardelva/actions/runs/49338323776)通过后合入 demo@3317a88。[发布运行](https://github.com/asterayx/ardelva/actions/runs/49341611421/job/151855416362)完成两个 Worker 上传，正常站点版本和访问检查通过。[唯一一条测量事件](results/scale/hosted-first.jsonl)显示模块自检阶段中断。没有建库或时延样本，没有记录 HTTP 状态，不能据此认定故障原因。独立复核中未携带票据的 POST 返回 404。复算器按缺失证据拒绝放行。

下一轮在计时前等待 10 秒，HTTP/2 发送明确的内容类型和长度。仅在只读模块自检遇到连接故障、502 或 503 时尝试一次备用 HTTPS 客户端。授权拒绝和模块自检不通过立即停止。首个成功传输固定本轮协议，建库、查询和清理均不重试。MRAG_TRANSPORT 只记录动作、协议和状态，0 表示未获得可用 HTTP 状态。另对分区首次绑定使用命名空间派生 ID 与当前对象 ID 比对，避免依赖远程对象名可见性，后续每次仍校验范围和代次。该改动只影响分区 RPC，不解释此前发生在建库前的中断。

[本地 workerd 自检](results/scale/local-shard-id.jsonl)两类各 10 个热请求通过，撤权生效并清理两个对象。[独立对象测试](results/scale/local-store-id.jsonl)验证两个个人对象和一个共享组织的写入、重建、撤销和恢复，外发次数为 0。该环境未经过托管入口。

## 双 Worker 传输复现

交叉评审结合首轮事件顺序，确认 abi 在分配任何用户和组织对象前执行，无法将该次中断归因于对象绑定或查询。使用[双 Worker 测试](../../server/test/mrag-scale/bridge.mjs)在本机装载实际发布包装入口和合成服务，用 HTTP/2 回环连接驱动服务绑定。只在本机替换随机验证值，拒绝对外访问。[首轮状态](results/scale/bridge94-status.jsonl)显示匿名 404、有效自检 200、外发 0。[原始结果](results/scale/bridge94.jsonl)中小库 22 次查询、撤销恢复和清理通过。回环连接没有外网 TLS、边缘策略和实际跨节点通信。复审还发现首个连接有可能耗尽整个 10 秒握手时限。下一次构建为 HTTP/2 预留最多 4 秒，备用客户端共用剩余总期限。收到 HTTP 200 但 JSON 不合格会记录 200 并停止。

```sh
export GITHUB_SHA=$(git rev-parse HEAD) WRANGLER_SEND_METRICS=false
npm run build && node demo/build.mjs && node demo/scale-release.mjs --dry-run
node test/mrag-scale/bridge.mjs
```

个人检索的回滚处理、独立差分、审查与每用户内存限制详见[候选复用](personal-window.md)。该开关仅在合成 Worker 与测试中使用。

候选 45b654c 完成类型检查、构建与 Wrangler 本地打包。[服务器 862 项](results/scale/server95.txt)和[专项严格检查 47 项](results/scale/strict95.txt)均通过，两个集合有交集。[双 Worker 请求](results/scale/bridge95.jsonl)、[入口检查](results/scale/bridge95-status.jsonl)和[不同测试对象的写入重建](results/scale/store95.jsonl)均通过。两轮基于同一套调用方式，旧版使用当时的构建产物、新版使用同步 PR #94 后的构建产物。

## 托管第二轮与分区驱逐复核

[PR #94 测试](https://github.com/asterayx/ardelva/actions/runs/49347778260)通过后发布 demo@a576dd4。[部署作业](https://github.com/asterayx/ardelva/actions/runs/49351808905/job/151876990485)两次确认版本和登录边界。[HTTP/2 模块自检](results/scale/hosted-a576dd4-status.jsonl)获 200。首轮没有状态记录，不能确定究竟是哪项更新解决了中断。

[逐问日志](results/scale/hosted-a576dd4.jsonl)及[复算](results/scale/hosted-a576dd4-verdict.json)显示小库单用户 10 问个人 P95 97.628 毫秒，组织 151.249 毫秒。50 用户隔离档共 482181120 个 SQLite 字节，完成 51 个对象对数。50 个个人首问全部通过，顺序执行的首问 P95 为 202.573 毫秒。该档在准备完成后约 10.96 秒收到组织首问结果，命中目标，但完整覆盖检查失败。驱动按规定停止，未发出热态并发批次，两档分别回收 2 和 51 个对象。发布 workflow 成功，容量未通过。复核时从 server 运行下式，应返回非零。

```sh
node test/mrag-scale/hosted-report.mjs ../docs/memory-rag/results/scale/hosted-a576dd4.jsonl pilot
```

托管的 cold 标记只反映入口对象。单个分区的内存索引可能早于入口对象被回收，原日志无法区分该情况与其他部分覆盖原因。独立评审指出不可把所有 null 都当冷启动，查询 snapshot 不可用也可能对应半成品、过期、撤权或模型变化。直接调用 progress 探测会改变旧状态。故本轮只允许隔离合成服务申请限额恢复。

- 只有首次绑定到正确对象、无内存状态、请求身份与版本完全吻合时才有冷启动信号。普通检索沿用原方法。合成组织的 SQLite 只保留最近一次所有房间构建成功的代次、模型签名与房间集，不持久化分区原文或第二份向量。
- 仅对冷房间读取当前权威页，每间最多两个 256 行页，十间最多 20 MiB Float32 向量，另计元数据。按房间、模型和代次合并正在执行的同一页。任何权限、主体、时限或代次检查失败均不能返回成功。原查询期限内重新使用原票据做第一次实际搜索，不重试已执行过的搜索。小库以外缺页时保留失败。热态和冷态均保留客户端完整耗时。并发读到半页也保留部分覆盖，不等待未知构建。
- [本机驱逐复现](results/scale/evict95-before.jsonl)在显式回收一个分区、全部十个分区加组织对象后，均出现目标命中且覆盖不全。[新实现](results/scale/evict95-after.jsonl)分别恢复 1 间和 10 间，约 29.5 和 280.8 毫秒，下一问零重建，撤权恢复及对象清理成功。该试验支持驱逐假设，仍需托管复核。[权限与控制测试](results/scale/cold95.txt)覆盖错误主体、陈旧快照、取消、恢复中撤权和不完整构建。

```sh
node test/mrag-scale/evict.mjs --before
node test/mrag-scale/evict.mjs
node --import tsx --test --test-isolation=none test/org-shards.test.ts test/mrag-scale/load.test.mjs
```
