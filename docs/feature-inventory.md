# 功能清单与测试覆盖

2026-12-20 · 依据代码 `344a95e9`（服务器接口、网页路由、内置网页登记、原生页面和测试文件逐一梳理）。这是全量测试的底表：每一行是一个用户能用到的功能，标明在哪些端有、界面由谁实现、现有自动测试和 CI 覆盖、缺口和优先级。界面和性能的检查规则在后两节，对所有行通用。

端：**W** 网页 · **i** iPhone/iPad · **M** Mac（Mac Catalyst，和 iOS 同一个 App） · **Win** Windows 壳 · **A** Android 壳。Windows、Android 是网页的壳（连接页、托盘或返回键、通知、系统浏览器登录），功能跟着网页走，只在 P 节单列。

界面实现：**原生** SwiftUI · **内置** App 里的内置网页（`server/web/embed`，路径见括号）· **网页** 只在浏览器里。

CI：**推送** 每次推送和每晚全量跑（`.github/workflows/server.yml`，按组见 `server/scripts/ci-checks.sh`）· **Apple** `apple.yml` / `logic.yml`，只在改了 Apple 相关路径时跑 · **手动** 有脚本但要人工触发 · **无** 没有自动测试。

优先级：**P0** 核心场景，先测 · **P1** 常用 · **P2** 其余 · **暂不测** 这一轮不测（J2 群发、J3 潜客挖掘）。

## A. 登录、账号和设备

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| A1 | OIDC 登录、退出、登录失败提示 | W i M Win A | 网页 `Login`；原生 `SignInGate`、`CloudSettingsView`（ASWebAuthenticationSession + PKCE） | auth-e2e.mjs（模拟 IdP）、web-session.mjs | 推送 | 原生登录流程只有 CI 不跑的 UI 走查 | P0 |
| A2 | 访问令牌登录（私有化部署） | W i M | 网页 `?login=token`；原生令牌输入 | selfhost-e2e.mjs | 手动 | — | P0 |
| A3 | 跨端接力（App 打开网页设置） | i M | 原生 `WebSettingsRow` + `/api/handoff` | auth-e2e.mjs（接口） | 推送 | 原生一侧无测试 | P1 |
| A4 | 已登录设备、踢出会话 | W i M | 网页 设置·账号；原生 服务器与账号 | auth-e2e.mjs | 推送 | — | P1 |
| A5 | 凭据按服务器隔离（换域名、换账号） | i M | 原生 | CloudAccountTests.swift | Apple | — | P0 |
| A6 | 演示站只读访客（demo SSO） | W | 网页 `DemoWorkspace` | demo-sso.mjs、auth-e2e `--demo` | 推送 | — | P2 |

