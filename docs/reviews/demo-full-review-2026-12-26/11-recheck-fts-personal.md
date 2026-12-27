# 11　复核：个人知识库搜索与派生缓存（PR #515 合入后 + PR #525）

复核对象：已合入 #515 的 `demo@d84244b`（下称 **demo**）和 PR #525 头 `3f30d69`（下称 **#525**）。原结论见 [09-pr515-fts-personal.md](09-pr515-fts-personal.md)。范围只含 `server/src/rag/textSearch.ts`、`server/src/notes/index.ts` 和两个测试文件；#525 里企业库（`org/`）的改动不在本文范围。

## 结论

- **demo 上现在有一个线上 P1（R-A1）**：旧库升级后，索引队列未排空期间，编辑任何尚未回填的已有笔记、覆盖已有附件都会抛 `UNIQUE constraint failed: notes_fts_pending.id`，保存失败。Node 和真实 workerd 都复现。1 万篇的库这个窗口约 100 秒，且每次 DO 重启后重来。#525 修掉了它。
- **原 15 条在 demo 上**：已修 2（P-A1、P-A14），部分修 3（P-A3、P-A7、P-A11），未修 10。P-A2、P-A4 两条 P1 在 demo 上原样存在。
- **原 15 条在 #525 上**：已修 10，部分修 4（P-A3、P-A11、P-A12、P-A13），未修 1（P-A15，原有问题）。其中 P-A8 的修法带出新问题 R-A2，P-A4/P-A6 的延后索引带出 R-A3。
- **#525 的 SQL 预筛是超集，没有找到漏搜**：约 3.3 万次格式良好的随机查询（Node，含 FTS 就绪和无 FTS5 两条路径）加真实 workerd 里 2308 次，零漏搜、零多搜；穷举全部 Unicode 码点，注释里的三条断言成立。唯一的差异是含孤立代理项的查询（R-A8，P3）。
- **#525 在本范围内没有 P1 及以上的新问题**，有 5 条 P2、2 条 P3。
- **合入建议**：建议合入 #525（本范围）。它修掉 demo 上的 R-A1 和两条 P1 性能回归。R-A2 和 R-A7 改动很小，建议合入前顺手修；R-A3、R-A4、R-A6 可以紧跟一个 PR。

## P-A 逐条状态

倍数都是「相对 #515 之前的基线 `c53d311`」，同一台机器、Node 22 + node:sqlite 3.54.1，1 万篇 / 19.7 MB 的同一份库。「运行」表示实际跑过复现，「读码」表示只读代码。

