# P1–P6 集成验收与发布判定

后续托管压测、同版本无退化复核和千题真实生成见[最新验收记录](cf-acceptance.md)。以下为首轮集成记录。

2026-12-14 · [实现 PR #91](https://github.com/asterayx/ardelva/pull/91) · demo@b43f045 → 候选 afcf51f · [设计与验收合同](implementation.md)

**Cloudflare Demo 功能验收已通过，P6 容量与稳定性未获放行。** 小样本检索质量、授权回归、托管功能和目标负载分别判定。所有外发的测试资料和账号均为合成。未向模型发送现有演示资料。

## 托管 Demo 验收

[PR #91](https://github.com/asterayx/ardelva/pull/91) 最终头提交 `7412db6` 的[服务端与浏览器回归](https://github.com/asterayx/ardelva/actions/runs/49321901726)、升级、逻辑和分支检查全部通过。合入 demo 后，[发布工作流](https://github.com/asterayx/ardelva/actions/runs/49325899929)验证了 SSO、只读隔离和企业权限，并发布独立演示 Worker。2026-12-14 15:49 UTC 前后两次发布检查和独立公开健康检查均返回合并提交 `c2476cf`。[脱敏记录](results/p6-hosted-demo.json)包含版本、运行与作业 ID，可与[发布日志](https://github.com/asterayx/ardelva/actions/runs/49325899929/job/151783975341)的 MRAG_DEMO_RESULT 核对。

[一次性账号验收](../../server/demo/mrag-smoke.mjs)先确认新用户、空个人库及三个模型服务的地址。向量检索和重排找到了本次合成记忆，Quick Ask 通过显式证据回答了随机编号。删除后按 ID 复查返回 404。没有加入组织、修改既有 30 个账号或调用生产站。凭据限指定接口和演示版本，生成后六分钟失效，后续常规发布也不附带此次验证摘要。账号元数据和操作日志可能保留。仓库不保存令牌、随机编号或响应正文。

本次托管测试只有一个隔离用户、一条资料，不包含真实聊天自动召回、组织检索、多用户负载或持续运行。自动召回与组织实测的环境和范围分别见下文。容量准入仍按合同单独判断。

## 已实施的边界

| 阶段 | 代码和证据 |
|---|---|
| P1 | [双专题交叉评审](cross-review.md)、[研究](research.md)、[六路复核](implementation.md)。个人事实由个人对象管理，缓存只能由原资料重建，组织事实沿用原 ID 并纳入组织知识授权和审批。 |
| P2 | [个人清空、纠正与失效](../personal-library-action-order.md)。建议绑定目标修订，旧异步任务不复活删除内容。模型发送、重试前复核，组织历史按现行访问资格返回。 |
| P3 | [组织候选与索引](p3-org-index.md)。两域共享词项、编号与排名规则，索引分别存储。个人默认分页扫描，Qwen 前缀量化需显式开启。大组织扫描触顶报告部分覆盖。 |
| P4 | [组织审批、受众和依赖](team-implementation.md)。编辑或恢复需重批，支持有效期、替代和冲突处理。旧 AI 评论无法证明来源时保留原文并隐藏，升级前须评估此可见性变化。 |
| P5 | [最终请求预算](context-implementation.md)覆盖模型窗口、输出预留及工具。可选分栏联查只接受确认后的两个问题，个人本地检索，组织仅接收当前空间子问题，结果不写历史、不交给模型。 |
| P6 | [质量](quality.md)、[容量](capacity.md)、[扩容复审](index-scale-review.md)、[分区授权与合并实验](capacity-partition.md)、[Demo 验收流程](../../server/demo/README.md)。 |

部署时保留 `MRAG_COMPARE` 关闭的默认值。仅在单组织、个人库已同步或由服务端存储的环境中可设为 `on`。组织、用户对象必须使用同一版本。实验性 `MRAG_QWEN_INDEX=on` 只用于受控比较。组织独立向量精算默认最多 8192 段，调大 `ORG_VECTOR_LIMIT` 会增加读取、CPU 和排队成本。禁用可选入口不能替代权限、失效与审批检查。

## 真实模型与逐题复算

在本地运行实际检索代码，联网只访问 `https://tg.ardelva.ai/v1`。个人嵌入 Qwen3-Embedding-8B，重排 Qwen3-Reranker-4B，生成 inkling-2-small。组织题使用授权词法候选加重排。每轮 190 次嵌入请求、200 次重排和 200 次生成，详见各报告 calls。指标分母依次为 240 个必需来源、180 道正题、20 道负题、全部 200 道题。计时仅覆盖检索，网络、并行度与机器负载有波动。

| 环境 | Recall@6 | 引用集合完全一致 | 正确拒答 | 回答完全一致 | 检索 P95 |
|---|---:|---:|---:|---:|---:|
| [词法基线](results/quality-p1.json) | 208/240 | 未生成 | 未生成 | 未生成 | 见原始记录 |
| [集成词法](results/quality-integrated.json) | 212/240 | 未生成 | 未生成 | 未生成 | 见原始记录 |
| [6c24901 真实模型](results/quality-live-full.json) | 236/240 | 175/180 | 20/20 | 192/200 | 3720 ms |
| [738a38a 真实模型复测](results/quality-live-recheck.json) | 240/240 | 180/180 | 20/20 | 198/200 | 3263 ms |

首轮引用 97.22% 未过 98%。融合排序会让弱双通道匹配占满候选池。后续只在有重排时为强向量候选保留最多四分之一名额，精确编号优先，总条数不增加。[联网配对](results/quality-live-paired.json)找回 Q044、Q046、Q057、Q061，无丢失。两轮并行度分别为 3 和 4，模型输出有随机性，不能把所有差异归因于改动。Q051 返回包装说明而金标只要求“泡棉”，Q069 多返回英文冠词，均按原规则判错。20 道负题仍全部返回候选，正确拒答来自生成环节。[离线配对](results/quality-offline-paired.json)提升 1.67 个百分点，仍未达到 95% 目标。不能把纯词法降级视为等价替代。

本轮使用同一冻结集排查问题，复测只能说明回归结果。完整样本由 Agent 合成，缺少双人盲标与仲裁。评测生成固定使用检索证据，未覆盖全部工具或线上历史。另有三项独立实测。

- [独立冻结的 48 道个人笔记题](transfer.md)实际调用嵌入和重排。首位 46/48，前六 48/48，全部指定干扰项也进了前六。两道同义表述题需注意住宅与商铺、播客发布与录制的差别。未测生成或引用，未并入原有 200 题。
- [个人提取与使用](results/p6-memory-live.txt)覆盖九轮输入、更正、虚构和转写纠错。新会话召回苏州，当前消息搬往南京时回答南京。
- [组织十成员](results/p6-org-live.txt)使用隔离 Worker，每个成员独立标记，10/10 核对单号、余额和修订通过。首字 P95 8606 ms，完成 P95 9054 ms。

## 复验与运行范围

从 server 目录使用 Node 24 和锁文件依赖。运行细节见[质量脚本说明](quality.md)。首轮全套含可选 LibreOffice 导出超时，重新以独立 XDG 配置运行通过。第一次自托管启动未生成环境配置，下面给出已验证的完整顺序。自托管验收关闭 Docker 工具沙盒，使用本机临时数据和模拟模型。

```bash
npm run typecheck
XDG_CONFIG_HOME=$(mktemp -d) npm test
npm run test:mrag:strict
node --import tsx test/rag-review/governance.mjs --strict
node --import tsx test/rag-review/boundaries.mjs --strict
node test/rag-index-workerd.mjs
node --test demo/mrag-smoke.test.mjs
node test/auth-e2e.mjs --demo
node test/team-facts-web.mjs
npm run build
GITHUB_SHA=$(git rev-parse HEAD) node demo/build.mjs
node_modules/.bin/wrangler deploy --config dist/demo/wrangler.json --dry-run
node test/mrag-capacity/identities.mjs
SANDBOX=off node selfhost/prepare.mjs
SANDBOX=off npm run test:selfhost
npm run test:deployment
```

以下命令会向获准模型服务发送合成输入，产生用量。测试的 Worker、数据库和登录令牌均在本机隔离。

```bash
npm run test:memory:live
NO_PROXY=localhost,127.0.0.1 node --use-env-proxy test/live-rag.mjs --space-memory --cross-review
NO_PROXY=localhost,127.0.0.1 node --use-env-proxy test/mrag-demo-workerd.mjs --live
MRAG_PARALLEL=4 MRAG_SHA=$(git rev-parse HEAD) node --use-env-proxy --import tsx test/mrag-quality/run.mjs --live --answers --strict
```

- [本地回归摘要](results/p6-regression.txt)记录集成过程中实际执行的套件。最终集成重跑通过 808 项单元测试、类型检查与自托管重启测试。另见[组织治理](results/p6-governance.json)、[修订与删除](results/p6-boundaries.json)、[本地索引](results/p6-index.json)。旧指针计数 1，过滤后无旧正文返回或送重排。
- [本地 Demo 构建实测](results/p6-workerd-live.json)使用一次性模拟用户，写入合成编号，验证嵌入、重排、Quick Ask 和删除。Quick Ask 显式注入经检索验证的证据，不测自动召回。删除后按 ID 返回 404，日志等元数据可能保留。
- [本地 50 个独立对象](results/capacity/local-fifty-users.json)每人一条独有记忆，使用相同问题，模型由本机替身模拟。1/10/50 各一批，61 次检索均仅返回本人条目。50 并发 P95 528 ms。样本太少，不作托管容量依据。
- [大库实测](capacity.md)另测同一对象的队列，个人 5 万段带条件及组织 50 万段混合 50 同时入队 P95 约 90.26 秒和 60.47 秒，组织有部分覆盖。应先解决串行瓶颈，复测授权与覆盖，再验收 50 人共 300 万段的托管成本、持续写入、重建及 24 小时稳定性。尚无标准 8 vCPU/16 GiB 自托管实测，不能给出达标规格。
