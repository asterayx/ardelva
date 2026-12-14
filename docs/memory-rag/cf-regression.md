# P6 回归复核与故障定位

## WebKit 读取中断

[首次 CI](https://github.com/asterayx/ardelva/actions/runs/49335101315)的 WebKit 布局矩阵在最后一项断言报告笔记读取请求的访问错误。[本机 WebKit](results/scale/webkit-before.txt) 重现该异常，整页跳转到设置后 21 ms 出现页面错误。[仅在 pagehide 时取消读取](results/scale/webkit-pagehide.txt) 已经太迟，记录到同毫秒发生的取消和跳转，未保留该应用改动。[轮询同步状态](results/scale/webkit-poll.txt) 仍会与下一轮后台同步重叠。

[验证脚本](../../server/test/web-matrix.mjs)在强制整页切换前向本人库的实际状态订阅，确认已完成同步、没有待提交项并连续 600 ms 稳定。失败或超时照常报错，保留整页跳转、所有原断言和未捕获错误检查。此修改只协调测试的导航顺序，未修改应用权限、网络或同步逻辑，也不能证明任意导航时在途请求都不会取消。[本机连续两次 WebKit 与一次 Chromium](results/scale/webkit-settled.txt)均通过。临时目录安装 Playwright 配套 WebKit 及其依赖，经动态库检查后运行，未全局安装。已安装浏览器的环境可在 server 下设置 `WEB_SYNC_TRACE=1 WEB_ENGINES=webkit,webkit,chromium` 后运行 `node test/web-matrix.mjs` 复核。

## 真实模型与准确率

- [首次 200 题](results/scale/quality-200.json)和[独立 48 题](results/scale/transfer-48.json)的[严格复算](results/scale/regression-first.json)未通过。200 题必需来源 240/240、正题引用 180/180、回答 197/200、无答案题 19/20。三题时间修饰语或冠词与金标不一致，一题回答资料不足却引用了干扰项。独立题首位 46/48、前六 48/48，但报告缺运行提交，未当成同版合格证据。
- [千题第一次真实检索](scale-quality.md)仅找到 915/1000 个必需来源。个人重排修复只在匹配的服务及阈值下对前三位之后的候选生效。[同载荷回放](results/scale/quality-replay.json)使用候选 2cc5f4c 和显式个人量化开关，复用 2600 个真实嵌入及 1000 个重排结果，未额外联网。[配对结果](results/scale/quality-replay-paired.json)新增 77 个命中，无原有命中丢失，双文档找全 100/100，组织授权 100/100。尚有 8 个来源漏召。公开语料上的调优结果不能代表陌生问题。
- 2026-12-14 16:48 UTC 左右，原授权端点返回 HTTP 530，错误页显示 Cloudflare Tunnel error。[复查记录](results/scale/tunnel.jsonl)仅保留状态。2cc5f4c 的 200 题在打印完成 190 题进度后生成失败，未形成完整文件。独立 48 题建索引失败，均未计入合格。未向其他模型服务转发。
- [千题生成中断记录](results/scale/quality-interrupted.json)逐题保留 194 个生成结果和 806 个待完成标记。断点按模型、系统指令、序列化输入及版本摘要匹配，逐题重算，断网恢复输出与第一次导出逐字节一致。完成部分中 191/194 回答完全一致，173/175 正题引用完全一致，12/19 拒答同时满足无引用。七题给出无依据引用，即使后续负题全部正确，本轮最多 93/100，低于 95% 门槛。不得通过删除引用、修改金标或仅重跑错题来补齐。后续若修改生成指令，应另起版本重新全量评测。这份生成评测使用合成证据和独立指令。

从 server 目录复核。首行命令应失败。第二组直接使用仓库数据，禁止任何模型请求，快照永远不能判为全量通过。联网诊断仅向已授权私有端点发送两条小型合成输入。

```sh
D=../docs/memory-rag/results/scale
node test/mrag-scale/regression.mjs "$D/quality-200.json" "$D/transfer-48.json"
MRAG_SHA=2cc5f4c5f75c1a8a68e20e84691623dad2b2db4b node --import tsx test/mrag-scale-quality/run.mjs --live --qwen-index --reuse-retrieval --generate-all --replay --checkpoints --recover > /tmp/scale-offline.json
cmp /tmp/scale-offline.json "$D/quality-interrupted.json"
node --use-env-proxy --import tsx test/mrag-scale-quality/health.mjs
```

## 第二次中断和新的对照方案

17:06 UTC 服务从 530 恢复 HTTP 200，非流式小探针未读到有效文本。原验收脚本已实际获得新生成回复，到 17:17 前后再次收到同类 530。原 200 题重新从头开始，打印到 20 题后中断，不拼接两次进度。独立的 [48 题复测](results/scale/transfer-resumed.json)正常完成，首位 46/48，前六 48/48，无部分覆盖，检索含模型调用 P95 12.35 秒。模型网络耗时不用于判定本地检索门槛。

[新的断点快照](results/scale/quality-interrupted-second.json)总共 322 条，含之前 194 条，不相加。317 条答案完全一致、284/290 正题引用完全一致、17/32 负题严格拒答，15 条在表示无法回答的同时引用了相关但不能支持答案的资料。离线还原第二组时，在前述恢复命令中增加 `--second`，比较第二份 JSON。200 题支持 `--resume` 按提交、题库、配置和请求全文摘要隔离断点。只保存合成检索数据和原始回答，错误回答仍要复用，HTTP 错误不能复用。报告将实际调用和断点分别记数，不能用于延迟对比。

在新一轮生成开始之前登记独立的 `--grounded` 对照。基线中“没有证据”和“有资料但没有可用答案”易混淆。新指令区分这两种情况与有直接证据的情况，明确拒答的完整输出格式，强调对象、时间和必要证据。使用完全相同的冻结试卷、排序及原始判分，禁止将旧回答中的错误引用删掉后再判分。先以原先选定的 20 道生成样本验证指令，若可行再执行全套。新指令依旧属于生成实验，不能替代真实产品端到端的引用复核。

## 308382b 同版本复核

17:31 UTC 端点恢复 HTTP 200。非流式极小探针未取得有效文本，以下正式请求实际取得原始生成结果。此次仅使用合成问题、证据和本地隔离数据库。目标模型与历史运行相同。

| 检查 | 实测 | 门槛 |
|---|---:|---:|
| 必需来源进入前六 | 240/240 | 240 |
| 正题原始引用完全一致 | 180/180 | 180 |
| 拒答且引用为空 | 20/20 | 20 |
| 完全一致的答案 | 195/200 | 198 |
| 独立题前六与首位 | 48/48 和 46/48 | 48 和 46 |

[原 200 题](results/scale/primary-308382b.json)调用嵌入 191 次、重排 200 次、生成 200 次，未从本轮断点取回结果。与[独立 48 题](results/scale/holdout-308382b.json)做[严格复算](results/scale/verdict-308382b.json)，唯一不合格项为答案完全一致数。旧的通用质量门槛允许通过，历史无退化门槛拒绝。[逐题比较](results/scale/answer-diff-308382b.json)显示 175 题有序候选 ID 相同。相对 738a38a 新增失分的 Q047、Q053、Q055 均在这 175 题中，分别涉及数字写法、附加时间参照和附加用途。不能由候选 ID 相同推断服务模型内部状态完全相同。即使语义接近也未修正得分。

[新指令 20 题抽样](results/scale/grounded-sample.json)基于同样的真实嵌入和重排归档。两个无答案问题均正确拒答，正题引用为 17/18，19/20 同时符合答案和引用要求。原始调用计数为 21，超出 20 个逻辑生成，导致[首次计数断言失败](results/scale/grounded-sample-attempt.txt)。服务客户端可能重试，日志没有确定具体原因。保留异常并使用已有 20 个返回值离线重算，无新请求。报告中的 generationCached=20 表示该次复算来源。抽样不能代替全套。

[独立生成对照](../../server/test/mrag-quality/paired.mjs)固定 200 题的证据、顺序和模型。准备阶段将重新抽取的各题输入与首次完整回归的原始请求键和输出全部比对，[摘要](results/scale/paired-inputs.json)包含全部 200 个匹配。运行时验证同一摘要、逐来源权限及范围，再对每题应用已登记的 grounded-v1 指令。记录全部生成结果和传输次数，不重新选择历史最佳答案，不能用对照覆盖原失败。

从 server 目录复核，第一行检验命令应拒绝放行。完整复算不需模型凭据。重新联网另需明确使用 --live。

```sh
D=../docs/memory-rag/results/scale
node test/mrag-scale/regression.mjs "$D/primary-308382b.json" "$D/holdout-308382b.json"
node test/mrag-scale/answer-diff.mjs "$D/primary-308382b.json"
```

[生成配对结果](results/scale/paired-grounded-200.json)使用 430656f、原题同一输入与原模型，只有系统指令采用 grounded-v1。200 题全部重新生成，答案 198/200、正题引用 180/180、严格拒答 20/20，Q053、Q058 未通过。首次离线读取脚本误把报告外层当成逐题数组，修正读取路径后从原始结果复算通过，无重新请求。这一对照达到历史计数，不能代替旧指令的无退化检查，产品聊天也未自动切换指令。在 server 下用以下命令校验完整请求摘要、权限、原始答案和统计。

```sh
node --import tsx test/mrag-quality/paired.mjs --verify ../docs/memory-rag/results/scale/paired-grounded-200.json
```