| 编号 | 原级 | demo | #525 | 证据 |
|---|---|---|---|---|
| P-A1 附件反链漏报 | P1 | 已修 | 已修 | 运行 `backlinks.ts`：原来漏报的三例（未闭合 `[[` 两例、`a^b.pdf`）两边都命中。`computeDerivedMeta` 改用 `parseLinksWithPos`（两边 `notes/index.ts:322-342`）。v1→v2 迁移：伪造旧格式行后重开，反链正确；标记写入失败时整体回滚并绕开旧行（运行 `migrate.ts`）。 |
| P-A2 回退路径无库内预筛 | P1 | 未修 | 已修（残留 R-A5） | 运行 `bench.ts`。无 FTS5：基线 38–56 ms；demo 505–543 ms（约 13×）；#525 42–66 ms（1.0–1.6×）。FTS 就绪时 `c++`、`$`、`a$b`：demo 527–536 ms，#525 41–49 ms。#525 代码在 `textSearch.ts:142-185`、`notes/index.ts:2698-2755`。 |
| P-A3 回填靠搜索推进 | P1 | 部分修 | 部分修 | 运行。空闲自排空两边都生效：1 万篇待回填，首批在 30.9 s，99 s 排空，每批阻塞约 0.9 s。但搜索仍然承担回填：仍需 40 次搜索，平均 demo 1214 ms、#525 749 ms（基线 40 ms）。驱动用的是 `setTimeout` 而不是 DO alarm（R-A4）。 |
| P-A4 移动大文件夹 | P1 | 未修 | 已修（副作用 R-A3） | 运行 `move.ts`。3000 篇×2.5 KB：基线 857 ms，demo 7961 ms（9.3×），#525 988 ms（1.15×）。1000 篇×25 KB：基线 1814 ms，demo 11543 ms（6.4×），#525 1865 ms。#525 在 `notes/index.ts:2170-2180`。 |
| P-A5 待办缓存超预算抖动 | P2 | 未修 | 已修（稳态仍约 5×） | 运行 `tasks.ts`（400 篇×120 条，18 MB）。基线稳态 11–17 ms；demo 每次 289–314 ms、读正文 214 篇；#525 每次 70–85 ms、读正文 0 篇。超预算的部分每次重新解析 `tasks_json`。 |
| P-A6 大笔记保存多出分词 | P2 | 未修 | 已修 | 运行 `tok.ts`。189 KiB：基线 53–55 ms，demo 90 ms，#525 51 ms。944 KiB：基线 235–243 ms，demo 453 ms，#525 256 ms。 |
| P-A7 FTS 命中无 LIMIT | P2 | 部分修 | 已修 | 运行。搜 `the`（近 1 万篇命中）每次取回的行数：demo 10244，#525 756；耗时 40.5 / 35.7 ms。demo 正文不再进排序器，但候选 id 仍全量取回（demo `notes/index.ts:2607-2645`）。#525 改成 512 行一页的键集分页。 |
| P-A8 无 FTS5 环境触发器失败 | P2 | 未修 | 已修（引入 R-A2） | 运行 `roundtrip.ts`（真实 sql.js 打开带 FTS 的库文件）。demo：搜索、编辑、新建、删除全部抛 `no such module: fts5`。#525：四项都成功，触发器被清掉（`textSearch.ts:233-243`）。 |
| P-A9 索引体积没数字 | P2 | 未修 | 已修 | 读码。#525 在 `docs/architecture/README.md` 写明约 1.6 倍。「去掉非 CJK 二元组」的评估没做。 |
| P-A10 架构文档未同步 | P2 | 未修 | 已修 | 读码。demo 的 `git diff 86a7b60 9a432c2 -- docs` 为空；#525 加了派生索引清单表，内容与代码一致（没有提驱动方式是进程内定时器）。 |
| P-A11 测试缺口 | P2 | 部分修 | 部分修 | 见下文「测试覆盖」和 R-A7。 |
| P-A12 重复代码、模块归属 | P3 | 未修 | 部分修 | 读码。#525 抽出 `hydrateDerivedMeta`、`fetchBackfillMeta/Rows`；但 `search()` 里新增 5 段几乎相同的键集分页循环，`index.ts` 涨到 3195 行，模块仍在 `rag/` 下。 |
| P-A13 错误被吞、靠匹配文字 | P3 | 未修 | 部分修 | 读码。#525 加了计数和 `console.error`，`isDerivedSizeError` 收紧为 `sqlite_toobig|string or blob too big|too big`。但 `textSearchDiagnostics` 没有任何调用方，等于没有出口。demo 仍是空 `catch {}`（`textSearch.ts:232,255,279`）和宽正则（`notes/index.ts:167`）。 |
| P-A14 两条路径结果不同 | P3 | 已修 | 已修 | 运行 `cmp.ts`：同一库 FTS 就绪与无 FTS5 两种模式，13 个查询（含命中超 200 篇的 `the`、`的`、`国`）top-20 完全一致。 |
| P-A15 表格里转义的链接 | P3 | 未修 | 未修 | 运行 `backlinks.ts`：`[[r.pdf\|别名]]` 两边都不计入。原有问题，作者未声明处理。 |

## 新发现

| 编号 | 严重度 | 影响的版本 | 一句话 |
|---|---|---|---|
| R-A1 | P1 | demo（#525 已修） | 索引队列非空时保存已有笔记失败 |
| R-A2 | P2 | #525 | 清掉触发器后回到有 FTS5 的环境会静默漏搜 |
| R-A3 | P2 | 两边，#525 更常触发 | 搜索仍内联回填；1 秒调度被 30 秒定时器吞掉 |
| R-A4 | P2 | 两边 | 后台回填靠 `setTimeout`，DO 被回收后要等下次唤醒再等 30 秒 |
| R-A5 | P2 | #525 | 含有大小写的非 ASCII 字母的词没有预筛 |
| R-A6 | P2 | 两边 | v2 迁移后首次读取同步重建全库派生，1 万篇 7.5 秒 |
| R-A7 | P2 | #525 | P-A5 的新测试断言空转，在未修的代码上也通过 |
| R-A8 | P3 | #525 | 含孤立代理项的查询从「有结果」变成「无结果」 |
| R-A9 | P3 | #525 | 几处边界与整洁问题 |