## B. 助理对话

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| B1 | 对话列表（分组、搜索、筛选、回收站、未读、运行中） | W i M | 网页 `Conversations`；原生 `ConversationsView` | e2e.mjs（接口）、ConversationCacheTests.swift | 推送、Apple | 两端列表界面都没有浏览器或模拟器测试 | P0 |
| B2 | 发送、流式回复、思考过程、取消、重试、断线续传 | W i M | 网页 `Chat`；原生 `ChatView` | e2e.mjs（约 40 步，模拟模型）、assistant-retry.mjs、runner-* 单测、ChatHistoryTests.swift | 推送、Apple | 网页聊天页的浏览器测试 chat-e2e.mjs 不在 CI | P0 |
| B3 | 工具调用展示、审批、外部内容后的确认 | W i M | 网页；原生 `ApprovalView`、`ToolPresentation` | e2e.mjs（审批、taint guard、外泄防护） | 推送 | `ToolPresentation.swift` 无用例；两端工具名显示的一致性没有检查 | P0 |
| B4 | 附件、图片、文件卡片、HTML/SVG 预览、全屏 | W i M | 网页 `HtmlPreview`、`BrowserFullscreen`；原生 `FileCard`、QuickLook | e2e.mjs、preview-png.mjs | 推送 | browser-fullscreen.mjs 不在 CI | P1 |
| B5 | 思考强度、模型选择 | W i M | 网页 `Effort`；原生 | effort.test.ts、llm-budget.test.ts | 推送 | — | P1 |
| B6 | 对话分享、存到笔记 | W i M | 网页 `ShareDialog`、`SaveToNote`；原生 `ShareLinksSheet`（内置 `/links`） | links-e2e.mjs、links-web.mjs | 推送 | — | P1 |
| B7 | 语音对话（全屏、可打断）、语音输入、朗读 | i M（W 只有语音输入） | 原生 `VoiceModeView`、`SpeechInput`、`TTSPlayer`；网页 `MicButton` | e2e.mjs（ASR、TTS 接口） | 推送 | 原生语音对话无测试 | P1 |
| B8 | 快捷助手：翻译、问答、网页写作 | W i M | 网页；原生 `TranslateSheet`；Siri `TranslateTextIntent` | assist.test.ts、e2e.mjs | 推送 | — | P2 |
| B9 | 运行统计、API 调用日志 | W i M | 内置 `/stats` | screens-e2e.mjs、e2e.mjs | 推送 | — | P2 |
| B10 | 助理工具（68 个，见附录） | 服务器 | — | tools、devicetools、sandbox 等单测，e2e.mjs | 推送 | 设备工具（日历、提醒、定位、剪贴板）在原生一侧无测试 | P0 |

## C. 个人知识库：笔记、手帐、待办

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| C1 | 笔记编辑（实时预览、编辑栏、斜杠命令、选中格式条） | W i M | 网页 `NoteEditor`；App 内置 `editor.html` | notes.test.ts、note-* 单测、embed-e2e.mjs、notes-ui.mjs | 推送 | — | P0 |
| C2 | 保存、版本冲突（409）、三方合并、冲突副本 | W i M | 网页 `ConflictMerge`；原生 `ConflictCopiesBar` | notes.test.ts、web-concurrency.mjs、NoteSyncTests.swift | 推送、Apple | — | P0 |
| C3 | 文件树、移动、重命名、新建页面、回收站、历史版本 | W i M | 网页 `Tree`、`MoveTo`、`Trash`、`HistoryModal`；原生 `NotesFolderView` 等 | notes.test.ts、folder-ui-e2e.mjs、SidebarPagesTests.swift | 推送、Apple | 原生文件树操作无测试 | P0 |
| C4 | 搜索、快速打开（⌘K）、标签、反向链接 | W i M | 网页 `Palette`；原生 `QuickOpenSheet`、`TagsView` | notes.test.ts、NoteIndexTests.swift | 推送、Apple | 快速打开界面无测试 | P0 |
| C5 | 属性、页面类型、模板、图标、大纲 | W i M | 网页 `Properties`、`Templates`、`Outline`；原生对应 sheet | note-pages、note-structure 等单测；Properties/Template/Structure/Pages FixtureTests | 推送、Apple | — | P1 |
| C6 | 查询块（页面、待办、日历、网络） | W i M | 网页；内置 editor 由 App 回答 | note-calquery、note-pages 单测；CalendarQuery/Pages FixtureTests | 推送、Apple | — | P1 |
| C7 | 今日手帐、随手记、灵感 | W i M | 手机资料首页右上角；原生 `NoteJournal` | notes.test.ts、inspiration.mjs、JournalTests.swift | 推送、Apple | — | P0 |
| C8 | 待办（GTD、重复、到期、邮件转待办） | W i M | 内置 `/plan/todo`、`/plan/mail`（离线） | note-todo 单测、screens-e2e.mjs、TodoFixtureTests.swift | 推送、Apple | plan-mail.mjs 不在 CI；原生到期提醒无测试 | P0 |
| C9 | 离线编辑和同步（App 本机库、网页本机库） | W i M | 原生 `LocalNotesAPI`、`NoteSync`；网页 `ReplicaStatus` | note-sync、local-notes、replica 单测；personal-storage-audit、ssot-recovery、recovery-e2e；NoteSync/LocalNotes Tests | 推送、Apple | 真机断网、切后台的场景只能手动 | P0 |
| C10 | 导入（Markdown、docx、zip、文件夹）、剪藏、对话转笔记 | W i M | 网页；原生拖放、`.md` 打开方式、分享扩展 | importer.test.ts、local-folder.mjs、e2e.mjs | 推送 | 原生拖放和「打开方式」无测试 | P1 |
| C11 | 导出 PDF、打印排版 | W i M | 网页 `PrintNote`；原生 `NotePDF` | pdf-export、note-print 单测；selfhost-e2e（容器内 Chromium） | 推送、手动 | — | P1 |
| C12 | 写作助理（读网页、逐段翻译、分章写作） | W i M | 网页 `WritingAssistant`；内置 `/note-writing`（离线） | compose.test.ts、library-templates.mjs | 推送、无 | `/note-writing` 不在 screens-e2e；library-templates.mjs 不在 CI | P1 |
| C13 | 笔记助理面板（随页面带上下文） | W i M | 网页 `AgentPanel`；原生 `NoteAgentSheet` | e2e.mjs（选区修改、文件夹范围） | 推送 | 两端面板界面无测试 | P1 |
| C14 | 翻译笔记、AI 改写 | W i M | 网页 `TranslateNote`；原生 | note-aiedit.test.ts | 推送 | — | P2 |
| C15 | 品牌规范、Logo | W i M | 网页 `BrandSettings`；内置 `/settings/brand` | brand-choice、default-brand 单测、NoteBrandSelectionTests.swift | 推送、Apple | brand-*.mjs 不在 CI | P2 |

