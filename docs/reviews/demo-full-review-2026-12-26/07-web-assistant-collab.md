# 07　网页前端：助理与协作

基线：`demo@c53d311`。返回[总报告](../demo-full-review-2026-12-26.md)。

## 范围与方法

- 精读：`server/web/App.tsx`、`main.tsx`，`lib/` 的 `api.ts`、`store.ts`、`sync.ts`、`outbox.ts`、`delivery.ts`、`joinDelta.ts`、`chatRows.ts`、`runWatch.ts`、`drafts.ts`、`i18n.ts`、`attachments.ts`、`meetings.ts`、`recordingStore.ts`、`speechstream.ts`、`orgs.ts`、`libraryNavigation.ts`、`mail.ts`、`blobCache.ts`，`ui/` 的 `Chat.tsx`、`Conversations.tsx`、`KnowledgeAsk.tsx`、`Org.tsx`、`Settings.tsx`、`common.tsx`、`HtmlPreview.tsx`、`AppRun.tsx`、`Plan.tsx`，`markdown/Markdown.tsx`、`links.ts`、`split.ts`、`mermaid.ts`。部分阅读：`TeamSpaces.tsx`（权限段）、`Enterprise.tsx`、`LinkSharing.tsx`（前 200 行）、`AgentPanel.tsx`（前 120 行）、`ConfigEditors.tsx`，以及服务端 `runner.ts`、`mail/index.ts` 的相关段落。
- **没有读**：`Voice.tsx`、`dictationSession.ts`、`Sidebar.tsx`、`MobileMenu.tsx`、`CalendarSettings.tsx`、`MailSettings.tsx`、`MailSenders.tsx`、`MailCampaigns.tsx`、`LightApps.tsx`、`AppSharing.tsx`、`DocumentAccess.tsx`、`MemberTree.tsx`、`RosterEditor.tsx`、`TeamBatch.tsx`、`personalSync.ts`、`device*.ts`，以及 `LinkSharing.tsx` 200 行之后。语音听写、日历/邮件连接界面、成员批量编辑、导入导出这几块没有结论。
- 已运行：`tsc --noEmit -p tsconfig.web.json` 通过；9 个相关单测文件共 56 项全过（join-delta、delivery、chat-rows、chat-run-check、store-history、markdown-split、i18n、i18n-consistency、chat-files）。另写了两个临时脚本（未入库）：流式竞态复现、`t()` 词条覆盖扫描。没有启动浏览器。

## 总体评价

- **功能正确性**：发送链路扎实。消息 ID 幂等、回执只认服务端、outbox 持久化、详情请求按序号判新旧、切账号整页重载、多标签页用 `storage` 事件和 Web Locks 协调。XSS 防线完整：Markdown 不渲染原始 HTML，外站图片点击才加载，生成的 HTML 放沙盒 iframe，Mermaid 用 `strict`，分享页去掉链接和图片。主要缺口在流式续传的竞态、移动网页录音切后台、对话在别处被删后的界面状态。
- **性能**：流式增量按帧合并，Markdown 增量切块，消息只渲染最近 64 条并可分页，KaTeX、Mermaid、设置页按需加载。剩余问题是企业知识问答每个增量重渲染全部轮次、全部对话列表不虚拟化、每次路由切换重复请求组织目录。入口包 gzip 约 348 KB 已在 R08 记录，不重复。
- **易用性与可访问性**：加载、空、错误、重试状态普遍齐全，弹窗有焦点陷阱和 Esc 栈，设置页是规范的 tablist。短板是聊天流没有读屏宣告、危险确认框默认聚焦危险按钮、提示条 6 秒消失。
- **代码整洁**：`Chat.tsx`、`store.ts`、`sync.ts`、`outbox.ts` 注释充分、有测试。`Enterprise.tsx`、`KnowledgeAsk.tsx`、`TeamSpaces.tsx` 是另一种高密度写法，可读性明显更差。加载和提交的小 hook 重复了三套，WebSocket 事件没有类型。
- **i18n**：词典按领域分文件，三端一致性有测试，覆盖率高（5044 处调用只缺 23 个词条）。但 CI 不检查「每个 `t()` 都有英文」，`lib/` 里有大量未包 `t()` 的中文错误会直接显示给英文用户。

## 发现

