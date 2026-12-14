# 千题扩展评测

[冻结前方案](scale-quality-plan.md) · [生成器和金标](../../server/test/mrag-scale-quality/) · [离线冷启动](results/scale-quality-cold.json) · [离线稳定态](results/scale-quality-offline.json) · [真实分层样本](results/scale-quality-sample.json) · [真实千题](results/scale-quality-live.json) · [配对比较](results/scale-quality-comparison.json)

## 验收结论

**千题检索未达门槛。** 稳定态开启模型后，前六证据覆盖率从 50.1% 提高到 91.5%，低于 95% 的目标。双文档齐全率从 46% 提高到 56%，低于 90% 的目标。85 份遗漏证据中有 58 份来自双文档题。把窗口扩大到八条可多覆盖 32 份，仍只有 94.7%。本轮只生成预先指定的 20 个回答，不作全量生成结论。

| 任务 | 离线前六 | 真实模型前六 | 真实模型首位命中 |
| --- | ---: | ---: | ---: |
| 中文问英文证据 | 0/100 | 92/100 | 40% |
| 英文问中文证据 | 0/100 | 100/100 | 74% |
| 中文同义 | 9/100 | 100/100 | 46% |
| 英文同义 | 6/100 | 97/100 | 25% |
| 时间有效性 | 57/100 | 100/100 | 93% |
| 编号大小写 | 100/100 | 100/100 | 100% |
| 记忆与手册冲突 | 93/100 | 84/100 | 37% |
| 跨文档求和 | 136/200 | 142/200 | 45% |
| 组织权限 | 100/100 | 100/100 | 95% |
| 全部正题 | 501/1,000 | 915/1,000 | 61.67% |

活动级配对重采样的 95% 区间为离线 48.3%～51.8%，真实模型 89.9%～93.1%，差值 +39.0～+43.5 个百分点。451 题召回更多来源，35 题召回更少来源。后者全部出现在个人偏好或双文档任务中。建议优先检查同一活动的多份高分资料进入重排后的次序。全部 100 道负题均返回了候选。未发现受限内容进入候选、重排或生成。暖库后的两套检索均无部分覆盖。

真实服务用量为向量 83 批共 2,600 条输入，重排 1,000 次，生成 20 次。第一阶段调用 100 次重排，第二阶段新增 900 次并复用已完成的 100 次及 20 份生成结果。压缩归档保留的是角色与模型配置匹配时的请求结果。后续服务升级可能改变输出。

## 试卷与口径

基于 demo 的 `5f1036e`。方案先在 `47443c0` 登记，试卷及金标在 `9c33c4d` 冻结，随后运行。题库 SHA-256 为 `f3f9d7582d930751852e4fec636c627f2cc4cc99c6c5ee6db9dd33ce3b8e2f39`。本组与旧 200 题及 48 题各自评估，不能混合计算或把不同试卷的分数变动归因于版本变化。