## D. 计划和日历

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| D1 | 今天（日程 + 待办 + 快速添加） | W i M | 网页 `Plan`；原生 `PlanView`、`TodayWideView` | plan.test.ts | 推送 | plan-web.mjs 不在 CI；原生页无测试 | P0 |
| D2 | 日历日/周/月视图、时间网格、拖待办进时间格 | W i M | 网页 `CalendarPage`；原生 `CalendarAgendaView`、`TimeGrid`、`MonthBoard`；内置 `/plan/calendar` | calendar.test.ts、plan-review.test.ts、screens-e2e.mjs | 推送 | 原生时间网格无测试；plan-visual.mjs 只截图 | P0 |
| D3 | 新建、编辑日程（重复、提醒、时区） | W i M | 内置 `/plan/occurrence`（离线） | calendar.test.ts、screens-e2e.mjs | 推送 | — | P0 |
| D4 | Ardelva 当 CalDAV 服务器（系统日历订阅、每台设备一个密码、.mobileconfig） | W i M + 系统日历 | 网页 `CalendarDevices` | dav、dav-map 单测、dav-web.mjs、selfhost-e2e | 推送、手动 | iPhone 真机订阅 home.ardelva.com 未测 | P0 |
| D5 | 连接外部日历（Google、iCloud、飞书、CalDAV、ICS 订阅） | W | 网页 `CalendarSettings` | calendar.test.ts（假服务） | 推送 | 真实账号只能手动 | P1 |
| D6 | 忙闲、找空档、邀请回复 | W i M | 网页；助理工具 | calendar.test.ts、plan.test.ts | 推送 | — | P1 |
| D7 | 系统日历和提醒事项（EventKit） | i M | 原生 `EKEventViewController`、设备工具 | 无 | 无 | 全部无测试 | P1 |

## E. 表格

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| E1 | 个人表格（列、行、排序、公式） | W i M | 网页 `Tables`、`TableGrid`；内置 `tables.html` | datatables.test.ts、embed-e2e.mjs | 推送 | web-grid.mjs（键盘、行高）不在 CI | P1 |
| E2 | 视图、分组、图表 | W i M | 网页 `DataView`、`ChartDialog` | views.test.ts | 推送 | — | P1 |
| E3 | 导入 CSV/Markdown、导出 xlsx/csv | W i M | 网页 `ImportDialog` | datatables.test.ts、export.test.ts | 推送 | — | P1 |
| E4 | 历史、恢复、AI 填格建议、表格助理 | W i M | 网页 `TableAgent`；原生 `TableAgentSheet` | datatables.test.ts | 推送 | 原生表格助理无测试 | P2 |

