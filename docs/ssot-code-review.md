# Web、iOS、Mac 的 SSOT 代码审查

以下是整改前的基线。[2026-12-14 全库评审、13 项整改及验证边界](full-code-review.md)

2026-12-14 · [demo 基线 de1519a](https://github.com/asterayx/ardelva/tree/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51) · [设计约束](architecture/README.md#ssot-设计约束) · [动作与同步顺序](personal-library-action-order.md) · [通用评审清单](code-review-checklist.md)

**三端仍有路径无法保证 SSOT。** 服务器具备最终裁决权，但客户端可能提交了错误对象、提前丢弃唯一副本，或用另一版本执行命令。服务器接受一次写入，并不能证明那次写入符合用户意图。

## 优先修什么

按可独立修复的根因计 **4 项 P0、7 项 P1、2 项 P2**。P0 表示存在不可恢复、对象串写或跨身份传输的风险，建议在正式发布前解决。P1 涉及结果错误、操作无提示失效或副作用重复。P2 为审计或状态语义的防御缺口。优先级与证据强度分开判断。

| 编号 | 入口或受影响端 | 触发条件与后果 | 证据 |
|---|---|---|---|
| S01 · P0 | Web 个人库 | 首次上传前普通删除，回收站两端均找不到 | 本地浏览器实测 |
| S02 · P0 | Web 个人库、共享同步规则 | 删后同路径新建，新内容进入旧 ID | Web 副本及核心实测 |
| S03 · P0 | Apple 文件同步、共享规则 | 删除冲突回包覆盖等待期间新建的同名文件 | 核心实测、Swift 调用链 |
| S04 · P0 | iOS、Mac 录音 | 切账号或部署后，积压音频可能发往错误目的地或被清理 | 静态高风险，未证实数据外泄 |
| S05 · P1 | 个人文档同步 | 一端改名、另一端改正文，改名静默回退 | 核心实测 |
| S06 · P1 | 三端个人表格 | 删列和远端新增记录颠倒顺序后漏报冲突 | 副本实测 |
| S07 · P1 | 三端文档助理、服务端 | 受理时验证版本，读取时可能已换版本 | 服务组件实测 |
| S08 · P1 | 三端表格助理 | 指定行、视图未携带可验证的输入版本 | 静态 |
| S09 · P1 | Apple 文档发起会议 | 丢弃确认后的 ID，服务端按路径重新选文档 | 静态 |
| S10 · P1 | 企业空间评论 | 重交解决操作会反转状态，新增评论也可能重复 | 静态 |
| S11 · P1 | Apple 内嵌文档编辑 | 旧编辑器保存缺少对当前文件版本的比较 | 静态 |
| S12 · P2 | 个人表格副本 | 基线一致但本地行值偏离时，全量核对仍漏检 | 故障注入 |
| S13 · P2 | Apple 同步状态 | 完成一轮与全部对象获确认的信号容易混用 | 核心实测、Swift 静态 |

## 范围与判据

按仓库跟踪文件检索。在 `server/core`、`server/src`、`server/web`、`Ardelva`、`Mac`、`Extensions` 下筛选 TS、TSX、JS、Swift 和 CSS，排除 Resources 和 i18n，分别得到 7、181、205、122、10、3 个文件。528 个候选中有 373 个命中同步、版本、删除、账户、队列、缓存等关键词。人工重点追踪从用户动作到落盘、请求、确认、回拉和失败恢复的路径。数字反映检索范围，不代表逐行人工审计或覆盖率。

- **考察对象**为普通关联账号的个人库同步、企业协作及相关命令。iOS 和 Mac 主应用共享 `Ardelva/` 代码及部分 Web 编辑器，`Mac/` 另含菜单栏录音助手。共享规则复现一次只计一个根因。
- **实测边界**为本地 Chromium 与隔离 Worker、测试夹具中的真实同步规则、NotesService、SQL.js 副本和模拟存储。浏览器用内部 API 控制请求时序。未在 Xcode、真机或线上复现，未调用真实模型、邮件、日历或用户数据。未覆盖所有平台组合、长期运行及生产存储故障。
- **权威边界**为部署和账号或组织内已提交的记录。编辑可在本机先持久化，服务器确认前本机可能持有唯一副本。待办由 Markdown 派生，搜索和向量由可访问原文派生。外部日历由提供方管理。演示访客试用库、显式仅本机策略及设备界面偏好按各自边界评审。
- **验收方法**为比较服务器对象、来源端和另一台新拉取端的 ID、版本、路径、内容、删除状态、未确认队列及可见提示。只看 HTTP 成功、同步轮次或最终两个页面相同，发现不了三端一起收敛到错误内容的情况。

## P0　先保护唯一副本与身份边界

### S01　回收站按整轮清理，缺少逐项确认

**证据**　[server/web/lib/replicaNotes.ts:17–18](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/web/lib/replicaNotes.ts#L17-L18) 只扫描存活项。[server/web/lib/personalSync.ts:76–91](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/web/lib/personalSync.ts#L76-L91) 以整轮 `saved` 决定是否清空 `note_trash`，同时处理附件和历史。[server/web/lib/personalSync.ts:266–275](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/web/lib/personalSync.ts#L266-L275) 将回收站读取交给服务端。

**复现**　在 `PERSONAL_STORAGE=sync` 下，浏览器先完成同步，暂持该用户的同步锁，创建文档并普通删除，释放锁再同步。删除后本地回收站该 ID 有 1 条，之后为 0。状态为 `synced`、恢复稿数为 0，服务端回收站也无此 ID。这里暂停的是同步器，没有模拟网络断开。未测物理介质取证恢复。

**修复与验收**　清理须匹配对象 ID、删除操作及对应版本。尚未提交的内容保留为明确标记的本机恢复稿，含引用附件。禁止为了补回收站而擅自上传已删除的私密草稿。测试首次提交前删除、已有文档离线改后删除、一次成功一次失败、重启、恢复和主动永久删除。普通删除后必须能恢复用户最后编辑的内容。

### S02　相同路径掩盖了对象身份变更

**证据**　[server/core/syncPlan.ts:8–32](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/core/syncPlan.ts#L8-L32) 先按规范化路径算消失和新增项，只对候选项配对 ID。[server/core/sync.ts:414–423](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/core/sync.ts#L414-L423) 再按路径找到旧 ID 并上传。

**复现**　同步旧 `A.md`，在同一同步窗口删除它，再创建同名不同 ID 的新文档。通过 Web 本地 `deviceRequest` 确认 ID 已改变。执行 `syncDocuments` 后，同步状态保留旧 ID，新 ID 未保留，服务器旧对象的正文变成新内容，服务端回收站为 0。独立核心夹具亦复现。旧引用、历史及跟随更新的分享可能受到影响，未实测分享外泄。

**修复与验收**　稳定 ID 优先。同路径异 ID 时明确执行有前置条件的删除与独立创建，支持中断恢复和幂等重试。无可靠身份时保留双方并提示。检查旧 ID 仅可恢复旧文、旧链接不展示新文、另一设备拉到新 ID，覆盖同内容重建、大小写差异和文件夹复用。

### S03　删除冲突恢复可能覆盖等待期间的新稿

**证据**　[server/core/sync.ts:380–399](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/core/sync.ts#L380-L399) 的 DELETE 遇到 409 后直接 GET 并写回，未像[server/core/sync.ts:169–182](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/core/sync.ts#L169-L182) 一样指定目标的预期状态。[Ardelva/Notes/NoteSync.swift:252–258](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Notes/NoteSync.swift#L252-L258) 和 [Ardelva/Notes/NoteSync.swift:285–298](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Notes/NoteSync.swift#L285-L298) 将这些动作落到文件。Web 另有 [server/web/lib/personalSync.ts:107–116](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/web/lib/personalSync.ts#L107-L116) 的整库代次校验，不能直接外推为同样的浏览器覆盖。

**复现**　B 删除，发出请求后在原路径重建，同时 A 修改服务器原文。B 的旧删除收到 409，核心文件夹具中的新正文被替换为 A 的正文，`error` 为空且无通知。未在原生 UI 重放。

**修复与验收**　每次异步边界后，按目标当前身份和内容做条件写入。要求路径仍为空时必须明确检查空值。若已占用，保留新稿、提示冲突并重算计划。对 Markdown 与二进制分开测，覆盖 DELETE 和 GET 两个等待窗口、目标已移动及重启。

### S04　录音重试队列没有绑定原始部署与账号

**证据**　[Ardelva/Notes/Meetings.swift:423–431](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Notes/Meetings.swift#L423-L431)、[Ardelva/Notes/Meetings.swift:457–478](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Notes/Meetings.swift#L457-L478)、[Ardelva/Notes/Meetings.swift:512–546](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Notes/Meetings.swift#L512-L546) 的分片元数据未记录站点和用户，调度时使用当前 API，404/410 会删除分片。菜单栏助手 [Mac/Uploader.swift:10–47](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Mac/Uploader.swift#L10-L47)、[Mac/Uploader.swift:82–107](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Mac/Uploader.swift#L82-L107) 也依赖当前登录，对多种 4xx 或读取失败直接清理。参见 [Mac/Account.swift:106–120](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Mac/Account.swift#L106-L120)、[Ardelva/Cloud/CloudSession.swift:1119–1135](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Cloud/CloudSession.swift#L1119-L1135)。

**风险**　A 有未上传分片，切换到 B 或另一服务器后再恢复网络，重试可能把旧音频发送给新目标。即使新服务器拒绝会议 ID，传输的目的地仍可能有误，客户端还可能丢弃唯一副本。尚未实际跨账号发送或证明另一用户能读到音频。

**修复与验收**　在采集时固定部署、用户、会议、轨道、会话和序号，目录及后台任务按身份隔离。切换时停止旧调度，回调核对原属主，无归属或意外拒收项隔离并提供导出。用两个本地假服务和合成分片测试切账号、切服务器、进程终止、断网、401、404 及旧回调。B 收到 A 的音频请求数必须为零，A 恢复后同一分片只确认一次。

## P1　让用户的意图、输入和执行结果一致

### S05　并发修改正文会撤销本机改名

[server/core/sync.ts:226–237](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/core/sync.ts#L226-L237) 在路径没变但远端版本前进时也执行回移。B 将 `A.md` 改为 `B.md`，A 仅修改原文。同步后两端均为 `A.md`，返回移动映射 `B.md → A.md`，无错误或通知。另测仅改大小写，核心夹具本地 `a.md`、远端 `A.md`，参见 [server/core/syncPlan.ts:8–15](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/core/syncPlan.ts#L8-L15)。不同文件系统及 Web 提交层的最终行为待测。

以稳定 ID 分别比较基准、当前和远端的路径与正文。单方改名加单方改文应保留两者，双方改名或目标占用则保留内容并说明冲突。补测目录级移动、大小写敏感与不敏感卷、Unicode 等价名称。若产品统一规范名称，客户端须展示服务器确认的名称。

### S06　表结构与新行的冲突检测有方向性

[server/src/tables/replica.ts:86–128](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/src/tables/replica.ts#L86-L128) 在应用行时校验结构，替换定义时未核对所有受影响的既有行。[server/src/tables/replica.ts:214–275](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/src/tables/replica.ts#L214-L275) 合并时重点检查待提交项。

实测本机删除数量列，远端同时插入数量为 123 的新行。同步返回 0 个冲突，服务器只剩 1 列，原始行里仍有 123，正常列视图已无法表达这个值。**确认的是值被隐藏，未证实物理丢失。** 对调顺序，远端删列、本机插入则报 1 个冲突。

破坏性结构变更应核验结构版本和受影响数据的变更水位，在同一事务内验证合并后的记录集。若期间有未见过的受影响值，先保留并要求重新确认。测试双向顺序及跨页批次，检查列定义、行原值、视图、导出、历史和新设备。

### S07　文档助理在接收命令与使用原文之间缺少版本约束

[server/web/lib/personalSync.ts:270–288](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/web/lib/personalSync.ts#L270-L288) 通过请求头提交版本，[server/src/agent.ts:1494–1508](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/src/agent.ts#L1494-L1508) 在接收时校验头或消息版本。随后 [server/src/runner.ts:393–396](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/src/runner.ts#L393-L396) 异步取上下文，读取异常会变成提示文本。[server/src/agent.ts:191](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/src/agent.ts#L191) 调用 [server/src/notes/index.ts:235–241](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/src/notes/index.ts#L235-L241) 读取当前对象，ID 未命中还可能回退到路径。

组件实测 v1 校验通过后写入 v2，原版本校验已经返回 false，但相同输入调用 `contextFor` 读到了 v2 特有文字。这里人工分离两个步骤，未调真实模型或测量实际竞态频率。

对依赖指定原文的命令，把已验证的 ID 和版本传至执行阶段。读取时原子核验并固定输入，变化即停止，禁止换成同名新对象或降级为无原文继续执行。写回时另验目标版本和权限。测试排队期间改文、删后重建、附件变化、恢复执行，断言无错误版本的模型调用和写回。

### S08　表格助理缺少所见数据的版本凭据

[server/web/ui/TableAgent.tsx:57–65](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/web/ui/TableAgent.tsx#L57-L65) 与 [Ardelva/Views/TableAgent.swift:133–144](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Views/TableAgent.swift#L133-L144) 提交表、视图和选中行标识。[server/web/lib/personalSync.ts:235–242](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/web/lib/personalSync.ts#L235-L242) 采集文档及文件输入，未采集表结构与行版本。[server/src/tables/index.ts:1435–1455](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/src/tables/index.ts#L1435-L1455) 按 ID 读当前表。即使先完成一次同步，也无法区分用户选中时和执行时看到的不同值。

明确区分“查询执行时最新值”和“基于当前选区操作”。后者须提交结构和视图摘要、目标行版本或等价快照凭据，提交前确认本机变更。测试更改筛选、远端删行、修改金额、选区超过传输上限。选区失效须提示，禁止静默扩大为整表。

### S09　Apple 从文档发起会议时丢弃已核验身份

[Ardelva/Notes/NotesStore.swift:859–874](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Notes/NotesStore.swift#L859-L874) 返回 ID 与版本。[Ardelva/Notes/NotesViews.swift:1482–1489](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Notes/NotesViews.swift#L1482-L1489) 丢弃结果，[Ardelva/Notes/Meetings.swift:39–62](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Notes/Meetings.swift#L39-L62) 只传 `notePath`。[server/src/meetings/index.ts:263–269](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/src/meetings/index.ts#L263-L269) 在打开会议时按路径重新找 ID。若此间原文移动、旧路径被复用，会议可能挂错文档。

传递经过确认的 ID 和预期版本，在关联会议时做条件校验。用同步后暂停请求的方式，在另一端改名并重建旧路径。旧请求应明确冲突，不能向新文件附加录音、纪要或创建重复会议。

### S10　企业空间评论缺少可重放的操作语义

[server/web/ui/TeamSpaces.tsx:1487–1493](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/web/ui/TeamSpaces.tsx#L1487-L1493) 发送 `resolve` 和评论 ID。[server/src/org/spaces.ts:995–1009](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/src/org/spaces.ts#L995-L1009) 执行 `resolved=1-resolved`。成功但响应丢失后，人工重交可把已解决恢复成未解决。[server/src/org/spaces.ts:954–975](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/src/org/spaces.ts#L954-L975) 每次新增评论时重新分配 ID。此项针对空间评论接口，未断言客户端自动重发或所有审阅接口均有此问题。

提交明确目标状态和预期版本，以组织、操作者、对象、操作 ID 记入幂等结果。相同 ID 不同载荷拒绝。模拟提交成功后断开、双击和两人相反操作，验证评论、审计及通知都只产生一次预期变化。

### S11　Apple 内嵌编辑器的延迟保存缺少本机条件写

[Ardelva/Notes/WebNoteEditor.swift:347–366](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Notes/WebNoteEditor.swift#L347-L366) 将 ID 或路径规范化为文件路径并写入。编辑器内部版本在写后递增，桥接层未比较打开时的文件身份和基准内容。若同步或另一窗口已替换该路径，迟到的自动保存可能覆盖新内容。是否能从具体界面触发，还取决于编辑器刷新与关闭时序。

打开时持有库会话、稳定身份和本机代次或摘要，写入前同一临界区核验。模拟两个窗口、后台回前台、编辑器重载、外部改名和删除后迟到的 PUT。旧写入须保留草稿并报告冲突，不能复活旧文件。

## P2　补强核对与用户可见状态

### S12　表格全量核对没有比较本地实际值

[server/src/tables/replica.ts:185–197](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/src/tables/replica.ts#L185-L197)、[server/src/tables/replica.ts:236–243](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/src/tables/replica.ts#L236-L243) 在无待上传项且基准等于远端时只查本地对象是否存在。测试直接修改本机 SQL 行值为 999，保留基准和游标，远端为 10。强制核对后仍为 999 / 10。这是故障注入，未发现普通编辑必然产生这种偏差。

分批比较本地规范化值的摘要，发现偏差先隔离未归属修改，再从权威记录恢复。测试缺行、多行、值损坏、合法待上传项及重复核对，记录扫描成本，避免每次启动全库重算。

### S13　同步轮次结束和逐项已确认需要不同信号

[server/core/sync.ts:302–309](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/core/sync.ts#L302-L309) 对超限文档产生通知。实测 1,048,577 字节文本未上传，返回 `noteTooBig` 且无顶层错误。[Ardelva/Notes/NotesStore.swift:1199–1242](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Notes/NotesStore.swift#L1199-L1242) 会更新完成计数和同步时间，也确实设置了错误提示。[Ardelva/Notes/NotesStore.swift:846–874](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Notes/NotesStore.swift#L846-L874) 对特定输入有额外内容检查。

这是语义风险，未证实 UI 始终误报成功。分别表达最近尝试、轮次完成、对象已确认、被阻塞和需人工恢复。测试正常文件与超限文件共存、批量删除等待批准、恢复稿及重启。可用对象应继续同步，被阻塞对象始终可定位和处理。

## 已有保护与剩余验证

| 路径 | 已核对的保护 | 后续检查 |
|---|---|---|
| 本机同步 | Web 写入前比较 generation，Apple 常规下载支持期望摘要。共享规则对远端删除和本机未提交改名加修改生成恢复提示 | 把同类保护覆盖到 409 路径，验证恢复入口可读、附件完整 |
| 录音 | Web [server/web/lib/recordingStore.ts:1–5](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/web/lib/recordingStore.ts#L1-L5) 以账号分区，[server/web/lib/meetings.ts:365–372](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/web/lib/meetings.ts#L365-L372) 发送前复核属主 | 补测多标签页、恢复上传和历史无属主队列 |
| 命令 | Apple [Ardelva/Notes/PdfExports.swift:56–59](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/Ardelva/Notes/PdfExports.swift#L56-L59) 使用已确认来源，文档发送入口已有前置校验 | 验证异步执行本身、取消、权限撤销、工具写回和回执重放 |
| 表格 | 逆向删列案例能拦截，企业表格另有 [server/web/ui/TeamSheet.tsx:325–328](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/web/ui/TeamSheet.tsx#L325-L328) 的提交路径 | 个人表格结论不能直接外推到企业表，需对企业权限、行版本和批量导入独立验证 |
| 派生信息 | 对照[动作核对表](personal-library-action-order.md)检查入口边界 | 邮件生成待办、会议结果、日历、记忆、向量重建、分享撤销、清缓存重建仍需三端联测。未测项不计为通过 |

## 回归顺序与复现记录

在 `server/` 下用 Node 24.22.3 执行 `node --import tsx --test --test-isolation=none --test-reporter=tap test/note-sync.test.ts test/replica.test.ts`，基线已有 **36 项通过、0 项失败**。独立反例依然复现，说明这组已有测试无法排除上述风险。Chromium 156 的隔离浏览器实验两次得到相同的 S01 结果。

1. 先在隔离环境用两个账号、两个假服务、两台逻辑设备和一台空白拉取端覆盖 S01–S04。每次记录对象 ID、版本、内容摘要、回收站、未确认队列和请求目标。跨身份测试仅用合成音频。
2. 对 S05–S11 在请求发出、服务器已提交但回包前、执行读取前分别暂停，插入另一端操作。交换提交顺序，重复请求并重启。每个失败均须保留用户输入和可操作的恢复指引。
3. 对 S12–S13 做副本故障注入及部分成功测试。随后用桌面和移动 Web、iOS、Mac 主应用、Mac 录音助手验收各自路径。生产数据及真实外部副作用不参与回归。
4. 基础夹具见 [server/test/note-sync.test.ts:1–15](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/test/note-sync.test.ts#L1-L15) 和 [server/test/replica.test.ts:1–15](https://github.com/asterayx/ardelva/blob/de1519a9e9e1b2aedb9f0586b12c64d6608c5c51/server/test/replica.test.ts#L1-L15)。本次为临时探针，仓库现有测试不自动包含上述新场景。后续修复应将相应反例固化为断言，先验证旧版失败，再验证修复与正常路径同时通过。

这份审查记录固定基线，不代表问题已修复。后续可按编号关联修复提交、测试和残余风险。