- 交通、艺术、生态、体育、教育、食品、技术、公共服务、科学和手工十个领域。Agent 独立编写 100 组活动的中英文名称及同义描述，再依模板、固定伪随机数和属性表展开。每个活动十题，覆盖两种跨语言方向、两种同语种改写、执行时间、相似编号、记忆与手册冲突、跨文档求和、组织权限、拒答。100 道拒答题中 50 道有材料内指令。
- 生成器自动标注，单 Agent 编制，未经双人独立标注、仲裁或人工双盲。模板和属性重复，个别问法生硬或语义映射不完全等价。仅对指定来源标注，未穷尽所有候选的相关性。各题的来源 ID 与活动名分离。冻结后不依据成绩修改试卷。公开后只宜作回归测试。
- 全库 1,900 个来源。个人域含 1,600 篇短笔记和 100 条个人记忆。组织域含 100 条可见资料，另有未批准、已删除、封闭、其他空间各 25 条。测试只模拟一个用户、一个组织与两个空间，动态撤权和编辑不在本套范围内。
- 900 道正题共需 1,000 份证据。Recall@6 按金标证据微平均。首位只需命中一份必需证据，双文档齐全率要求两份均在前六。对比时按相同试卷、同题号配对，以活动为单位有放回抽样 2,000 次。文中区间取 2.5% 与 97.5% 分位。各原始报告中统一评分器另给按题重采样的区间。两种方法都不能排除模板相关性和自动标注偏差。
- 复用项目的个人检索服务和组织空间、候选及排序代码。本地运行 SQL 测试适配器。每次核对范围、正文、必需权限、来源版本和片段。首轮离线组织检索会分批物化文档，因此保留冷启动独立报告。稳定态先在关闭模型时执行四次同一组织探针，待 `partial` 消失才开始正式计分。冷启动前三次组织检索为部分覆盖，X0009 漏召，冷启动全卷前六覆盖 500/1,000，稳定态为 501/1,000。
- 分层抽样在冻结时固定，每题型每领域取一题，合计 100 题，每个活动出现一次。其中 20 题另做真实生成，每题型、每领域各两题。未按成绩筛题。首轮样本检索前六覆盖 91/100，双文档齐全 6/10，无部分覆盖。全量运行复用相同请求的缓存。20 个生成答案均与原文值或计算结果、拒答文本严格相同。18 道正题均准确引用全部金标，2 道负题仅 1 道满足空引用拒答。X0190 回答「资料不足」却引用了 N1278，按既定规则计失败。该结果无法证明全量生成能力达标。
- 生成只回放本次检索前六条个人笔记或前八条混合、组织资料，提示词和生成响应原文随报告保存。未验证实际对话历史、上下文预算或多轮引用。负题即使取回无关内容也不直接判生成失败。仅在生成时按值、引用集合及实际提供的来源评分。

## 真实服务与存档

模型调用限 `https://tg.ardelva.ai/v1`，仅合成数据。个人资料和个人查询由产品 EmbeddingClient 按每批最多 32 条串行预取，使用 Qwen3-Embedding-8B 的前 1,024 维并归一化，重建和搜索时按完整请求文本回放。组织域只对已授权的全文候选调用重排。双方均用 Qwen3-Reranker-4B，生成用 inkling-2-small。查询最多两题并发。禁止重定向、未知模型接口与含受限标记的正文。脚本不从运行中实例获取数据。

[归档清单](results/scale-quality-archive.json) 记录数据摘要。存档包括 [前 1,024 维原始浮点值](results/scale-quality-f32.gz) 和 [重排序号、分数及生成内容](results/scale-quality-responses.json.gz)。为避免多次计费，同一题库和向量配置下精确匹配输入复用嵌入，重排与生成按运行 SHA、题库及完整请求分别缓存。服务失败后保留已完成的请求，使用相同代码和参数重试。缺失的向量必须先用向量脚本补齐。缓存命中不是新的模型调用，检索耗时不用于部署 SLA 验收。

ANN 实验从上述材料选取全部 1,600 篇个人笔记和 800 条纯笔记问题，排除记忆和组织域。向量脚本输出 `/tmp/mrag-scale-ann.json`，每行含 ID、文本和归一化向量。ANN Top10 真值须以这些向量的精确相似度全量排序计算。阅读理解的语义金标不能代替向量近邻真值。

## 复现

从仓库根目录进入已安装依赖的 `server/`，使用 Node.js 24。以下均不调用外部模型。归档回放的 SHA 只用于定位原请求缓存，不代表当前签出的业务版本。需要严格复现产品路径时应选择报告对应的业务版本。改变产品检索可能导致请求变化，离线回放遇到缺失请求将失败。