## F. 记忆和检索

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| F1 | 记忆（关于你、工作知识、修改记录、待确认、撤销） | W i M | 内置 `/memory`；原生 `MemorySettingsView` | memory.test.ts（33）、memory-* 单测、screens-e2e.mjs | 推送 | — | P0 |
| F2 | 每轮自动提取、页面修改建议 | W i M | 网页；原生 `NoteSuggestions` | memory.test.ts、memory-suggestions.test.ts | 推送 | — | P0 |
| F3 | 个人检索（笔记、对话片段、附件；向量 + 重排） | 服务器 | — | mrag-*.test.ts、rag-index 等 | 推送 | 召回质量只有手动的 live 测试 | P0 |
| F4 | 语音词库 | W i M | 网页 `SpeechVocabulary` | org-vocabulary.test.ts | 推送 | web-vocabulary.mjs 不在 CI | P2 |
| F5 | 重建索引、整理、迁移、清空 | W | 网页 `SearchIndexPanel` | memory.test.ts | 推送 | — | P2 |

## G. 企业

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| G1 | 创建组织、邀请（邮箱、链接）、加入 | W i M | 网页 `Org`、`JoinPage`；内置 `/enterprise` | org-e2e.mjs、org-web-e2e.mjs | 推送 | `/enterprise` 不在 screens-e2e | P0 |
| G2 | 成员、角色、组、移出和恢复 | W i M | 网页 `Org`；内置 `/org/o-…` | org-e2e.mjs、org-membership.test.ts | 推送 | — | P0 |
| G3 | 空间（建、归档、父级、置顶）和空间成员 | W i M | 网页 `TeamSpaces`；内置 `/spaces` | spaces-e2e.mjs、enterprise-web.mjs | 推送 | — | P0 |
| G4 | 空间和单篇文档授权、访问申请 | W i M | 网页 `DocumentAccess` | discussion-access、company-skills、company-search 单测，enterprise.mjs | 推送 | — | P0 |
| G5 | 企业文档编辑、版本、回收站 | W i M | 网页 `NetworkNote`；原生开窗 `WebScreenView` | spaces-e2e.mjs、space-versions-prune.test.ts | 推送 | team-document-menu.mjs 不在 CI | P0 |
| G6 | 团队表格（列、批量、视图、日历、洞察） | W i M | 网页 `TeamSheet` 等 | datatables.test.ts、team-crm.mjs、team-web.mjs、team-company.mjs | 推送 | — | P1 |
| G7 | 讨论、评论、动态、通知 | W i M | 网页 `TeamActivity`、`TeamAssistant` | spaces-e2e.mjs、discussion-access.test.ts | 推送 | — | P1 |
| G8 | 企业问答（检索方式、来源、对照） | W i M | 网页 `KnowledgeAsk`、`CompareEvidence` | rag-web.mjs、knowledge-history.test.ts、mrag-org.test.ts | 推送 | 召回质量只有手动 live 测试 | P0 |
| G9 | 私人助理检索企业库（`company_search`），那一轮不进个人片段和记忆 | W i M | 「查找企业资料」 | company-search.test.ts、memory.test.ts、mrag-scale-secure/coordinator.mjs | 推送（coordinator 手动） | 没有端到端测试 | P0 |
| G10 | 团队记忆审批、事实时效 | W i M | 网页 `TeamFactPolicy` | spaces-e2e.mjs、organization-facts.test.ts | 推送 | team-facts-web.mjs 不在 CI | P1 |
| G11 | 企业技能、品牌规范 | W i M | 网页 `SkillsPage` | company-skills.test.ts | 推送 | — | P1 |
| G12 | 组织模型和服务配置、策略 | W i M | 网页 `OrgConfigSections` | org-e2e.mjs、org-overlay.test.ts | 推送 | — | P1 |
| G13 | 用量、配额、审计日志（CSV）、管理中心、索引状态 | W i M | 网页 `UsageTab`、审计页签、`Center` | org-e2e.mjs | 推送 | — | P2 |