### R-A1｜P1｜demo 上保存已有笔记失败（#525 已修）

- **位置**：demo `server/src/rag/textSearch.ts:153,157`（触发器里的 `INSERT OR IGNORE INTO notes_fts_pending`）；demo `server/src/notes/index.ts:1603`、`:1785`（`INSERT … ON CONFLICT(id) DO UPDATE`）。
- **现象**：SQLite 的 UPSERT 走到 `DO UPDATE` 时，触发器里的 `OR IGNORE` 被外层语句的冲突策略覆盖成 ABORT。只要这一行已经在 `notes_fts_pending` 里，保存就抛 `UNIQUE constraint failed: notes_fts_pending.id`，整个保存回滚。
- **复现**（实际运行）：
  - 纯 SQLite：`rawtrig.mjs`，「upsert→update，pending 已有该行」失败，其余情况成功。
  - Node：`upsert4.ts`，基线代码建 600 篇旧库，换 demo 代码打开。「编辑未回填的已有笔记」「覆盖已有附件」抛错；「新建笔记」「编辑已回填的笔记」「移动」「删除」正常。#525 全部正常。
  - 真实 workerd：`workerd.mjs`，demo 返回 `THROWS … SQLITE_CONSTRAINT_PRIMARYKEY`，正文和 rev 未变；#525 返回 `ok rev 2`。
- **影响**：每个存量用户升级后，在队列排空前（1 万篇约 100 秒；DO 重启后重新等 30 秒）改不了旧笔记。`syncNoteTextSearch` 失败后留在队列里的行也会一直改不了，直到回填成功。数据没有丢，服务器保持旧版本；客户端是否自动重试未验证。企业库的触发器写法相同（不在本文范围，建议另查）。
- **建议**：尽快合入 #525，或单独把触发器改成 `WHERE NOT EXISTS` 的写法先发。#525 的升级路径已验证：demo 建的库（v1 触发器）用 #525 打开后触发器被替换，再退回 demo 代码也能正常保存（`trigup.ts`）。

### R-A2｜P2｜清掉触发器后回到有 FTS5 的环境会静默漏搜

- **位置**：#525 `server/src/rag/textSearch.ts:236-243`（探测失败时 `dropTextSearchTriggers`，但保留 `notes_fts_state`）、`:275-278`（只有状态行缺失或虚表不存在才全量入队）。
- **现象**：无 FTS5 环境里的写入不再被记录。库回到有 FTS5 的环境后，状态行还在、队列为空，于是索引被当作就绪，期间新建和修改的笔记搜不到。
- **复现**（实际运行 `roundtrip.ts`）：node:sqlite 建库 → 真实 sql.js 打开，编辑 `b.md`、新建 `c.md`、删除 `a.md`，全部成功 → 导出后用 node:sqlite 重开：`pending 0`，搜 `zebraword`（在 `c.md`）和 `newcontentword`（在 `b.md`）都返回空。我在 workerd 里误用两个句柄指向同一库时也撞到同一现象（1000 篇里漏 700 篇）。
- **评估**：误判风险低，只有错误信息匹配 `no such module|unrecognized option|no such tokenizer` 才会清触发器，正常库不会触发。往返场景和原 P-A8 一样是构造的，目前没有生产路径搬运库文件。但后果从「报错」变成了「静默漏搜」。
- **建议**：清触发器的同时 `DELETE FROM notes_fts_state`（普通表，无 FTS5 也能执行），回到有 FTS5 的环境时就会全量重新入队。加一条往返测试。

### R-A3｜P2｜搜索仍内联回填；1 秒调度被已有的 30 秒定时器吞掉