| # | 级别 | 角度 | 位置 | 问题与触发条件 | 影响 | 建议 | 证据 | 旧问题 |
|---|---|---|---|---|---|---|---|---|
| W2-1 | P1 | 功能/流式 | `web/lib/joinDelta.ts:6,20`；`web/lib/store.ts:170-212`；`web/lib/outbox.ts:172-181`；`web/ui/Chat.tsx:578-589` | 刷新或重连后，对话详情请求在路上时到达的增量会丢：首次加载时 `messages[id]` 还不存在，直接 `continue`；重连时 `at > cur.length`，按缺口丢弃。详情回来后只重放消息事件，不重放增量，之后每个增量都有缺口，文字停在快照处直到这一步结束。`checkRun` 看到服务端仍在运行就返回，不会补拉。服务端 `live` 只存正文，刷新后思考文字一定为空。 | 长回答中途刷新、手机回前台、网络抖动后，画面停住并显示「N 秒未收到新进度」，而服务端其实在正常输出。用户容易误点停止。 | 详情在路上时按 messageId 暂存增量，应用详情后按 `at` 重放；或发现缺口时节流触发一次 `loadConversation`。服务端 `live` 同时保存思考文字。补一条和 `web-detail-race.test.ts` 同类的用例。 | 逻辑已用脚本复现（两种情形文字分别停在 "abc"、"abcdef"）；浏览器里竞态发生的频率未测 | 新 |
| W2-2 | P1 | 场景/录音 | `web/lib/meetings.ts:140-181,292-349`；`web/ui/notes/Meeting.tsx:251,312` | 网页录音不监听 `visibilitychange`、AudioContext `statechange`，也不申请 Wake Lock。手机浏览器切后台或锁屏后采集被挂起，界面计时用墙上时钟，仍在走。分段时间戳按采样数累加（`segAt += duration`），恢复后所有段的时间整体偏早。只监听了麦克风的 `ended`。 | 用户以为在录，实际缺一段；转写时间轴和日程对不上。Android 壳有前台服务，iOS App 走原生，受影响的是 iOS Safari、Android Chrome 的网页和 PWA。 | 监听 `statechange` 和 `visibilitychange`：挂起时明确提示「录音已暂停」，恢复时把 `segAt` 重新对齐到 `Date.now()` 并尝试 `ctx.resume()`；录音期间申请 `navigator.wakeLock`；计时改用已采集时长。 | 静态阅读；`web-acceptance.md:84` 写明「后台挂起未实测」，真机行为待验 | 旧文档列为未测，本次给出代码证据 |
| W2-3 | P2 | 功能 | `web/lib/store.ts:222-228`；`web/ui/Conversations.tsx:363-368,468` | 正在打开的对话在另一台设备被删除：`conversation_deleted` 清掉 `messages[id]`，但加载 effect 只依赖 `[id, attempt]` 不会重跑，`loading` 条件恒为真。 | 页面一直显示「正在加载…」，输入框仍可用，再发消息会发往已删除的对话。 | 订阅「对话不在列表里且已加载完」的状态，切到「对话不存在」页，或直接跳回 `/chats`。 | 静态阅读 | 新 |
| W2-4 | P2 | 功能/鉴权 | `web/App.tsx:183-190,214-217`；`web/lib/api.ts:215,240,270` | 会话过期后任意 401 触发 `reset()`，固定 `location.replace("/")`。登录页用 `location.pathname` 作回跳地址，此时已是 `/`。 | 过期后重新登录回不到原来的笔记、对话或空间。 | 重置前把当前地址存进 sessionStorage，登录成功后恢复。 | 静态阅读 | 新 |
| W2-5 | P2 | 可访问性 | `web/ui/Chat.tsx:371-432` | 消息区没有 `role="log"` 或 `aria-live`。新回答、工具确认卡片、「思考中」状态都不向读屏宣告。 | 读屏用户不知道回答已开始、已结束，或正在等自己确认。不满足 WCAG 4.1.3。 | 加一个常驻的隐藏 live region，只在一步结束时宣告「助理已回复」和首句，出现确认卡片时宣告；不要逐 token 宣告。 | 静态阅读 | `full-code-review.md` 11 节泛称「缺读屏报告」，这里给出具体位置 |
| W2-6 | P2 | 工程/监控 | `web/App.tsx:75,112`；`web/ui/Chat.tsx:440` | 错误边界只 `console.error`。全仓 web 没有 `window.onerror`、`unhandledrejection`、Web Vitals 或任何上报。 | 线上白屏、分块加载失败、未处理的拒绝完全不可见。 | 在不违反「数据不出域」的前提下，上报到本部署的一个接口（只含堆栈、版本、路由，可用环境变量关闭），写进 `ardelva.env.example`。 | 静态阅读 | 新 |
| W2-7 | P2 | 功能/性能 | `web/ui/KnowledgeAsk.tsx:88-125,138-143` | 企业知识问答走一次性的 NDJSON 流，刷新或断线后这一轮只剩「本轮未完成，可重新提问」，无法续看。每个增量 `setDraft` 后重建全部 `messages` 对象，`MessageRow` 的 memo 失效；`wrapMessage` 每次新建 Provider 的值，所有代码块、表格跟着重渲染。 | 长答案中途断开要重问，重复消耗模型费用。历史轮次多时流式输出掉帧。 | `messages` 用 `useMemo`（已完成轮次和草稿分开），Provider 的值保持稳定；中期把问答并入对话的续传机制。 | 静态阅读 | 续传部分和 R10 相关；重渲染是新问题 |
| W2-8 | P2 | i18n | `web/ui/Org.tsx:198`；`web/ui/AgentPanel.tsx`、`Notes.tsx`、`Tables.tsx` 等；`web/lib/personalSync.ts`、`replicaNotes.ts`、`deviceCore.ts`、`compose.ts`、`api.ts:174-212` | 19 个真实界面词条没有英文，例如「无法连接服务器，请检查网络后重试。」「删除视图「{name}」？」「保存失败，请重试」。`Org.tsx:198` 的「继续企业初始化」没包 `t()`。`lib/` 里 60 多处 `throw Error("中文")` 经 `errorText` 直接显示。`KnowledgeAsk.tsx:161,214`、`AppRun.tsx:172`、`Enterprise.tsx:152` 的日期没传 `locale`。 | 英文界面在离线页、删除视图确认、同步错误等关键位置出现中文。 | 给 `i18n-consistency.test.ts` 加一条「所有 `t`/`tx` 字面量都在词典里」；lib 层错误统一包 `t()` 或用错误码；日期统一用 `formatTime`。 | 脚本扫描加静态阅读 | 新 |
| W2-9 | P2 | 整洁 | `web/ui/Enterprise.tsx:21-44`；`web/ui/TeamSpaces.tsx`（1700 行）；`web/ui/Org.tsx:19,30`、`TeamSpaces.tsx:101,136`、`ConfigEditors.tsx:204` | `EnterpriseSetup` 把 setter 命名成 `move`、`teams`、`list`、`pick`、`review`、`copy`、`wait`、`warn`、`version`、`commit`，一行多个 `useState`。`TeamSpaces.tsx` 一个文件承担路由、目录、权限、评论、新建。`useAct`、`useLoad`、`useData`、`useAction` 重复三套且行为有差别。`catch → setError(errorText(e))` 同款写法 52 处。 | 企业侧是权限敏感代码，却最难评审；修一处要改三处。 | 抽出 `lib/useRequest.ts` 和 `useAction`；`TeamSpaces` 按 Library、Room、Access、Detail、Discussion 拆文件；setter 改回 `setX` 命名。 | 静态阅读 | 新 |
| W2-10 | P2 | 类型安全 | `web/lib/sync.ts:199-200`；`web/lib/mail.ts:4`；`server/src/protocol.ts` | WebSocket 事件 `handle(ev: any)`，protocol 里没有服务端事件的联合类型。`MailAccount` 等类型手抄。 | 服务端改事件字段时前端不报错。W2-1 涉及的 `delta.at`、`hello_ack.resync` 都没有类型保护。 | 在 `protocol.ts` 定义判别联合，runner 的 `emit` 和前端 `handle` 共用；邮件类型改为 `import type`。 | 静态阅读 | 新 |
| W2-11 | P3 | 性能 | `web/ui/Conversations.tsx:207-227`；`web/lib/store.ts:113-148` | `/chats` 把全部对话读完并全部渲染，没有虚拟化。每来一条消息都会对整个列表排序和 map。 | 对话上千的重度用户打开列表慢。 | 每组先显示 N 条再展开，或虚拟滚动；只在 `updatedAt` 变化时重排。 | 静态阅读 | R08 同类，对话列表未被点名 |
| W2-12 | P3 | 上传 | `web/lib/attachments.ts:27-34`；`server/src/attach/index.ts:76` | 附件不在本地检查大小，超过 50 MiB 的文件整份上传完才收到 413。 | 弱网下白传几分钟。 | 在 `add()` 里先比较 `file.size`。 | 静态阅读 | 新 |
| W2-13 | P3 | 易用性 | `web/ui/Chat.tsx:932-945,1000-1010` | 输入框草稿只存文字，已上传解析好的附件只在组件 state 里。刷新或切对话再回来，附件就没了。 | 扫描件要等几十秒解析，丢了要重传。 | 把已就绪的附件元数据一起写进草稿槽。 | 静态阅读 | 新 |
| W2-14 | P3 | 易用性 | `web/ui/Conversations.tsx:469` | 停止生成不处理失败，也没有「正在停止」的状态。 | 用户反复点停止，模型继续计费。 | 捕获后提示；按钮进入停止中状态，直到 run 清空。 | 静态阅读 | 新 |
| W2-15 | P3 | 可访问性 | `web/ui/common.tsx:115,144` | 危险确认框的 `autoFocus` 在确认按钮上，回车即执行。 | 键盘用户误删。 | `danger` 时把 `autoFocus` 给取消按钮。 | 静态阅读 | 新 |
| W2-16 | P3 | 可访问性 | `web/ui/common.tsx:291-325` | `ToastHost` 列表为空时返回 null，live region 和内容同时插入，部分读屏不会播报。错误提示 6 秒后消失，没有悬停暂停。 | 不满足 WCAG 2.2.1、4.1.3。 | 容器常驻；错误类不自动消失，或在悬停、聚焦时暂停。 | 静态阅读 | 新 |
| W2-17 | P3 | 性能 | `web/ui/Enterprise.tsx:396-415` | `useDirectory` 依赖 `location`，每次路由切换都重新请求 `/orgs`。一次失败就把值置为 null，要等下次导航才恢复。 | 每次点击多 1–2 个请求；偶发失败让侧栏的企业目录消失。 | 先用旧数据再后台刷新，失败保留旧值并退避重试。 | 静态阅读 | 新 |
| W2-18 | P3 | 兼容 | `web/lib/api.ts:131,138-144`；`web/lib/meetings.ts:63`；`web/lib/personalSync.ts:80`；`web/ui/QuoteStatus.tsx:21` | `api.ts` 写了 `timedRequest` 兼容没有 `AbortSignal.timeout` 的旧 Safari，但退出登录、录音分片上传、个人库同步仍直接调用它。 | 在那些浏览器上退出会抛 TypeError，录音分片无限重试。 | 统一用 `timedRequest`，或删掉兼容层并声明最低版本。 | 静态阅读 | 新 |
| W2-19 | P3 | 易用性/管理 | `web/ui/TeamSpaces.tsx:1000-1004,1037-1046,1050-1100` | 拒绝访问申请走 `save(…, "remove")`，确认框标题是「移除授权」。「允许阅读」和「拒绝」按钮不随 `busy` 禁用。授权只能逐个保存，没有搜索和批量。 | 200 人的组织配权限要点很多次，文案和动作不一致。 | 拒绝用独立文案；行内直接改角色；对象选择支持多选和搜索。 | 静态阅读 | 新 |
| W2-20 | P3 | 内存/请求 | `web/lib/store.ts:20,222`；`web/lib/sync.ts:231-240` | 打开过的对话消息永久留在 store 里。每次带 `resync` 的握手会对所有打开过的对话各发一个详情请求。 | 长时间不关的标签页内存只增不减；重同步时请求成倍。 | LRU 只保留最近 N 个对话；重同步只拉当前对话。 | 静态阅读 | 新 |