## H. 附件和文件

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| H1 | 上传附件、解析（Office、PDF、zip、OCR） | W i M | 网页；原生 PhotosPicker、fileImporter、`AttachmentStore` | attach.test.ts、e2e.mjs | 推送 | drop-attachments.mjs、note-attachments-web.mjs 不在 CI | P1 |
| H2 | 文件预览（PDF 等）、阅读批注 | W i M | 网页 `DocumentPreview`、`ReadingNotes` | pdf.test.ts、preview-png.mjs | 推送 | document-preview.mjs、document-attachments.mjs 不在 CI | P1 |
| H3 | 生成文件（docx、pptx、xlsx、html、md、zip） | 服务器 i M | 原生 `Export/*` | export.test.ts（用 Python 库回读）、SharedLogicTests.testZipCRC | 推送、Apple | 原生导出只有 ZIP 校验 | P1 |
| H4 | Python 沙盒（`run_python`） | 服务器 | — | sandbox.test.ts（假沙盒）、selfhost-e2e | 推送、手动 | 多次运行后卡住的问题未修（另有任务卡） | P1 |

## I. 会议和语音

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| I1 | 会议录音、切段、断网重传、导入音频或转写 | W i M | 网页 `MeetingBar`；原生 `MeetingBar`、`BackgroundUpload` | meetings.test.ts、web-meeting.mjs、SpeechCutterFixtureTests.swift | 推送、Apple | 原生后台录音无测试 | P1 |
| I2 | 转写、整理笔记、实时字幕 | W i M | 网页；内置 `speech.html` | speech-stream、livealign 单测 | 推送 | — | P1 |
| I3 | 听写（编辑器和输入框） | W i M | 网页 `dictation`；原生 `DictationMic` + 内置 `speech.html` | dictation-revision.test.ts、embed dictation-replay | 推送 | — | P1 |
| I4 | Mac 菜单栏录音助手（ArdelvaRecorder：双路录音、会议检测、上传队列） | M | 原生（独立 target） | 无 | 无 | 全部无测试 | P2 |

## J. 邮件

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| J1 | 邮箱账户（IMAP、Gmail）、收信、分拣 | W | 网页 `MailSettings` | mail.test.ts（IMAP 假服务）、selfhost-e2e「mail ok」 | 推送、手动 | 浏览器测试不在 CI | P2 |
| J2 | 群发活动、退订、打开追踪、事件回调 | W | 网页 `MailCampaigns` | campaigns.test.ts、smartlead.test.ts | 推送 | web-campaigns.mjs 不在 CI | 暂不测 |
| J3 | 潜客挖掘（Apollo） | 服务器 | 助理工具 | — | 无 | 无测试 | 暂不测 |

## K. 定时任务

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| K1 | 定时任务（每天、每周、每月、间隔、一次；立即运行；通知） | W i M | 内置 `/tasks` | tasks.test.ts、e2e.mjs、web-workflows.mjs、screens-e2e.mjs | 推送 | — | P1 |

## L. 分享链接

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| L1 | 分享笔记、对话、表格（三种方式、轮换、撤销） | W i M | 网页 `SharePanel`；内置 `/links` | share-content.test.ts、links-e2e.mjs、links-web.mjs（三种浏览器） | 推送 | — | P1 |
| L2 | 未登录阅读页、登录后回到原链接 | W | 网页 `SharedReader` | link-access.mjs、links-web.mjs | 推送 | — | P1 |
| L3 | 组织分享管理 | W | 网页 `OrgShares` | org-e2e.mjs | 推送 | — | P2 |

## M. 设置和配置

