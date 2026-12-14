# P6 分级验收的准确率复核与预登记

本页在本轮模型请求前登记。分级只改变并发与时延合同。准确率、引用、拒答和资料授权继续按同一冻结题组、旧指令与历史门槛判定。压测中的单热合成向量不作为真实模型准确率证据。

## 历史失分复核

[原基线](results/quality-live-recheck.json) 198/200，[308382b](results/scale/primary-308382b.json) 195/200，[c49984c](results/scale/primary-c49984c.json) 196/200。[相对原基线的逐题差异](results/scale/answer-diff-c49984c.json)包括两个持续失分 Q051、Q069 和下列新增失分。

| 题目 | 首位证据 | 冻结答案 | 308382b | c49984c |
|---|---|---|---|---|
| Q053 | D053 | 第五个工作日 | 课程结束后第五个工作日 | 课程结束后第五个工作日 |
| Q064 | D064 | leash | leash | a leash |

这两个问题各自三版的前六条笔记内容、版本和顺序一致。将[冻结题组](../../server/test/mrag-quality/frozen.json)的日期、问题、前六条证据按运行器的顺序重建，得到以下生成输入键。键为 JSON 数组 `["generation",input]` 的 SHA-256，独立于模型名和系统指令。两次较新的本机断点均可核对键、原始输出及其摘要。旧基线仅能重建输入，不能证明推理服务的内部状态一致。

- Q053 为 `e70946c90b053df83a22898d82d6a752d69b73d4a0776416fe991de0d08afe30`。
- Q064 为 `8e5860a4122d7b8b77b3cf420e516474076bf665bceedc98e808a87c80ca87b9`。

Q064 在相同输入下有两种原始输出。不能归因于漏召，也不能用同义、删去前缀、重复请求后择优或更换系统指令将失分重算成通过。新指令的配对测试仍单列。

## 本轮唯一预登记方案

1. 以经过审查、干净且包含本页的同一个提交执行一次冻结 200 题和一次迁移 48 题。保存两份完整报告和逐题判定。只允许合成测试资料，服务地址仅为 `https://tg.ardelva.ai/v1`，禁用重定向。模型为 Qwen3-Embedding-8B、Qwen3-Reranker-4B 和 inkling-2-small，沿用旧系统指令。迁移题仅验证检索。
2. 两套测试对齐[隔离压测 Worker](../../server/test/mrag-scale/store.mjs)的个人向量索引和候选正文缓存开关。历史两套验收脚本未开启后一个开关。这次实际使用新配置，断点按配置隔离。开关开启并不保证每问命中缓存，96 篇迁移资料也低于 256 行的向量分页阈值。组织题沿用授权词法候选和重排，不能单凭这套测试证明分区检索已通过。
3. 主测并发 2，迁移并发 1。禁止为提分补跑，禁止把中断或缺样判为通过。若传输中断，主测只允许原配置原提交恢复断点，错误和格式不合格的已生成答案同样复用。原始请求次数和缓存次数分别保留。任何未能完成的迁移测试标记中断。
4. 主测要求前六必需来源 240/240、正题完整引用 180/180、严格拒答 20/20、原样精确答案至少 198/200。迁移题要求前六 48/48、首位至少 46/48。任一缺失、部分覆盖、越权或同版校验失败均不得通过。保持千题、撤权、权限与性能检查独立执行。
5. [判定器](../../server/test/mrag-scale/regression.mjs)按原始输出逐问复算。对仅含笔记、记忆和组织正文的题目，还要从冻结语料核对生成输入摘要。含附件的题目保留输入摘要，正文由运行器实际解析并核对来源和版本，离线判定器不从附件 ID 推测解析文本。历史报告按原版本复核，无法用作本轮双开关验收。

从 server 目录操作。下列两条含 `--live` 的命令会产生服务用量。输出文件应在本轮运行前不存在，完成后归档到仓库的结果目录。最后一条判定命令的退出码 1 表示验收未通过。

```sh
export MRAG_SHA=$(git rev-parse HEAD) MRAG_PARALLEL=2
node --use-env-proxy --import tsx test/mrag-quality/run.mjs --live --qwen-index --chunk-window --answers --resume --strict > /tmp/tier-primary.json
node --use-env-proxy --import tsx test/mrag-transfer/run.mjs --live --qwen-index --chunk-window > /tmp/tier-holdout.json
node test/mrag-scale/answer-diff.mjs /tmp/tier-primary.json > /tmp/tier-answer-diff.json
node test/mrag-scale/regression.mjs /tmp/tier-primary.json /tmp/tier-holdout.json --tiered > /tmp/tier-verdict.json
```

离线单测在本轮登记时通过 9 项，覆盖错答断点保留、版本与指令隔离、权限及引用、配置不一致、输入摘要篡改与原门槛。测试使用临时模拟响应，禁止实际发送模型请求。

```sh
node --import tsx --test --test-isolation=none test/mrag-scale/regression.test.mjs test/mrag-quality/{checks,checkpoint}.test.mjs
```