- **位置**：#525 `server/src/notes/index.ts:2606-2614`（搜索里每次回填 256 行 / 4 MiB）、`:2963-2967`（`scheduleIndex` 已有定时器时直接返回）、`:2180`（大批量移动后 `scheduleIndex(1_000)`）、`:1612-1613`（大笔记保存后默认 30 秒）。
- **现象**（实际运行 `move2.ts`、`bench.ts backfill`）：
  - 移动 3000 篇后有 3000 行待回填。之后的搜索第一次 351 ms，要 12 次才排空，平均 686 ms；同样的搜索索引就绪时约 1 ms，纯回退约 45 ms。慢的是内联回填，不是回退本身。
  - 不搜索时 41.2 秒才排空。12 批按 1 秒间隔本应约 13 秒，多出来的是之前保存留下的 30 秒定时器，`scheduleIndex(1_000)` 没有生效。
- **影响**：搜索结果始终正确（有待回填行就走回退，差分测试覆盖了这条路径）。但 #525 让「队列非空」从升级时的一次性事件变成日常：每次大批量移动、每次保存大笔记之后，接下来的搜索都要替后台付分词的时间。不会长期停在慢路径，队列必然排空（见 R-A4 的保留）。
- **建议**：已排了后台任务时搜索不再内联回填，或只给很小的预算；`scheduleIndex` 在新延迟更短时重排定时器。

### R-A4｜P2｜后台回填靠 `setTimeout`，没有接 DO alarm

- **位置**：两边 `server/src/notes/index.ts:239`（`init()` 里默认 30 秒）、`scheduleIndex` / `flushIndex`。`server/src/agent.ts` 里没有任何地方调用 `flushIndex`，个人库不使用 alarm，所以和已有 alarm 用途没有冲突。
- **读码结论**：
  - 不会无限自排：返回 `more` 时每批至少处理一行；全部失败返回 `error`，退避从 30 秒翻倍到 5 分钟封顶；无 FTS5 返回 `unsupported` 后停止。
  - 进程重启或 DO 被回收后定时器消失，待回填行还在表里，下次 `init()` 重新排期，但又要先等 30 秒。UserAgent 用的是可休眠 WebSocket（`agent.ts:2414`）。挂起的定时器能否让 DO 活到回填结束，取决于平台的回收策略。
- **证据级别**：Node 下实测自排空正常；DO 里的回收行为**未验证**。
- **建议**：`init()` 发现积压时用短延迟（1 秒）；把回填接到 UserAgent 现有的 alarm 调度里，或至少在文档里写明是尽力而为。

### R-A5｜P2｜含有大小写的非 ASCII 字母的词没有预筛

- **位置**：#525 `server/src/rag/textSearch.ts:144-147`（遇到 `toUpperCase() !== ch` 的非 ASCII 字符返回 null）。
- **实测**（无 FTS5，1 万篇）：`привет`、`café`、`é`、`straße` 都是 516–535 ms，和 demo 一样，是 ASCII / 中文查询（约 45 ms）的 12 倍。多词时其余词仍可预筛（`server é` 239 ms）。
- **影响**：俄语、希腊语、带重音的拉丁语系用户在设备本地库上没有收益。服务器上这类词有 FTS，不受影响。这不是相对基线的回归：基线对这类词只扫最近 1000 篇，本来就会漏。
- **建议**：设备库是 sql.js，可以用 `create_function` 注册一个 JS 小写函数给预筛用；或在设备库加一列 JS 小写化的影子列。

### R-A6｜P2｜v2 迁移后首次读取同步重建全库派生

- **位置**：两边 `server/src/notes/index.ts:299-320`（迁移清空 `note_derived`）、`:525-536`（`rebuildMissingDerived` 没有时间或条数预算）。
- **实测**（`cold.ts`，1 万篇旧库）：迁移后第一次 `allTasks()`，demo 7496 ms、#525 7607 ms；基线冷启动 430 ms。之后冷启动 200–240 ms，比基线快。
- **评估**：迁移本身原子、幂等（已验证）。代价是一次性的，但落在用户第一次打开待办页或页面索引的那个请求上，同步阻塞；按比例 4 万篇约 30 秒，接近 DO 单次请求的 CPU 上限。已经建过 v1 派生的用户要再付一次。
- **建议**：重建分批并设时间预算，超出预算的部分当次直接按正文计算、不落库，剩余交给 `flushIndex`。

### R-A7｜P2｜P-A5 的新测试断言空转