| 编号 | 功能 | 端 | 界面 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|---|---|
| M1 | 模型服务商、外部服务（语音、搜索、提取、地图、向量、重排、朗读） | W i M | 网页 `ConfigEditors`；内置 `/settings/providers`、`/settings/services/*` | model-presets、default-search 等单测，screens-e2e.mjs | 推送 | app-settings-e2e.mjs 不在 CI | P0 |
| M2 | 自定义工具、MCP 服务器 | W i M | 网页 `ToolsSection`、`MCPSection`；原生 `ToolsView` | tools.test.ts（MCP 假服务） | 推送 | 原生编辑页无测试 | P2 |
| M3 | 外观、界面语言、阅读字体 | W i M | 网页 `AppearanceSection`；原生 `LanguageSection` | i18n-consistency.test.ts | 推送 | 英文界面没有端到端检查 | P1 |
| M4 | 技能（内置、导入、更新） | W i M | 内置 `/skills` | skills.test.ts、screens-e2e.mjs | 推送 | — | P2 |
| M5 | 设置分栏（宽屏 8 栏、手机一整页） | i M | 原生 `SettingsRoot` | 无 | 无 | 原生设置无测试 | P1 |

## N. Apple 系统能力

| 编号 | 功能 | 端 | 现有自动测试 | 缺口 | 优先级 |
|---|---|---|---|---|---|
| N1 | 远程推送（点开进对话或笔记）、本地通知 | i M | 无 | 全部无测试 | P1 |
| N2 | 小组件（今天的待办、常用入口） | i | SharedLogicTests（数据分组） | 小组件界面无测试 | P2 |
| N3 | 分享扩展（总结、翻译、提问、存入笔记库） | i | SharedLogicTests（Inbox） | 扩展流程无测试 | P1 |
| N4 | 翻译扩展 | i | 无 | 无测试 | P2 |
| N5 | Siri / 快捷指令 | i M | 无 | 无测试 | P2 |
| N6 | Spotlight（默认关、按账号隔离、退出时清空） | i M | 无 | 无测试 | P2 |
| N7 | `ardelva://` 链接路由、`.md` 打开方式、「文件」App 共享 | i M | 无 | 无测试 | P1 |
| N8 | 定位、地点搜索、路程估算（含坐标转换） | i M | 无 | 无测试 | P2 |
| N9 | 后台上传、进后台同步 | i M | 无 | 无测试 | P1 |

## O. Mac 专属

| 编号 | 功能 | 现有自动测试 | 缺口 | 优先级 |
|---|---|---|---|---|
| O1 | 菜单栏命令和快捷键（⇧⌘N、⌥⌘N、⇧⌘D、⌘K、⇧⌘O、⌘,、⌘[ ⌘]、⌥⌘1–3） | 无 | 无测试 | P1 |
| O2 | 后退、前进按钮和历史 | 无 | 无测试（最近改过样式） | P1 |
| O3 | 知识库文档单独开窗、拖放文件 | LibraryLevelTests（部分） | 多窗口无测试 | P2 |
| O4 | Mac 字号 1:1、编辑栏在顶上、回车发送、PDF 用默认程序打开 | DesignTokenTests（字号来源） | 行为无测试 | P1 |

## P. Windows 和 Android 外壳

| 编号 | 功能 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|
| P1 | 连接页、更换服务器、系统浏览器登录 | Windows `cargo test`；Android ShellTest.java | windows.yml、android.yml | 登录流程无测试 | P2 |
| P2 | 托盘、开机启动（Windows）；返回键、离线页（Android）；通知、设备工具 | 同上 | 同上 | 无界面测试 | P2 |

## Q. 私有化部署

| 编号 | 功能 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|
| Q1 | Docker 镜像、compose、Cloudflare Tunnel、安装脚本、启动检查 | selfhost-e2e.mjs（镜像内，带或不带沙盒）、deployment-check.mjs | 手动、推送（检查） | — | P0 |
| Q2 | 备份、恢复、升级兼容 | backup.sh、upgrade.mjs | 推送 | restore.sh 无自动测试 | P1 |
| Q3 | 默认组织、单组织模式、个人存储模式 | org-e2e.mjs、personal-storage-audit.mjs | 推送 | — | P1 |
| Q4 | 拟真测试数据 | seed-data.mjs（工具，不是测试） | — | — | — |

