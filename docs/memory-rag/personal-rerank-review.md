# 个人检索重排复核

## 诊断

冻结千题的 100 题诊断样本中，前六位漏掉 9 条证据。它们的词法排名和送入模型的顺序均在前二，重排原分约 0.969 至 0.982，却排在第 7 至 27 位。近似模板占据前列，单纯增加候选数无法解决这个问题。全套 85 条漏召中另有 1 条未进重排池，语义排名第 11。逐项数据见 [misses.json](results/personal-consensus/misses.json)。其中 lexical 是本次候选内的词法排名，semantic 是对应合成范围内另算的全量向量排名。sent 与 rawRank 分别为送入重排的顺序和分数排名，current 仅记录新前八名中的位置。

仅在个人检索使用 Qwen3-Reranker-4B、启用 Qwen 模板、不含精确标识符且重排最高分在 0.90 至 1 时改变顺序。固定原前三位，从剩余候选中优先保留至多三个不同来源。

- 至多两个来源同时位于混合池和词法前二，词法为正，向量分高于 0.2，重排至少 0.9 且距最高分不超过 0.05。分数并列导致达到该词法分的候选超过两个时跳过。
- 另保留一个向量分唯一最高且高于 0.2 的来源，重排至少 0.2。跨语言或改写可无共享词。
- 保留项按原重排顺序排列，剩余项依原顺序填充。保留原分用于下游阈值判断，输出分数可能不再单调。阈值仅在上述模型和语料验证，不能直接外推至其他模型。

本次只处理已授权、已送入重排的候选，无新增网络请求、扩池、索引或上下文配额。对至多 40 个候选增加常数次扫描。所有请求继续使用原版发送前有效性检查和异步返回后的版本复核。专项用例在重排途中删除目标笔记，断言两次重排均为相同的 40 项，删除后无法返回。未新增并发性能结论。

## 结果

[配对报告](results/personal-consensus/comparison.json) 的 original、consensus、final 分别为原始结果、仅保留双路支持项的中间实验和最终结果。changed 保存相对原始结果变动的前八位，其他题沿用原顺序。中间实验曾使一条跨语言证据从第六退到第七，随后加入独立的语义保留项。改进参考了千题结果，全套属于回归测试，无法作为盲测。未变更金标、语料或共享评测器。

| 指标 | 原始 | 中间实验 | 最终 |
| --- | ---: | ---: | ---: |
| 前六位证据命中数 / 1000 | 915 | 988 | 992 |
| 100 题诊断样本命中数 / 100 | 91 | 100 | 100 |
| 其余 900 题命中数 / 900 | 824 | 888 | 892 |
| 双文档均齐全的题数 / 100 | 56 | 100 | 100 |
| 偏好冲突题证据命中率 | 84% | 100% | 100% |
| 中文问英文资料命中率 | 92% | 91% | 93% |
| 英文改写命中率 | 97% | 97% | 99% |
| nDCG@6 | 0.7984 | 0.8236 | 0.8257 |

最终有 133 题前八位顺序改变，新命中 77 条，原命中的证据在前六位无损失。所有题前三位保持一致，首位命中率仍为 61.67%，前三位证据召回仍为 82%。组织和标识符题前八位逐项一致。剩余 8 条漏召为 7 条中文问英文资料、1 条英文改写。前六位含干扰项的题数仍为 770，100 道无答案题仍都返回候选。该报告不评估拒答、答案和引用。生成必须按新上下文独立评估。

千题逐请求复用真实服务的合成语料向量与 1,000 次重排响应，未新增模型调用。旧 200 题离线前八位与 quality-integrated.json 逐题一致，前六位命中 212/240，48 题检查通过。旧 200 题真实模型仅补测 quality-live-full.json 中个人证据未进前四的 5 题，使用合成语料和 tg.ardelva.ai 的 Qwen3-Embedding-8B 与 Qwen3-Reranker-4B。首次 15 个向量请求、5 个重排请求，随后同请求离线复核。前后顺序一致，四条语义证据随已有语义配额进入池末位并排到首位，时效题仍在第六。对照较新的 quality-live-recheck.json，其他正例的证据已在前三位。本次没有重跑全部 200 题的真实模型生成。

## 离线复验

从集成分支的 server 目录运行。千题依赖原始归档及其脚本。MRAG_SHA 仅用作原始缓存键，代码版本由配对报告的 codeSHA256 标识排序模块。--replay 会阻止未命中的外部请求。--check 复算原始与最终结果并核对存档，中间实验只作为历史记录保留。

```sh
node --import tsx --test --test-concurrency=1 test/mrag-*.test.ts test/mrag-personal-audit/consensus.test.ts
node node_modules/typescript/bin/tsc --noEmit
node --import tsx test/mrag-eval/run.ts --check
node --import tsx test/mrag-quality/run.mjs >/tmp/old200.json
node --import tsx test/mrag-personal-audit/legacy.mjs >/tmp/legacy.json
baseline=../docs/memory-rag/results/scale-quality-live.json
export MRAG_SHA=$(node --import tsx test/mrag-scale-quality/archive.mjs)
node --import tsx test/mrag-scale-quality/run.mjs --live --replay >/tmp/reordered.json
node --import tsx test/mrag-personal-audit/trace.mjs "$baseline" >/tmp/misses.json
cmp /tmp/misses.json ../docs/memory-rag/results/personal-consensus/misses.json
node --import tsx test/mrag-personal-audit/report.mjs --check "$baseline" /tmp/reordered.json /tmp/legacy.json /tmp/old200.json
```

[旧题归档](results/personal-consensus/legacy.json.gz) 以完整请求摘要索引，仅保留模型实际使用的前 1,024 维 float32 和重排分数。legacy.mjs 默认仅从该文件读取。显式 --live 才允许补齐隔离目录下缺失的合成请求，--pack 从本地缓存创建归档，拒绝覆盖。report.mjs 建档时依次接收千题原始、中间实验、最终、旧题补测前后和旧 200 题离线结果六个文件。