- **位置**：#525 `server/test/kb-fts-derived.test.ts:1501`。
- **现象**：计数用的正则是 `/SELECT content FROM notes WHERE id = \?/`，而实际语句是 `SELECT content FROM notes WHERE deleted = 0 AND id = ?`（`notes/index.ts:509`），永远匹配不上，`contentReads` 恒为 0。
- **复现**（实际运行）：把这个测试原样指向 demo 的源码（P-A5 未修）运行，同样通过。
- **建议**：正则改成能匹配实际语句，并断言至少有一部分笔记走了流式读取（例如统计 `SELECT note_id, rev, hash, tasks_json` 的次数大于 0）。

### R-A8｜P3｜含孤立代理项的查询结果变了

- **现象**：查询词里有半个代理对（例如 emoji 被截断）时，demo 按 UTF-16 码元比较能命中；#525 把它绑定进 SQL 时变成 U+FFFD，预筛筛掉全部行，返回空。随机测试里这类查询约 40% 出现差异。
- **评估**：正常输入打不出孤立代理项，只有客户端按码元截断查询串才会出现。
- **建议**：`sqlSubstringSuperset` 对 `!word.isWellFormed()` 的词返回 null。

### R-A9｜P3｜边界与整洁

- `forEachNoteTasks` 每批 40 行把 `tasks_json` 全部收进 Map 再处理，没有字节预算（#525 `notes/index.ts:618-637`）。单行上限 2 MiB，最坏 80 MiB。常见数据（每篇几十 KB）没有问题。读码推断。
- 键集分页每翻一页都重新执行整条谓词（FTS 的 `MATCH` 子查询，或 `instr(lower(content))`），没有 mtime 索引。候选很多但 JS 复核大多不通过时接近 O(N²/512)。例如正文普遍含 `İ` 的土耳其语库，任何含 `i` 的词都会让预筛放行几乎全部行。读码推断，未测量。
- 有一行持续索引失败时，每次搜索都会重试它并打一行日志；`failedRows` 只在内存里。
- `textSearchDiagnostics` 没有调用方。
- 「大笔记」阈值比的是 `content.length`（UTF-16 码元），文档写的是 64 KiB；中文笔记实际阈值约 192 KiB。
- `sqlSubstringSuperset` 注释里的「穷举证明」没有进测试。我跑的穷举（Unicode 17）成立，但 JS 引擎升级 Unicode 版本后可能变，建议做成测试（1 秒内跑完）。

## 重点项的核对结果

