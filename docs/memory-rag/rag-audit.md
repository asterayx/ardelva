# RAG 代码审查与行业参照

[交接入口](rag-review.md) · [方案](rag-design.md) · [评测](rag-evaluation.md)。基线 `58143cf`。下文的“复现”指随附实验，“静态”指代码路径或风险推断。优先级表示建议排期。没有把未验证风险认定为线上泄漏。

## 个人库数据如何流动

- [demo/build.mjs](../../server/demo/build.mjs#L19) 设 `PERSONAL_STORAGE=sync`。[index.ts](../../server/src/index.ts#L122) 按用户分配 USER 对象，SQLite 保存已提交正文、版本和派生片段，附件按用户路径保存。公开演示访客及旧 local 模式见 [demoRead](../../server/src/org/demoRead.ts)、[deviceEvidence](../../server/src/notes/deviceEvidence.ts)，走设备检索。其当前正文和命中片段仍可能发送给模型。不要把浏览器本地资料计入服务器容量。
- [notes/index.ts](../../server/src/notes/index.ts#L904) 保存 Markdown 后安排索引和小节失效检查。[flushIndex](../../server/src/notes/index.ts#L1649) 合并约 30 秒内的修改，计时器存在时不重置。按 `indexed_rev < rev` 每批 10 篇 Markdown、5 个附件。初始化也调度。该字段表示处理进度，不能证明每个向量都有效。
- [agent.ts](../../server/src/agent.ts#L226) 连接索引、删除及缓存检查。 [indexNote](../../server/src/memory/service.ts#L1279) 删除旧片段，剥离头部元数据，正文至少 20 个码点，标题来自路径。[chunkText](../../server/src/memory/prompts.ts#L356) 以换行为软边界，目标 1,200、重叠 150 个码点，每批 32。此目标并非严格 token 上限。对话附件另走 [indexDocument](../../server/src/memory/service.ts#L1236)，至少 50 个码点，可生成摘要与片段上下文。成本要另算。
- [afterTurn](../../server/src/memory/service.ts#L980) 把记忆提取、符合设置的历史对话、文档入库和向量补算放在队列里。`privateTurn` 跳过该路径，自动记忆与历史对话索引开关不同。[exchangeChunk](../../server/src/memory/service.ts#L1144) 每轮通常一个片段，问题/回答分别截 800/1,600 码点并附文件名。每天 20 个符合条件的轮次一年约 7,300 段。近期、主题摘要、长期历史分层可供评审，保留和删除策略须由用户动作决定。
- [memory/db.ts](../../server/src/memory/db.ts#L62) 的 `memories` 同时包含个人记忆与 `kind=knowledge` 的提炼条目。与 `memory_chunks` 资料片段不同。知识缓存依据实体页面小节哈希失效，约两分钟防抖重提炼，约 20 小时对账间隔，7 日助理读取至少 3 次可补热，30 天冷淘汰，上限 300 条。见 [service.ts](../../server/src/memory/service.ts#L1326) 和 [reconcile](../../server/src/memory/service.ts#L1538)。上限不约束原文索引。
- [普通对话](../../server/src/runner.ts#L382) 调用 [recall](../../server/src/memory/service.ts#L459)。核心资料独立注入，相关记忆与知识缓存共用默认 8 条，资料 6 段。排除当前对话的历史轮次，保留其附件。手动 `memory_search`、`note_search` 和 `note_read` 可继续取证。`scope=knowledge` 对应资料片段，`documents` 含笔记与文档，`memories` 包括缓存。沿用这些语义防止旧客户端回归。

## 组织库及组织记忆

- [knowledgeIndex.ts](../../server/src/org/knowledgeIndex.ts#L5) 对 `space_items` 新增、修改、删除、归档、访问规则和授权变更用 SQLite 触发器登记任务。`team_index_jobs` 持久排队，批上限 32，最多 4 次尝试，带退避。索引状态含模型签名、epoch，异步返回校验标题、版本、资格。`team_passages` 按文档与序号存储，切片长 1,250、步长 1,100 个 JS 字符串单元。相同位置且正文未变可复用向量，改标题会清片段。前部插入导致后续边界移动时收益有限。
- 可检索范围含合规笔记、会议、任务、指定名录及已批准组织记忆。模板、技能、初始主页等有排除规则。普通表格走 TeamEngine；[组织文件](../../server/src/org/spaceFiles.ts) 持久化与正文入索引是两个不同状态。不能据文件存在承诺附件全文可查。无显式读者且关闭继承的文档不自动送后台向量服务，授权读者仍可能通过词法路径找到。
- [spaces.ts](../../server/src/org/spaces.ts#L229) 计算当前、含公共、自选和全部授权范围。[org.ts](../../server/src/org/org.ts#L598) 校验成员、配置、空间、隐藏文档、批准状态和历史引用。 [knowledge.ts](../../server/src/org/knowledge.ts#L9) 最多临时补 25 个未切片文档；取最多 16 个去重查询词，用 `instr(lower(...))` 和窗口函数取 24 个词法候选。扫描授权且签名匹配的向量，额外保留最多 12 个语义候选，关键词分加 0.7 倍向量分，最多 16 个重排，进行多文档多样性处理，返回最多 8 个。`partial` 表示覆盖不足或降级，不等于“没有资料”。
- [agent.ts](../../server/src/agent.ts#L639) 与 [answerStream.ts](../../server/src/org/answerStream.ts) 对非流式结束或每批流式输出复验，历史来源也受约束。保留这条路径。已发出的文本无法撤回，模型出站前同样需要校验。重排与检索阶段的 18 秒 AbortSignal 不代表完整回答 SLA。
- **两个组织记忆消费者**。组织记忆是 `space_items.kind=memory`，创建默认未批准，编辑及改名会撤销批准，[审批和更改](../../server/src/org/spaces.ts#L1093)。除上述 RAG 外，[团队聊天 context](../../server/src/org/spaces.ts#L932) 会选最多 16 条可见已批准记忆，再加最多 5 份引用，每条截 3,000 个字符串单元，另带最多 12 条讨论。最大约 63,000 个来源字符，尚未计入讨论和指令。迁移只改检索资格会遗漏这条路径。

## 重点发现与复验条件

| 编号 | 类型 | 证据与影响 | 修复验收 |
|---|---|---|---|
| R1 高 | 复现 | [边界实验](results/boundaries.json) 同 ID 笔记更新后至 flush 前仍命中 OLD4931。小节失效保护不覆盖原文。`KnowledgeChunk` 缺版本字段 | 保存事务标记旧代无效。写入、读取、模型调用、输出前验证版本。编辑、缩短至低于阈值、删除、恢复、并发旧任务回包都不能返回旧正文 |
| R2 高 | 复现 | [search](../../server/src/memory/service.ts#L373) 在 `includeStale` 下过期知识缓存进入重排候选（本地替身观察到 STALE831，未外发），随后 [recall](../../server/src/memory/service.ts#L480) 才替换指引。重排服务也属于模型出站；同一探针在重排中调用 deleteNote 并确认库内已无对应片段，先前发起的 recall 仍返回该片段。这是服务层竞态，未测最终生成 | 候选阶段只传定位信息，过期正文不得进重排、生成、日志。用请求记录器配合变更屏障复测 |
| R3 高 | 复现 | [reloadFromDB](../../server/src/memory/service.ts#L285) 全量加载正文、向量。`indexNote/deleteNote/deleteDocument/forgetConversation` 过滤数组后未同步清旧向量 Map。五次重建 3 段笔记后共 1,003 个活片段、1,015 个向量键。只证明滞留，未证明旧键仍可被召回 | 多轮替换、删除、清空后内存有界。冷启动、统计、重建、补算均不得隐式整库加载 |
| R4 高 | 复现 | [search](../../server/src/memory/service.ts#L409) 向量前 300 才做词法打分。构造 301 条时唯一精确编号被挤掉，无向量反而命中。`KeywordScorer` 会小写化 | 编号保留原大小写与完整串，词法独立候选。覆盖向量缺失、换模型、跨语言、拼写近似 |
| R5 高 | 静态 | [个人签名](../../server/src/memory/retrieval.ts#L15) 只有模型名和维度，组织签名已有服务、地址。换同名模型服务可能误复用不兼容向量 | 签名包含服务授权域、稳定模型版本、维度、归一化、查询模板与输入版本，不含凭据。不同签名不混算 |
| R6 中 | 静态 | [个人附件队列](../../server/src/notes/index.ts#L1669) 解析前写 indexed_rev，异常或空文本可跳过本版。向量失败仍可写入无向量行。`afterTurn` 与加载时可能补算 | 区分解析失败、空文本、部分覆盖、仅词法、待向量、完成。可恢复错误限次重试，超限人工重试，避免大文件崩溃循环 |
| R7 高 | 复现 | [组织基线](results/bench.jsonl) 大范围扫描和窗口排序主导耗时。全部成员共享组织对象。语义路径逐条读而非常驻整库 | 先比较倒排与原始结果，再测同组织多人同时查询、写入、重建对 p95 和排队的影响 |
| R8 中 | 静态 | 个人搜索在召回前先等失效检查并同步加载，4 秒 Promise.race 无法中断同步扫描，也没有取消全部上游工作。超时可能只剩核心资料 | 从请求入口算预算，先备好授权词法结果，分批检查取消，超时后不继续无界补算 |
| R9 中 | 静态 | `memory_chunks` 混合笔记、附件、对话；[deleteChunks](../../server/src/memory/db.ts#L393) 按 source_id 删除。不能依赖跨来源 ID 永远无碰撞 | 以域、来源类型、对象、修订联合定位。补同名、同 ID 不同类型、清空后晚到任务测试 |

## 文档解析与召回缺口

[attach/index.ts](../../server/src/attach/index.ts) 附件上限 50 MiB（和上传上限是同一个常量），派生文本约 20 万字符，派生图片最多 8 张，OCR 页上限 30。PDF 通过 unpdf/pdf.js 读文字层，少字页按沙盒能力补 OCR，缺失时可能只剩提示。Office 经 [office.ts](../../server/src/attach/office.ts) 解析。个人笔记附件索引还有独立的 60,000 字符截断。[importer.ts](../../server/src/notes/importer.ts) 导入 DOCX、表格、原附件使用不同路径。容量换算不能把文件字节数直接当作可查文字。

建议每份解析结果记录原始哈希、解析器版本、总页数、覆盖页/遗漏段、OCR 来源、表头、页码、工作表与单元格范围、失败原因。空白占位提示不要向量化。扫描件、混合文字层、加密 PDF、跨页表格、公式、图注、多语言、极长段落与截断点后唯一编号纳入验收。列名、单位、币种随行组复制，数值聚合优先走授权的结构化查询。Markdown 先按稳定块 ID/章节切分，长块才滑窗；保留父段与定位，按需扩展相邻证据。测试完整 emoji、组合字符、代码围栏、列表和跨段答案。切片方案变更应通过同一金标集验证。

## 行业方法与采用边界

| 方法和原始资料 | 本系统差距与可验证改进 |
|---|---|
| [SQLite FTS5](https://www.sqlite.org/fts5.html) 和 [RRF 原论文](https://doi.org/10.1145/1571941.1572114) | 双路独立检索后比较 RRF、BM25 和现有评分；中文预切词，保留专有编号。不同分数尺度不能直接跨域相加 |
| [BEIR](https://arxiv.org/abs/2104.08663) 与 [MTEB](https://arxiv.org/abs/2210.07316) | 按领域与任务分层，分开报告排序、检索和生成，独立保留困难负样本。中文私域需本地金标 |
| [Matryoshka 表示学习](https://arxiv.org/abs/2205.13147) 和 [Qwen3 Embedding 模型卡](https://huggingface.co/Qwen/Qwen3-Embedding-8B) | 只对已验证的前缀降维模型启用，量化后以全维重算。自托管未知模型先用全维分块基线 |
| [上下文化检索](https://www.anthropic.com/news/contextual-retrieval) | 当前对话附件可带生成上下文。先比较标题/章节路径的低成本版本；生成的摘要不能代替原文和页码 |
| [Cloudflare 限制](https://developers.cloudflare.com/workers/platform/limits/) 与 [DO SQLite API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) | 按 isolate 预算检查并发峰值和读写行数。128 MB 是共享运行环境预算，不是每个索引可独占的额度 |

这些资料用于选择比较方法，产品性能以随附实验和后续验收为准。
