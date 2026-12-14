# 个人知识库双向同步审查

2026-12-14 · 基线 origin/demo 64a7f86 · 本轮聚焦个人文档从生成、编辑到消费的路径

> 本文记录改造前的复现结果。当前行为和迁移方法见[个人知识库同步](personal-library-sync.md)。

## 结论

同一用户在同一服务器上的同步型个人库应只有一份逻辑文档。用户在当前设备写入，服务端自动化在该用户的服务端副本写入。同步层负责收敛。知识库、计划、搜索和 AI 只使用各自所在端已经提交的同一份文档。待办是 Markdown 的派生视图，不能另设一套邮件待办来源和写回接口。

当前有两个互斥的部署策略。demo 和新装私有化环境默认使用仅本机模式。它禁止个人笔记与表格 API，也没有启动设备与服务器间的复制。服务器模式下，Apple 笔记有文件同步，Web 直接使用服务器数据，浏览器刷新清单只更新内存。两者都不能直接满足所有客户端的本地优先双向同步要求。

**现象可以解释，存量邮件待办还没有回到本地。** 即使通知完全可靠，在仅本机模式下重新加载页面也只会读本机。把开关直接切到服务器会让浏览器改读另一套库，既有 IndexedDB 内容不会自动迁移。Apple 还可能按初次同步规则上传设备文件。不能对演示访客或共用演示账号直接这样切换。

## 统一后的产品行为

登录后只有一个个人知识库。用户无需选择「仅本机」或「仅服务器」。本地有可编辑副本，服务端有同账号私有副本。身份未确认、未登录和只读演示访客不自动合并任何历史私人内容。以下能力各自依赖相应的权限。

| 能力 | iOS 和 Mac | Web |
|---|---|---|
| 文档、附件、待办、表格 | 由个人库同步，界面只读写本地副本 | 目标相同，需补齐浏览器复制层 |
| 添加日程 | EventKit 调用系统授权的可写日历 | 经 /api/calendar/events 写入已授权的飞书、Google 或 iCloud 等日历，不能直接写操作系统日历 |
| 当前位置 | Core Location 按授权获取 | 浏览器 Geolocation 按授权获取 |

日历服务管理日程跨设备同步。文档里可引用日程 ID，不能因另一端收到笔记而再创建一次日程。定位是按次获取的设备能力，只有用户写进文档的内容才随文档同步。系统日历、定位权限和个人库同步开关没有依赖关系。代码见 Ardelva/Views/CalendarViews.swift、Ardelva/Agent/BuiltinTools.swift、Ardelva/Services/LocationService.swift、server/web/lib/calendar.ts 和 server/web/lib/tools.ts。

## 复现结果

在本机启动两个隔离的 Worker，各用一对独立 Chromium 配置登录同一个测试用户，并在第一个配置中再打开一个标签页。只使用合成数据。下表是代码路径验证，未连接真实邮箱，也未读取线上私有文档。

| 操作 | 仅本机 | 服务器 |
|---|---|---|
| 创建个人 Markdown，本页和同浏览器第二个标签页看到 | 是，本轮修复后 | 是 |
| 同用户另一独立浏览器读取其中的待办 | 看不到 | 看到 |
| 服务端建立会议，个人库按 ID 查找纪要和转写稿 | 两份都缺失 | 两份都有 |
| 用刚创建的个人笔记开会 | HTTP 404 | HTTP 200 |
| 安装内部沟通技能，再按技能文档 ID 在个人库查找 | 找不到 | 找到 |
| 将刚建立的空对话保存为笔记 | 找不到对话 | 能解析对话，提示没有可导出内容 |

另用真实 NotesService 和 Apple 共用的 runSync 驱动两台模拟设备。模拟邮箱先产生一篇待办清单和一篇详情，手机离线勾选，服务器收到跟进邮件，电脑再同步。修复前跟进只改详情，服务端文档版本为 3，通知仍为 2。修复后两台设备可见跟进，勾选回到服务器与另一台设备，待办仍只有一条。这项测试验证启用同步时的引擎，不能代替 demo 上的迁移验收。

## 按风险排列的审查结果