- **SQL 预筛是否是超集**：是。
  - 穷举（`unicode.mjs`）：1462 个非 ASCII 码点会被 `toLowerCase()` 改变；其中小写结果含 ASCII 的只有 U+0130→`i`、U+212A→`k`；结果含「无大小写的非 ASCII 字符」的只有 U+0130→U+0307；0 违例。
  - 真实 workerd 的 `lower()` 只折叠 ASCII（`lower('AÉİKΣ')` 返回 `aÉİKΣ`），与假设一致。
  - 没有用 LIKE，全部是 `instr` 加绑定参数，`%`、`_`、`'`、`\` 不需要转义，测试里也覆盖了。
  - 词不含空白，所以不会跨越 路径 / 标题 / 正文 的拼接边界。
  - 差分测试（`fuzzsearch.ts`）：1500 篇、字符表含 `İ ı K ß ẞ ſ Σ σ ς Å Å Ω Ω ǅ ŉ ﬁ ΐ`、格鲁吉亚文和切罗基文大小写、Deseret、全角、组合符；mtime 只有 7 个取值以制造键集分页的并列；`search(q, 1_000_000)` 的结果集与纯 JS 全扫逐一比较。3 个种子 × 两种模式共 6 组，每组 5469–5520 次格式良好的查询，合计 32986 次，零漏搜、零多搜。
- **延后建索引期间的搜索**：正确。有待回填行就走回退，回退结果与 FTS 就绪时的 top-20 一致（`cmp.ts`）；真实 workerd 里队列剩 299 行时的差分也是零漏搜。慢在内联回填，见 R-A3。
- **v2 迁移**：原子、幂等，已验证；大库耗时见 R-A6。
- **流式解析 `tasks_json`**：结果条数正确（48000 条），顺序保持，损坏行回退读正文；内存上限见 R-A9 第一条。
- **无 FTS5 探测**：不会误清正常库的触发器；副作用见 R-A2。

## 测试覆盖（P-A11）

#525 新增 6 个测试（23 → 29），本范围相关的 4 个：

| 测试 | 评价 |
|---|---|
| `P518-A2` 预筛 + 随机差分 | 有效。用「读正文的篇数」做预算断言，能测出回归。规模偏小：160 篇、73 个查询、几乎都是单词查询，不跨分页，字符表缺 `ſ`、`Å`、`Ω`。 |
| `P518-A4/A6` 延后索引 | 有效。断言同步路径零 FTS 写入、队列计数、搜索命中，并覆盖了「仍在队列里时再次保存」（R-A1 的场景）。排空是直接调 `flushIndex()`，没有测定时器路径，测不出 R-A3 的定时器问题。 |
| `P518-A5` 待办流式 | **断言空转**，见 R-A7。 |
| `P518-A8` 无 FTS5 | 用正则模拟，没有用真实 sql.js，没有测往返（R-A2）。 |

仍然缺的：个人库「旧库升级后编辑已有笔记」的用例（R-A1 在 demo 上正是因此漏过）；v1 触发器升级到 v2 的用例；个人库上万篇回填的耗时预算；穷举 Unicode 断言。另外 `kb-fts-workerd.mjs` 把 `r3PendingAfterMid === 1` 放宽成了 1–2。

## 运行过的检查

| 命令 | demo | #525 |
|---|---|---|
| `npx tsx --test test/kb-fts-derived.test.ts` | 23 通过，0 失败 | 29 通过，0 失败 |
| `npx tsx --test test/notes.test.ts test/local-notes.test.ts test/note-sync.test.ts test/note-todo.test.ts test/note-pages.test.ts test/directory-notes.test.ts` | 143 通过，0 失败 | 143 通过，0 失败 |
| `npm run typecheck`（`tsc --noEmit` 加 `tsconfig.web.json`） | 通过 | 通过 |
| `node --import tsx test/kb-fts-workerd.mjs`（真实 workerd） | 通过 | 通过 |

复现脚本在 `/tmp/claude-0/s/820619426696/scratchpad/recheck-a/`（基线源码用 `git archive c53d311` 解到同目录的 `base-c53d311/`，没有改动仓库）：

- 沿用上次的：`backlinks.ts`、`bench.ts`、`build.ts`、`move.ts`、`tasks.ts`、`tok.ts`、`fuzz.ts`（FTS 词元超集：两边各 32125 次检查，零漏搜、零语法错误）。
- 新写的：`rawtrig.mjs`、`upsert4.ts`、`trigup.ts`（R-A1）；`workerd.mjs`（真实 workerd：R-A1 加搜索差分）；`unicode.mjs`、`fuzzsearch.ts`（预筛超集）；`roundtrip.ts`（R-A2）；`move2.ts`、`idle.ts`（R-A3、P-A3）；`cmp.ts`（P-A14）；`migrate.ts`、`cold.ts`（迁移）；`a5-demo.test.ts`、`a5-525.test.ts`（R-A7）。
- 测试日志在同目录的 `logs/`。基准用的数据库文件已删除，`build.ts` 可重建。

## 未验证的部分

- **Durable Object 的回收与定时器**：`setTimeout` 驱动的回填在 DO 空闲、休眠、被回收时的实际表现没有测，R-A4 是读码推断。
- **绝对耗时**：都在 Node + node:sqlite 上测得，只有倍数可信；没有在 workerd 或浏览器 sql.js 里计时。
- **R-A1 的客户端表现**：只验证了服务端保存抛错并回滚，没有验证网页和 App 收到错误后是否重试、有没有提示。
- **含 NUL 字符的正文**：在 Node 适配层里 demo 和 #525 都搜不到，表现相同，像是适配层的问题，没有深究。
- **R-A9 的两条读码推断**（待办批次的内存上限、分页的二次方退化）没有构造数据测量。
- **企业库**：#525 对 `org/org.ts`、`org/spaces.ts` 的改动以及企业库触发器是否有 R-A1 同类问题，不在本文范围。