```sh
cd server
npm run skills:bundle
node test/mrag-scale-quality/corpus.mjs | diff - test/mrag-scale-quality/frozen.json
node test/mrag-scale-quality/checks.test.mjs
node test/mrag-scale-quality/compare.mjs ../docs/memory-rag/results/scale-quality-{offline,live}.json > /tmp/paired.json
diff /tmp/paired.json ../docs/memory-rag/results/scale-quality-comparison.json
MRAG_SHA=$(git rev-parse HEAD) node --import tsx test/mrag-scale-quality/run.mjs --cold > /tmp/cold.json
MRAG_SHA=$(git rev-parse HEAD) node --import tsx test/mrag-scale-quality/run.mjs > /tmp/offline.json
export MRAG_ARCHIVE_ONLY=1
baseline=$(node --import tsx test/mrag-scale-quality/archive.mjs)
node --import tsx test/mrag-scale-quality/vectors.mjs
MRAG_SHA=$baseline node --import tsx test/mrag-scale-quality/run.mjs --live --generate-sample --replay > /tmp/replay.json
unset MRAG_ARCHIVE_ONLY
```

实际联网命令仅用于明确批准真实模型用量的环境。在同一代码 SHA 下逐行执行。断点续跑时保持题库、服务和代码不变。前两阶段覆盖 1,000 道检索及 20 道生成。最后一行才会继续生成其余 980 道回答，本次未执行这一行。

```sh
export MRAG_SHA=$(git rev-parse HEAD)
node --use-env-proxy --import tsx test/mrag-scale-quality/vectors.mjs --live
node --use-env-proxy --import tsx test/mrag-scale-quality/run.mjs --live --sample --generate-sample > /tmp/sample.json
node --use-env-proxy --import tsx test/mrag-scale-quality/run.mjs --live --generate-sample > /tmp/live.json
node --use-env-proxy --import tsx test/mrag-scale-quality/run.mjs --live --generate-all --strict > /tmp/full.json
```

严格验收要求千题完整真实检索和生成、零降级、整体 Recall@6 ≥95%、编号 Recall@6 ≥99%、双文档齐全率 ≥90%、正题精确引用集合 ≥98%、拒答正确率 ≥95%。权限、出站、索引和证据完整性断言始终启用。样本模式或生成缺失时，`--strict` 返回非零。生成值与引用同时正确率另报。

## 使用第一轮服务结果验证新排序

以下模式直接从仓库中读入已校验的第一轮归档。独立离线复核时原千题的检索结果及 20 份生成判分已逐题复现，ANN 文件 SHA-256 为 `5c705c0e19c9cb2196dc3befc019ea744237c16211b4b69492b03663370e1729`。使用 `--reuse-retrieval` 只复用向量和重排，保留当前代码实际检索流程。嵌入按精确输入、模板、模型配置及编码匹配，重排按原提交、试卷和完整请求体的 SHA-256 匹配，包括候选内容、顺序和数量。缺少请求会失败，无联网补取。先离线检查千题均可回放。

```sh
export MRAG_SHA=$(git rev-parse HEAD)
node --import tsx test/mrag-scale-quality/reuse.test.mjs
node --import tsx test/mrag-scale-quality/run.mjs --live --reuse-retrieval --replay > /tmp/new-rank.json
node test/mrag-scale-quality/compare.mjs ../docs/memory-rag/results/scale-quality-live.json /tmp/new-rank.json > /tmp/new-vs-old.json
```

已获授权后才执行下一行。每次新实验使用实际新提交 SHA，生成请求按新提交、试卷、模型配置、系统提示及完整输入计算摘要，使用独立缓存，不复用第一轮生成。新增报告的 `generationKey` 用于逐题核对。中断可在相同环境、同 SHA 续跑。命令返回非零时检查是否有完整 JSON，区分服务异常与验收门槛失败。另存报告及配对结果，不改动第一批归档。

```sh
node --use-env-proxy --import tsx test/mrag-scale-quality/run.mjs --live --reuse-retrieval --generate-all --strict > /tmp/new-full.json
```