## 典型场景走查

1. **新用户注册后的首次对话**：能走通。宽屏默认进今日手帐，不是对话，新用户第一眼看不到助理。没配模型时要发一条消息才知道，错误条带「设置 → 模型服务商」链接，可恢复。没有首次引导。
2. **对话中上传 PDF 提问，流式中途刷新**：上传有进度、解析中状态、失败重试、可取消；消息幂等，刷新后服务端继续运行。卡点：W2-1（刷新后文字可能冻结到这一步结束）、W2-13（没发出的附件丢失）、W2-12（超大文件传完才报错）。
3. **管理员邀请成员并调整空间权限**：邮箱邀请和邀请链接都能走通。卡点：邮箱邀请不发任何通知，要线下告诉对方去「设置 → 组织」接受；空间授权逐个操作（W2-19）；被调整权限的成员界面不会实时变化（服务端仍会拦截）。
4. **手机上录会议，中途切后台**：Android 壳和 iOS App 不受影响。手机浏览器走不通（W2-2）。已切下的分段有 IndexedDB 补传，这部分可靠。
5. **切换个人库和企业库**：选择按账号存组织 ID，`personalPath` 把个人和企业数据的请求路径分开。卡点：W2-17。

## 行业最佳实践差距

| 实践 | 现状 | 差距 | 优先级 |
|---|---|---|---|
| 流式恢复（刷新后续看） | 服务端有 live 文字和偏移 | 客户端在竞态窗口丢增量后无法自愈；知识问答完全不可续 | 高 |
| 错误边界与前端监控 | 页面级、行级、根级边界齐全 | 完全没有上报（W2-6） | 高 |
| 消息编辑、重新生成、分支 | 只有出错后的「重试」和「继续」 | 不能编辑已发消息、不能重新生成、没有分支 | 中 |
| 引用溯源 | 企业问答有来源按钮和版本号 | 个人对话正文没有行内引用标注 | 中 |
| 停止生成 | 有按钮，队列插话设计好 | 无「停止中」状态和失败反馈 | 中 |
| 首屏性能 | 入口 gzip 约 348 KB，空闲时预取笔记页 | `App.tsx` 静态引入 `LinkSharing`、`Enterprise`、`Conversations`→`Chat`→`Markdown` 整条链；没有线上 Web Vitals | 中 |
| WCAG 2.2 AA | 焦点陷阱、Esc 栈、tablist、`aria-current` 做得好 | 聊天流无 live region、危险默认焦点、提示条时限；没有读屏实测 | 中 |
| 国际化完整性 | 中英双语、三端一致性测试 | 缺「词条全覆盖」的自动检查，lib 层错误未翻译 | 中 |
| 协作通知（邀请邮件） | 应用内接受邀请 | 不发邮件或推送；可做成可配置的 SMTP 或 Webhook | 中 |
| 回答反馈（赞/踩） | 没有 | 缺少质量信号入口 | 低 |
| 管理后台批量操作 | 逐个改角色、逐个授权 | 没有批量改角色、权限矩阵视图 | 低 |
| 账号数据可携带 | 对话可存为笔记、文件可下载 | 网页里没找到整账号导出或注销入口 | 低 |