## R. 跨端

| 编号 | 功能 | 现有自动测试 | CI | 缺口 | 优先级 |
|---|---|---|---|---|---|
| R1 | 三端英文一致 | i18n-consistency.test.ts | 推送 | 英文界面无端到端检查 | P1 |
| R2 | 设计规范（字号、圆角、颜色、间距、图标） | design-tokens.test.ts（网页只查字号和圆角）、DesignTokenTests.swift | 推送、Apple | 网页的颜色、间距、行高没有检查 | P0 |
| R3 | 各尺寸布局（320×568 到 2560×1440，浅色和深色） | web-matrix.mjs（三种浏览器；像素基线未开） | 推送 | 没有视觉回归 | P0 |
| R4 | 手机导航一致（320/390/430） | mobile-navigation.mjs | 无 | 不在 CI | P1 |
| R5 | 无障碍（键盘、aria、对比度） | 少量 aria-expanded 检查 | — | 基本没有 | P1 |

## 界面检查规则

「美观、简洁、优雅、克制、一致」拆成下面可以逐条判断的规则，对每个页面都适用。前四条能自动检查，后面的看截图集人工审阅。

1. **只用规范里的值**：字号、圆角、颜色、间距、阴影、控件高度都取自 `docs/design/controls.md` 和 `server/web/styles.css` / `Ardelva/Design/Theme.swift`。网页现在只检查字号和圆角，要补颜色、间距、行高。断点只用 820、560、1080（现在实际还有 821、600、640、760 等，需要清理或登记理由）。
2. **不溢出、不截断**：各尺寸下关键控件可见，没有横向滚动（web-matrix 已有）。
3. **点按区域**：触屏至少 44px，桌面至少 28px（web-performance.mjs 已有检查，不在 CI）。
4. **深色模式对比度**：正文和背景达到 WCAG AA。
5. **一致**：同一个操作在网页、iOS、Mac 上用同样的文字、图标、位置和顺序；同一个中文在三端的英文一样。
6. **克制**：每屏只有一个主按钮；不常用的操作收进菜单；空状态有一句说明和一个入口，不堆提示。
7. **状态完整**：加载、空、出错、离线、无权限五种状态都有设计，不出现空白页或原始错误信息。
8. **动效和反馈**：按下、悬停、焦点、不可用四种状态都有（controls.md 已规定）；保存、删除等操作有明确反馈。

截图集：用 seed-data.mjs 造的数据，对上表每个有界面的行截图，浅色和深色 × 手机和桌面，网页用 Playwright，iOS 和 Mac 用模拟器走查（`ArdelvaUITests/WalkthroughTests.swift`）。现有的 web-visual.mjs、plan-visual.mjs 只截了部分页面。

## 性能指标

建议值是第一版目标，测过之后再定。测量用两组数据：seed-data.mjs 的真实规模（13 人），和放大规模（单人 1 万篇笔记、组织 5 千篇文档、表格 1 万行）。