| 优先级 | 环节及代码入口 | 影响与处置 |
|---|---|---|
| P0 | server/demo/build.mjs、server/selfhost/install.sh、server/src/index.ts、server/src/agent.ts、server/web/lib/api.ts | local 模式入口和用户对象拒绝个人 notes、tables 请求，浏览器将这两类请求交给本机 SQLite。mail、meetings、skills 的内部写入仍能落到用户服务对象。需给同步型库独立的身份、权限和策略。 |
| P0 | server/src/mail/index.ts 的 writeNotes、server/web/lib/todo.ts、MailSettings.tsx | 邮件详情、待办、回复自动勾选在服务端，计划读本地 Markdown。已补版本通知，仍需首次拉取和增量回传。邮件日志、线程状态和凭据不复制。 |
| P0 | server/src/meetings/index.ts、server/web/ui/notes/Meeting.tsx、Mac/AppHandoff.swift | 会议和转写落在服务器，按 ID 打开或反向引用会断链。已补转写重建通知。跨端打开要等待目标版本可读，录音原件遵循保留策略。 |
| P0 | server/src/skills/index.ts、server/web/ui/SkillsSettings.tsx、server/src/notes/index.ts | 个人技能正文、随包附件、品牌起始页和普通导入可能漏报。已补批次通知。跨端还要保证同一版本的包文件可用。企业技能继续遵守空间权限。 |
| P0 | server/src/device.ts、server/src/notes/index.ts 的 fromChat、server/web/ui/notes/SaveToNote.tsx、server/web/lib/clip.ts | 本机引擎无法解析服务端对话和文件键。即使同步 Markdown，也须把用户明确选择的消息、附件转为可提交的文档内容，再写入一次。无需同步整个聊天历史。 |
| P0 | server/src/agent.ts 的 extraTools、server/src/tables/index.ts、Ardelva/Cloud/TablesBridge.swift | 个人表格界面可走设备 SQLite，助理仍注册服务端表格查询和增删改工具。存在操作另一套表的风险，未执行真实模型写入。工具需绑定库身份和版本，不支持时明确拒绝。 |
| P1 | server/web/lib/sync.ts、device.ts、notes.ts | 远端和设备的 seq 不可互比。已隔离事件源，提交后通过同账号 BroadcastChannel 通知其他标签页读同库，不广播正文。跨浏览器仍需同步协议。 |
| P1 | Ardelva/Notes/NotesStore.swift、LocalNotesAPI+App.swift、Ardelva/Cloud/DeviceLibrary.swift、CloudAPI.swift | 仅本机策略会跳过 NoteSync。内嵌页面以前可能在远端提交超时后再次本地追加。已改为发送前选定写入端，502 后安排核对并保留错误。手工重试仍需操作 ID 去重。 |
| P1 | server/src/memory/notesbridge.ts、server/web/lib/localAssistant.ts、server/src/agent.ts | 本地检索使用设备证据，服务端记忆、页面建议、品牌和向量索引读取服务端副本。须关联源文档 ID、版本和权限，过期索引不可当成现行内容。 |
| P1 | server/src/shares.ts、server/src/notes/http.ts、server/web/lib/pdfExports.ts | 实时分享、服务端 PDF、订阅依赖服务端可读的文档及附件。仅本机未提供等价能力时应说明限制。同步不能隐含授予分享权限。 |

Windows 与 Android 复用 Web 路径，Apple 内嵌页面还经过原生桥。此次没有在这四个平台做真机验收。上述工具、检索、分享与导出为静态风险核查。企业空间由组织服务和 ACL 管理。显式复制到企业、最近打开、置顶、界面状态、授权凭据及外部日历均不应混入个人文档自动同步。

## 建议实施顺序与验收条件

1. **确定库身份和迁移边界。** 将登录后的个人库统一为本地优先双向同步，用服务地址、已验证用户 ID 和稳定库 ID 隔离。用户换令牌不换库，切账号先停队列。未确认策略、访客和共享令牌禁止自动上传。首次关联先盘点两端并提供备份、同名冲突和待迁移数量。旧清单缺失不可推断为删除。
2. **打通 Markdown 和附件。** 复用 server/core/sync.ts 的分页、版本、哈希、三方合并及冲突副本规则。Web 适配 IndexedDB，保留文档 ID，区分本地修订和远端游标。保存正文与待上传操作同事务，服务端以操作 ID 去重。内容和附件全部落盘再前移游标。登录、回前台、断线重连都主动补拉，通知只负责加速。删除用墓碑，批量删除须保护。
3. **先验收邮件与会议。** 从已有服务端文档回填，不重新分析历史邮件。清单、详情、转写和附件按同一库的 ID 解析。允许一台设备勾选，另一台改期，服务端追加跟进。断网、丢回包、重试和重启后不遗漏、不重复，冲突可见。计划只查当前库，搜索随版本更新。
4. **再接技能、AI 和表格。** 仅传个人库文档与其明确引用的附件。表格 JSON 描述和记录按表、行、字段版本同步，保留稳定标识和删除记录，不传整个 SQLite。未支持同步前禁止助理静默写到另一个库。共享链接继续独立鉴权。
5. **最后开放迁移。** 在独立模拟身份上跑 Web 桌面、移动 Web、iOS、Mac 和两台设备交叉测试。检查切账号、同名新建、重命名、删除与编辑竞争、部分附件失败、容量不足和旧快照恢复。界面展示待上传、待下载、冲突、最后成功时间和重试入口。核对后再向独立用户开放，验证后移除旧的互斥路由，避免用户在两种模式之间切换。

## 复查命令

在 server 目录运行。浏览器诊断需要 Chromium。只使用本机临时测试账号。

```sh
node --import tsx --test test/note-sync.test.ts test/mail.test.ts test/skills.test.ts test/meetings.test.ts test/local-notes.test.ts test/notes.test.ts test/importer.test.ts
node test/personal-storage-audit.mjs
node test/device-library.mjs
```