## 待验证的疑点

1. **上游 401 误触发全局登出**：`server/src/mail/index.ts:967` 把 `GoogleError.status` 原样作为 HTTP 状态返回，Gmail 授权失效时是 401；前端 `api.ts:215` 把任何 401 当成会话失效。`checkAll` 内部按账户捕获了错误，没找到实际能触发的路径。`llm/catalog.ts:22` 已对同类问题做了防护，建议邮件路由同样映射。
2. **W2-1 的实际发生率**：取决于 HTTP 详情和 WebSocket 增量的到达顺序，需要用「延迟详情响应」的 Playwright 用例量化。
3. **W2-2 的各平台行为**：iOS Safari、Android Chrome、PWA 挂起 AudioContext 的时机不同，需要真机确认。
4. **邀请结果提示**：`Org.tsx:416` 把所有 `skipped` 都说成「已经是成员」，没核对服务端 `skipped` 是否还包含无效邮箱或已邀请。
5. **`HtmlPreview.tsx:15` 的沙盒带 `allow-popups-to-escape-sandbox`**：模型生成的页面可以打开不受沙盒限制的新窗口，可能被用来做钓鱼跳转，建议评估是否必须保留。
6. **多标签页同时打开同一个运行中的对话**：两页都会执行设备工具，靠 `requestId` 幂等；没有验证本机笔记写入的并发去重。