| 操作 | 建议目标 | 现有测量 | 缺口 |
|---|---|---|---|
| 网页首屏（LCP） | 桌面 ≤1.5 s，手机 ≤2.5 s | check-first-paint.mjs（只查不预加载大包）；web-performance.mjs 报告 LCP、CLS | 无数值门槛，不在 CI |
| 交互延迟（INP） | ≤200 ms | web-performance.mjs 报告 | 无门槛 |
| App 冷启动到可用 | ≤1.5 s | 无 | 无测量 |
| 打开笔记 / 保存笔记 | ≤300 ms / ≤500 ms | 无 | 无测量 |
| 同步：一次改动到另一台设备 | ≤3 s | 无 | 无测量 |
| 个人检索 P95 | ≤150 ms（并发 10） | mrag-scale 门槛 150 ms | 记录中未通过 |
| 企业检索 P95 | ≤500 ms（并发 10） | mrag-scale 门槛 500 ms | 记录中未通过 |
| 助理首字（不含模型） | 服务器自身开销 ≤300 ms | loadtest-org.mjs 报告 | 无门槛 |
| 长对话滚动 | 1000 条消息不掉帧，翻页位置误差 <3 px | web-performance.mjs、ChatHistoryTests | 网页部分不在 CI |
| 文件树、表格滚动 | 1 万条不卡，DOM 虚拟化 | web-performance.mjs（文件树 ≤150 行） | 表格无测量 |
| 日历月视图切换 | ≤200 ms | 无 | 无测量 |
| CalDAV 同步一次 | ≤1 s | 无 | 无测量 |
| 团队表格分页（1000 行，100 人并发） | P95 ≤500 ms | team-crm `CRM_LOAD=1` 报告 | 手动、无门槛 |
| 会议录音上传积压恢复 | 断网 10 分钟后 1 分钟内补齐 | web-meeting.mjs（正确性） | 无时间测量 |

## 主要缺口（按影响排序）

1. **原生界面几乎没有自动测试**：对话、笔记、日历时间网格、计划、设置都是 SwiftUI 原生页面，只有 CI 不跑的 UI 走查。系统能力（推送、EventKit、扩展、Siri、Spotlight、链接路由、后台）全部没有测试。
2. **没有视觉回归**：截图脚本只截不比；网页只检查字号和圆角；颜色、间距、行高、深色对比度没有检查。
3. **性能没有门槛**：除了首屏不预加载大包，没有任何数值门槛；检索容量的记录结果未通过；App 端没有性能测量。
4. **十几个浏览器测试不在 CI**：附件和预览、设置编辑、聊天页、表格网格、计划和邮件、手机导航、全屏、英文界面等（见各行）。
5. **私有化部署端到端只能手动**；邮件、ArdelvaRecorder、Android 和 Windows 外壳覆盖很薄。
6. ~~`server/web/ui/PublicDemo.tsx` 没有引用~~：确认是旧的访客演示页，连同 `visitors.ts`、`showcase.ts`、`demo.css` 已删除（演示站用 `DemoWorkspace`）。

## 附录：助理工具（68 个）

- 笔记 13：`note_search`、`note_list`、`note_pages`、`note_read`、`note_create`、`note_append`、`note_jot`、`note_daily_append`、`note_tasks`、`note_task_update`、`note_edit`、`note_move`、`note_delete`；本机文件夹版 7 个（`folder_` 前缀）。
- 表格 10：`table_list`、`table_create`、`table_alter`、`table_insert`、`table_update`、`table_delete_rows`、`table_query`、`table_chart`、`table_import`、`table_export`。
- 日历 6：`calendar_agenda`、`calendar_free_busy`、`calendar_find_slots`、`calendar_add_event`、`calendar_update_event`、`calendar_delete_event`。
- 邮件 5：`mail_search`、`mail_read`、`mail_campaign_stats`、`apollo_people_search`、`apollo_enrich_person`。
- 定时任务 4：`schedule_task`、`list_scheduled_tasks`、`update_scheduled_task`、`delete_scheduled_task`。
- 记忆 4：`memory_search`、`memory_save`、`memory_update`、`memory_delete`。
- 企业和技能 3：`company_search`、`skill_load`、`company_skill_load`。
- 网页和通用 11：`search_web`、`web_fetch`、`fetch_webpage`、`http_request`、`get_current_datetime`、`geocode`、`search_places`、`run_python`、`read_attachment`、`create_file`、`web_search`（Anthropic 内置，开关控制）。
- 设备工具（在 App 上执行）：`calendar_list_events`、`reminders_list`、`reminders_create`、`reminders_complete`、`schedule_notification`、`clipboard_read`、`clipboard_write`、`open_url`、`get_current_location`、`travel_time`（另有和服务器同名的 `search_places`、`geocode`）。
- 动态：MCP 工具（`<前缀>__<工具>`）和自定义工具。
