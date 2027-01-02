# Ardelva 部署架构

Ardelva 的服务端有两种部署方式，用的是**同一份代码、同一份构建产物**：

- **云端版**：部署在 Cloudflare（Workers、Durable Objects、R2、Containers），计划使用 `app.ardelva.com`，兼容 `agent.ardelva.ai`。个人和团队使用同一套应用。[产品站和模型网关](../domains.md)独立部署。
- **私有化版**：整套装在客户自己的服务器上（内网机器或自己的 VPS）。网页、Agent、记忆、对话、文件、代码沙盒全部在客户的域内，数据不出域。

客户可以先在云端版试用，需要时再私有化部署，迁移不需要改代码。

两种部署均须遵循 [SSOT 设计约束](#ssot-设计约束)。

1. [组成部分](#1-组成部分)
2. [云端版（Cloudflare）](#2-云端版cloudflare)
3. [私有化版](#3-私有化版)
4. [同一份代码，两种运行方式](#4-同一份代码两种运行方式)
5. [数据不出域检查清单](#5-数据不出域检查清单)
6. [当前限制](#6-当前限制)

[组织、多用户和共享](organizations.md)已实现成员管理、邀请、统一服务配置、用量统计和审计。[团队空间与链接分享](team-spaces.md)说明空间权限、异步协作、团队 AI 和只读链接。

---

## SSOT 设计约束

**服务器是知识库已提交数据的唯一权威来源（Single Source of Truth，SSOT）。** 在同一部署内，个人库按账号、企业库按组织隔离。服务器最终裁决对象 ID、路径、正文、附件引用、表结构与记录、版本、删除状态和访问权限。云端部署和私有化部署遵循同一规则，私有化时由客户自己的服务器裁决。

| 操作 | Web、iOS、Mac 必须遵守的规则 |
|---|---|
| 个人库编辑 | 在本机持久保存修改，标为待同步。同步层携带对象身份和基准版本提交，收到服务器确认并核对本机没有更新的修改后，才能显示该项已同步。其他设备按各自的游标拉取。 |
| 服务端任务 | 邮件检查、会议纪要、定时任务和 AI 工具的产物统一由服务器提交。客户端同步产物，不能重放原动作。依赖指定文档的命令须先同步并核对输入版本，发生变化时停止提交。 |
| 企业库协作 | 服务器按当前权限和版本校验每次提交。本机草稿、缓存和导出的属性不能授予访问权。跨库复制形成独立对象，后续分别管理。 |
| 失败与冲突 | 同一业务动作只走一个写入入口。禁止客户端同时写本机和服务器、超时后切换入口补写，或把两端结果拼接去重来掩盖漏同步。回执丢失先核对提交结果，重试必须幂等。旧回包不得覆盖新编辑，普通保存不得复活已删除对象。无法合并的修改须保留并提示用户。 |
| 派生数据 | 待办以 Markdown 原文为准，表格视图以表定义和记录为准。搜索索引、向量、缓存和通知只能用于查询或触发刷新。发现差异时修复同步或重建派生数据，不得据此覆盖原文或记录。 |

例如，服务器检查邮件后把待办写进个人库 Markdown。网页未显示时，应检查文档游标、本机落盘和待办解析，禁止另查邮件结果补进待办列表。

**知识库派生索引清单与容量特性：**

| 派生表 / 机制 | 权威来源 | 失效与自愈方式 | 空间与运行时边界 |
|---|---|---|---|
| `note_derived`（个人库页面属性、待办与附件链接缓存，`note_derived_v=2`） | `notes(rev, hash, content)` | 读取时严格校验 `(rev, hash)`，缺失、过期或损坏时按原文重建；单行超 2 MiB 写入 `{"overflow":true}` 哨兵并按需流式重算；内存待办缓存上限 8 MiB，超预算直接流式读 `tasks_json` | 仅存于 `UserAgent` / 本机库 SQLite，冷启动不读全库正文 |
| `notes_fts` / `notes_fts_pending`（个人库 UI 搜索倒排） | `notes(path, title, content, deleted, kind)` | 触发器随权威写入同事务登记 `pending`，小文档同步更新、大文档（> 64 KiB）与大目录移动（> 20 项）交由后台按 4 MiB/批自动排空；虚表单独丢失时冷启动自动重新入队；`notes_fts` 为无正文表，命中后在 JS 侧精确复核 | 词袋索引体积约为原文的 **1.6 倍**（合成语料）；设备本地 `sql.js` 无 FTS5 模块，自动走 SQL 超集预筛 + JS 复核 |
| `space_search_fts` / `space_search_fts_pending`（企业库 UI 搜索倒排） | `space_items(title, rev, deleted)`、`space_versions(text)` | 触发器同事务登记 `pending`，由 `Org.alarm()` 短间隔分批排空（单批 ≤ 4 MiB，全局搜索单次请求最多触发 1 批）；四路搜索以第 `limit` 名 `(modified, rowid)` 下界提前截断，权限在查询期逐条复核 | 词袋索引体积约为原文的 **2.7 倍**（合成中英混合语料）；历史版本抽稀由 `ORG_VERSION_THIN` 显式开启且仅在每日 `alarm` 中按 `space_version_meta` 执行 |

**适用边界。** 断网期间，尚未提交的修改可能只存在于当前设备。公开演示访客的浏览器试用库和旧部署显式启用的仅本机库不参与跨端同步。外部日历事件由日历提供方管理。同步笔记不得重复创建日程。

公开 Demo 的 SSO 访客使用完整工作区：个人助理对话、计划、日历连接、定时任务和设置保存在该访客自己的 UserAgent；个人试用文档、表格与从 Markdown 提取的待办仍以当前浏览器的试用库为准。助理的本机笔记写入由发起对话的浏览器确认，不另写一份服务器个人笔记。企业知识与配置继续由 Org 裁决，只开放查看和问答，不授予实际管理员成员身份。问答历史按访客保存，企业模型及服务密钥仅在服务器内部按配置版本读取，不向访客继承企业自定义工具或 MCP。首次进入时选用演示企业模型，后续保留个人选择；日历事件仍需连接个人日历提供方。

**设计评审要求。** 新增或修改数据路径时，须说明权威记录、唯一写入入口、提交确认条件、其他端如何追上，以及断网、重试、并发修改和删除时如何保留用户数据。涉及个人库时同步更新[动作核对表](../personal-library-action-order.md)，并补测受影响的路径。关联、迁移与故障恢复见[个人知识库同步](../personal-library-sync.md)。

评审时可使用[代码评审清单](../code-review-checklist.md)。[三端 SSOT 审查记录](../ssot-code-review.md)列出了 2026-12-14 基线上的反例、证据与回归条件。

## 1. 组成部分

| 部分 | 说明 | 代码 |
|---|---|---|
| iPhone App | 服务器的客户端：登录一台服务器（云端版或私有化部署）后，对话交给服务器，手机锁屏后任务继续运行。日历、提醒、定位、剪贴板这类只有手机能做的事，服务器会交给手机执行 | `Ardelva/`（界面和规则尽量用网页、服务器那一份，见 [app-shared-code.md](app-shared-code.md)） |
| 网页版 | React 单页应用，由服务器作为静态资源提供，通过变更通知与增量同步更新知识库 | `server/web/` |
| Mac 录音助手 | 菜单栏 App，录线上会议的麦克风和系统声音，分段上传给服务器转写 | `Mac/` |
| Windows 版（开发中） | Tauri 2 壳：窗口里打开用户设置的服务器上的网页版（不内置网页代码，版本跟着服务器走），登录走系统浏览器换设备令牌。不连我们自己的任何服务，私有化客户只要填自己的服务器地址 | `Windows/` |
| Android 版（开发中） | Capacitor 壳，做法和 Windows 版相同：打开用户设置的服务器上的网页版，登录走系统浏览器（Custom Tab）换设备令牌，通知和设备工具由壳原生实现。不连我们自己的任何服务（推送通道以后由用户配置） | `Android/` |
| Worker | 入口：提供网页、处理登录、校验会话，把 `/api/*` 转给对应用户的 Durable Object | `server/src/index.ts` |
| UserAgent | 每个用户一个 Durable Object：SQLite 数据库、Agent 主循环、WebSocket、定时任务、记忆 | `server/src/agent.ts`、`runner.ts`、`store.ts`、`memory/` |
| Directory、Org | 组织：Directory 全局一个（用户属于哪些组织、待接受的邀请），Org 每个组织一个（成员、组、邀请、组织配置和密钥、用量、审计日志）。成员的 UserAgent 把组织配置合并进自己的配置（只读）。设计见 [organizations.md](organizations.md) | `server/src/org/` |
| Sandbox | 每个对话一个代码沙盒容器，运行 `run_python`（数据分析、画图） | `server/src/tools/sandbox*.ts`、`server/sandbox/` |
| 文件存储 | 附件和生成的文件 | R2 绑定 `FILES` |

---

## 2. 云端版（Cloudflare）

![云端部署架构](cloud-overview.svg)

### 2.1 各组件的职责

**Worker（`app.ardelva.com`）** 处理两个应用域名的请求，同时提供：

- **网页**：Vite 构建的 React 应用，作为 Workers 静态资源发布。不以 `/api/`、`/auth/` 开头的路径都返回网页。
- **登录 `/auth/*`**：用 OIDC 对接 Logto（`auth.asteraix.com`），首次登录自动注册。
  - 网页登录后拿到 HttpOnly Cookie。
  - iPhone 用系统登录窗口加 PKCE，换到一个设备令牌，保存在钥匙串里。
  - 每台设备一个会话，可以在任意设备上让其他设备退出登录。
  - App 里的账户类设置（邮件、日历）直接打开网页：App 用 `/api/handoff` 要一个一分钟内有效、只能用一次的链接，在 Safari 视图里打开 `/auth/handoff` 就是登录状态，只显示那一节设置。这样建的网页会话挂在 App 的会话下面，App 退出登录时一起退出。
- **API `/api/*`**：校验会话后，按用户 ID 找到这个用户的 Durable Object，把请求转过去。

**UserAgent（Durable Object，每个用户一个）** 是一个用户的全部服务端状态和逻辑：

- **SQLite 数据库**：对话、记忆、配置、加密的密钥、定时任务、运行记录（详见 2.3）。
- **Agent 主循环**：请求模型、执行工具、把结果交回模型，直到得出最终回复。
- **WebSocket**：同一用户的所有设备连到同一个实例，实时收到流式输出、任务状态和配置变化。断线重连时按事件序号补发漏掉的事件。
- **alarm（定时唤醒）**：
  - 驱动任务运行：每一步先写进数据库，对象被回收或重新部署后从断点接着跑；
  - 执行定时任务；
  - 每天整理记忆，清理回收站和过期录音；
  - 只按下一件真正到期的事安排（定时任务、日历同步、邮件检查、转写重试、记忆整理、回收站……），什么都没有就不设，空闲用户不会被定时唤醒；用户下次来时（任意请求或 WebSocket 消息）再补上。
- **服务端工具**：搜索、读取网页、HTTP 请求、地图、MCP、自定义 API、生成 Office 文件。
- **附件解析**（`src/attach`）：客户端只上传原文件（`POST /api/attachments`），Word/Excel/PPT 转 Markdown、PDF 提取文字层都在 Worker 里做；扫描页渲染、OCR、大图片和 HEIC 转换交给沙盒。所有客户端共用同一套规则。

**Sandbox（Durable Object + Cloudflare Container，每个对话一个；另外每个用户一个处理附件用）**：

- 运行 `run_python`。镜像里装好了 pandas、matplotlib、seaborn、scipy、openpyxl、PyMuPDF、tesseract（中英文 OCR）、ffmpeg（会议导入的音频切段）、Playwright + Chromium、中文字体等。
- 处理附件：渲染 PDF 扫描页、识别文字、转换图片格式。
- 技能：助理加载技能（`skill_load`）时，把笔记库「技能」文件夹里那个技能的脚本、模板等文件复制到 `skills/<文件夹>/`，`run_python` 直接用。
- 导出笔记 PDF：用镜像里的无界面 Chromium 打开网页端的排版页（`/opt/print-web`，paged.js 按 A4 分页），存成 PDF。
- 容器不联网，大约 10 分钟没有操作就回收。
- 对话里的附件会复制到 `input/`；`output/` 里新生成的文件在运行结束后存进 R2，作为文件发到对话里。

**笔记库**（`src/notes`）：用户的 Markdown 笔记存在同一个 SQLite 里（附件存 R2），Web、iOS 和 Mac 按 `seq` 增量同步，保存时带上改之前的版本号，服务器对并发修改做三方合并（改到同一处另存冲突副本）。笔记进知识库，助理有一组 `note_*` 工具读写笔记。iPhone 上笔记是 App 文稿目录里的普通 `.md` 文件。

### 企业共享技能与品牌规范

企业版（`ORG_SINGLE=on`）的个人助理用 `company_search` 检索本人有权读取的企业库内容（按次由 Org 裁决范围和模型策略，见[组织设计 §8.1](organizations.md#81-检索时按权限过滤)），通过 `company_skill_load` 直接使用有权读取的企业技能。来源为企业库的 `技能/<名称>` 或 `技能/<名称>/SKILL.md`（也支持 `Skills`），无需下载、导入或同步到个人库。目录和逐文件读取都由 Org 按当前成员、空间与单文档授权裁决；Demo 的只读访客可使用技能，但不能修改企业原文。

个人会话只保存技能 ID、可选参考文件名和版本摘要。每次模型请求重新读取企业技能；说明及双链引用只注入当次上下文，不作为技能加载回执保存。服务端工具执行前再次检查，发现更新或权限撤销则停止该次工具，下一步重新加载。运行脚本前重建当前会话沙盒的 `company-skills` 派生目录，同长度修改与删除也立即刷新。生成的结果沿用原有个人库写入入口；后续更新不会追溯改写已经生成的材料。

首次使用时，在全员空间补齐「品牌规范」及「技能/品牌规范」，不覆盖已有原文，也不恢复已删除文档。只将这份全员技能标记为默认品牌；部门的品牌技能仍按权限按需使用。规范默认注入成员助理，用于所属企业的材料，个人品牌设置不能覆盖它。管理员统一维护颜色、字体、文风以及 Logo、模板的双链引用；未填写的模板字段不视为已批准的品牌要求。引用附件仍逐项校验权限，不能因技能可读而越权读取附件。

Demo 的 Sandbox 使用独立 Durable Object 命名空间，每用户、每会话隔离，不引用正式站绑定。

**知识库的结构**：网页和 App 的知识库下面分「文档」（笔记文件树）、「表格」，最下面固定「模板」「技能」两个入口（`/templates`、`/skills`，各有管理页）。模板和技能在存储上仍是笔记库里的文件夹（同步、历史版本、助理读写都不变），只是不在文档树里列出、不进页面查询。

分析型只读快照的存储、权限、部署和查询见[分析型表格](analytical-tables.md)。
标准知识组织的权限与发布协议见 [Ardelva Knowledge](ardelva-knowledge.md)。

**表格**（`src/tables`）：数据库式的表格（列有类型：文本、数字、日期、单选、多选、勾选、关联、公式），存在同一个 SQLite 里（`tbl_tables`、`tbl_rows`、`tbl_meta` 表），每行的值以 JSON 存。关联列可以指向另一张表或笔记，双向关联两边都存、写入时同步；公式（含跨关联的汇总）在读取时计算，不落库。同步型个人库可在本机查询和编辑，表定义与记录按 `seq` 增量同步。企业库由服务器按权限查询和提交；助理有一组 `table_*` 工具（改结构、删行需要用户确认）。笔记里可以用 ```view 块嵌入一张表或它的一个视图（只读，实时取数）；笔记里的 Markdown 表格只是排版用的静态表格（不再支持公式），需要计算时在编辑器里「转成表格」，升级成这里的表格并换成嵌入。iPhone、iPad、Mac 上的表格页和嵌入的表格用的是网页端同一套代码（App 内置网页，和笔记编辑器一样），App 按库类型将请求交给本机表格引擎或服务器。用到模型的地方（表格页的助理侧栏、一句话写公式、导入时的整理方案）都走用户自己配置的模型服务；写公式和整理导入时模型只给出公式或结构方案，服务器校验后再用，数据本身不经模型改写。图表同理：```view 块只写画什么（哪张表、按什么分组、统计什么），数字由服务器按表格算，网页用自己的 SVG 组件画（不依赖外部图表服务）；App 的对话和笔记里也是这同一个组件（内置网页）。

**日历服务器**（`src/calendar/dav.ts`）：Ardelva 日历（笔记里的日程）用 CalDAV 提供给系统日历（iPhone、Mac 的「日历」、DAVx⁵ 等），地址 `<PUBLIC_URL>/api/dav/<账户 ID>/`，每台设备一个密码；读写都换成笔记，不另存一份。连着设备时日程提醒交给系统日历。见[个人计划](personal-planning.md)。

**日历聚合**（`src/calendar`）：服务器用 CalDAV 连 iCloud、飞书等，用 Google Calendar API 连 Google，定时同步到同一个 SQLite（`cal_*` 表），忙闲和空档在服务器上算。网页上的修改直接写回原日历（带 ETag 防止覆盖别处的修改）。CalDAV 密码和 Google 授权加密保存。Google 授权回调走 `/auth/google/callback`（用 `PUBLIC_URL` 拼地址）。私有化部署时服务器要能访问这些日历服务，数据从客户自己的服务器直接到日历服务商，不经过我们。

**邮件待办**（`src/mail`）：服务器用 IMAP（Workers 的 TCP sockets，`cloudflare:sockets`，私有化部署里 workerd 同样支持）或 Gmail API（用 Google 账号授权，只读，和 Google 日历共用 `src/google/auth.ts` 里的授权）只读检查用户的邮箱，规则先筛掉群发和通知，其余交给用户配置的模型判断，要跟踪的写成待办和详情笔记，由 alarm 每 10 分钟触发；同时看「已发送」，回复过的待办自动勾掉。助理的 `mail_search` / `mail_read` 先查处理记录，再按需只读搜邮箱。邮箱密码加密保存。邮件从客户自己的服务器直接连邮箱服务商，内容只发给客户选的模型。

**会议笔记**（`src/meetings`）：客户端在说话的停顿处切段（15～30 秒，`src/speech-cutter.ts`，App 里是同一套规则的 Swift 版）上传，服务器存进 R2、用用户配置的语音识别服务按顺序转写，按时间插进转写稿（普通笔记）；失败的段由 alarm 退避重试，录音按用户设置的保留期由 alarm 删除。「整理笔记」把会议笔记和转写稿交给用户配置的模型生成纪要，客户端预览后保存。录音和转写都只经过客户自己的服务器和客户自己选的识别服务。

**R2 存储桶 `ardelva-files`**：附件原件、从附件提取的文字、生成的文件、笔记里的图片等附件、设置里的品牌 Logo（`u/<用户ID>/brand/`）。按 `u/<用户ID>/` 分目录，服务器只允许用户读取自己目录下的文件。

**Worker 密钥**（用 `wrangler secret put` 设置，不在代码里）：

- `MASTER_KEY`：加密用户保存在服务器上的 API Key；
- `OIDC_CLIENT_SECRET`：Logto 应用密钥；
- APNs 推送密钥；
- 可选的 `GOOGLE_CLIENT_SECRET`：用 Google 账号连日历和 Gmail 的 OAuth 应用密钥（两者共用一份授权）；
- 可选的 `AUTH_TOKENS`：访问令牌，供没有账号登录的场景使用。

### 企业目录问答历史

企业目录首页复用个人文件助理的 `AgentFrame`、`MessageList` 和 `Composer`，以对话为主屏，README 预览和文件树保留在下方。回答中的文档链接和引用按钮在右侧只读面板打开引用版本，保留对话与输入草稿；窄屏使用可关闭的阅读层。预览通过原有文档接口重新检查访问权限。企业问答按组织策略选择模型，当前支持文字输入。

个人助理是日常入口。启用企业检索后，助理可以通过 `company_search` 查询成员有权读取的公司资料，范围包括全员空间、获授权的部门空间和已安装的知识包。企业库首页只查当前空间，指定知识包只查所选包。三个入口共用文档和分析表权限检查，查询向量、索引和重排始终使用资料所属组织的配置。对话模型由组织策略决定。

在日常助理中用 `@中国古典文学` 等包名、`@公共库` 或 `@自动匹配` 发起文字查询时，服务端先确认归属组织、空间及可用知识包，再按该空间的模型策略执行本轮。企业库与知识包遵循[同一模型使用模式](ai-providers.md)，Ardelva Knowledge 默认自由选择。公私分离或企业完全管控时仅用本组织 API。只转交本次问题，历史消息、手帐、个人提示词和附件不发送给组织。结果保存在当前个人对话，不另建空间会话，也不带入以后的个人模型上下文。再次查包时请重新指定范围并写明问题。普通提问与 `@个人库` 仍使用原模型。

从企业目录首页提问时，服务端将范围锁定为当前空间。助理使用同一工具的只读子集，可以多次检索、按文档 ID 分段读取原文、发现和查询分析表。每轮最多进行 7 步工具调用，合计最多 12 次。此处不接入个人笔记、个人记忆、联网搜索或写入工具。旧的跨空间会话保留在存储中，不在本空间显示或用于续聊。

每位用户的 Durable Object SQLite 中，`knowledge_history` 按企业、目录、会话保存每轮问题、完整回答、引用版本和完成状态。发起新会话不会删除旧会话，历史按游标分页读取，浏览器不保存正文。读取历史前检查当前组织成员身份、空间、文档版本和分析表快照权限。查表目录、关联表和续聊依赖也要验证，失效的回答不再返回。保存为共享文档仍需显式发布。

完整历史与模型上下文分开：续聊只带最近 12 轮，每轮回答最多 4000 字，累计来源最多 80 项。上下文可跨服务实例恢复，但模型配置或检索范围改变时必须新建会话，引用资料在检索和输出前仍重新校验权限。旧版本仅存在内存中的对话无法补录。

### 2.2 一次对话的处理流程

![一次对话的处理流程](chat-flow.svg)

要点：

- **断点续跑**：模型回复、工具结果每一步都先写进 SQLite 再继续。任务跑得久时每 13 分钟让出一次，由 alarm 接着跑。流式输出的增量只推给在线的客户端、不落盘（每一步只在开始和结束各写一次消息）；进程中途没了时这一步重新请求模型，留下的空占位消息在恢复时删掉。
- **写入量**：笔记历史版本按时间精简——最近 10 分钟的全留（别的设备拿它当合并基准），更早的同一客户端连续自动保存每 10 分钟留一版，再往前最多 50 版（`server/src/notes/index.ts` 的 `saveRev`）。
- **设备工具**：日历、提醒、定位、通知、剪贴板这些在用户设备上执行。各平台按统一标准（`server/src/devicetools.ts`）上报能做哪些，模型调用时服务器选**一台**设备执行（在线的优先；定位类优先手机；否则优先发消息的那台），任务暂停，通过 WebSocket 通知那台设备；不在线时发推送。设备执行完回传结果，任务继续。见 `server/PROTOCOL.md`「设备工具与时区」。
- **防提示注入**：一轮里读过网页、搜索结果等外部内容后，所有有副作用的工具都要用户确认。
- **插话**：任务进行中发的新消息先排队，在下一次请求模型前插进去。
- **统计**：每次运行记录 tokens、首字延迟、各步耗时；服务器发出的每一次外部 API 调用和每次沙盒运行也都有记录（网页和 iPhone 的「运行统计」）。

### 2.3 数据存放位置

![数据存放位置](data-layout.svg)

- **每个用户一个独立的 SQLite 数据库**（Durable Object 自带的存储），包括笔记（`notes`、`note_revs` 表）和表格（`tbl_*` 表）。按用户 ID 定位，一个用户访问不到另一个用户的数据。
- **向量直接存在 SQLite 里**（`memories`、`memory_chunks` 的 `embedding` 列）。检索在 Durable Object 里完成（关键词 + 向量混合检索，再重排），不需要单独的向量数据库。
- **API Key 加密存放**：用 AES-GCM 加密，主密钥 `MASTER_KEY` 是 Worker 的密钥，不在数据库里。任何设备都读不回明文。
- **物理位置**：
  - Durable Object 在第一次被访问时，建在离请求较近的 Cloudflare 数据中心，之后固定在那里。
  - R2 存储桶的地区在创建时选定。
  - 两者都由 Cloudflare 做静态加密。

### 2.4 构建和部署

推送到 GitHub 的 `master` 分支后，GitHub Actions 依次执行：

1. 类型检查；
2. 单元测试；
3. 端到端测试：本地 workerd，加上模拟的模型服务和 Logto；
4. 构建；
5. `wrangler deploy`：发布 Worker、静态资源和 Durable Object 迁移，同时构建并上传沙盒镜像。

见 `.github/workflows/server.yml`。

### 2.5 费用构成

都算在部署方的 Cloudflare 账号上：

- **Workers 付费版**：Containers 需要付费版。
- **请求次数和运行时间**：Worker 和 Durable Object 按请求次数和运行时间计费，Durable Object 的 SQLite 按存储量计费。
- **R2**：按存储量和操作次数计费，出口流量免费。
- **Containers**：按容器在线时间计费，是主要的变动成本。容器在最后一次运行后还会空着保留约 10 分钟。

模型、搜索等外部服务由用户自己的 API Key 付费，不在这里。

**存储容量和费用**（价格按 2026 年 12 月 Cloudflare 公布的，以官网为准）。数据量的估算和私有化部署相同（见 `server/selfhost/README.md`「存储容量」），一人一年约 0.3～1.5 GB，其中附件等文件在 R2，对话、记忆、笔记在 Durable Object 的 SQLite：

| | 价格 | 一年后（200 人，重度） |
|---|---|---|
| R2（附件、生成的文件） | 每 GB 每月 0.015 美元，含 10 GB | 约 250 GB，每月约 3.6 美元 |
| Durable Object SQLite | 每 GB 每月 0.20 美元，含 5 GB | 约 30～50 GB，每月 5～9 美元 |

- 单个 Durable Object 上限 10 GB：一个人的数据库一年约 100～150 MB，附件不进数据库，离上限很远；组织的 Durable Object 只有成员、配置和日志，更小。
- SQLite 的单价是 R2 的十几倍，大的内容（附件、图片、导出文件）要继续放 R2。
- 备份：Durable Object 的 SQLite 自带 30 天的时间点恢复（需要时写代码调用，不额外收费）；R2 没有对象版本，误删或被覆盖就找不回来。需要时定期把 R2 复制到另一个桶或客户自己的存储。
- 日志：`observability` 开着，日志存在 Cloudflare（默认保留 7 天），不占自己的存储，按写入量计费；量大时用采样率控制。

---

## 3. 私有化版

![私有化部署架构](selfhost-overview.svg)

### 3.1 怎么做到的

Cloudflare Workers 的运行时 **workerd** 是开源的。Cloudflare 的 wrangler 能在本机完整模拟 Workers 的各项服务（Durable Object、R2、Containers、alarm），并把数据存到本地磁盘。私有化部署就是在服务器上长期运行同一份构建产物：

| 云端版 | 私有化版 |
|---|---|
| Worker（Cloudflare 边缘节点） | workerd，在服务器本机运行（`127.0.0.1:8788`） |
| Durable Object：每个用户一个 SQLite | 同样每个用户一个 SQLite，文件在 `/var/lib/ardelva/state` |
| R2 存储桶 | 本地磁盘，也在 `/var/lib/ardelva/state` |
| Cloudflare Containers | 本机 Docker，同一个沙盒镜像（`server/sandbox/Dockerfile`） |
| alarm（任务续跑、定时任务） | 同样支持 |
| 自定义域名 + Cloudflare 证书 | Caddy，自动申请和续期 HTTPS 证书 |
| `wrangler secret put` 设置的密钥 | `/var/lib/ardelva/ardelva.env` |
| Logto（`auth.asteraix.com`） | 访问令牌，或客户自己的 OIDC 身份系统 |
| GitHub Actions 自动部署 | 安装脚本，重复运行就是升级 |

### 3.2 服务器上的组件

从外到内：

1. **Caddy（443 端口）**：HTTPS 证书自动申请和续期，转发到 `127.0.0.1:8787`。已经有 Nginx 等反向代理的客户可以不装，转发时打开 WebSocket 即可。
2. **启动器 `selfhost/server.mjs`（8787 端口，systemd 服务 `ardelva`）**：
   - 在内部端口启动 workerd。启用 Docker 时使用 Wrangler，关闭沙盒时默认由 `selfhost/runtime.mjs` 通过 Miniflare 直接启动。两种方式共用同一份构建产物和 `DATA_DIR/state/v3`。
   - 拒绝外部 HTTP 和 WebSocket 请求携带的 Miniflare 内部控制头（`MF-*`）。
   - 对外只转发应用自己的 HTTP 请求和 WebSocket；
   - 挡掉 `/cdn-cgi/` 开头的路径（解码、合并斜杠后判断）：这是 wrangler 本地运行时自带的调试接口，可以不登录读写所有存储，绝不能对外。Worker 自己发出的请求也访问不到它：出站地址检查（`src/netguard.ts`）默认挡掉本机和内网地址，`ALLOW_PRIVATE_HOSTS` 列出允许的内网服务；
   - Worker 异常退出时自动重启。
3. **workerd（`127.0.0.1:8788`，只监听本机）**：运行和云端完全相同的 Worker 代码。
4. **Docker 沙盒容器**：每个对话一个，不联网，10 分钟没有操作就回收。
5. **数据目录 `/var/lib/ardelva`**：
   - `state/`：每个用户的 SQLite 数据库、附件和生成的文件。整个目录就是全部业务数据。
   - `ardelva.env`：运行时配置。包括 `MASTER_KEY`、`PUBLIC_URL`、登录方式；需要推送时还有 APNs 密钥。
   - `backups/`：每天 03:30 自动备份（systemd 定时器 `ardelva-backup.timer`），保留 14 份。

### 3.3 登录

- **访问令牌（默认）**：`AUTH_TOKENS={"令牌":"用户ID", …}`。每个用户 ID 有独立的对话、记忆和配置，适合个人或小团队。
- **OIDC 账号登录**：填 `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET`，对接客户自己的 Keycloak、Authentik、Logto、Azure AD 等。回调地址是 `https://<域名>/auth/callback`。
- iPhone 和网页填上客户服务器的地址即可使用，客户端不需要改。
- **多人使用**：设置 `DEFAULT_ORG` 后，所有能登录的人自动加入这个组织，管理员在网页里统一配置模型和服务（默认只能用组织配置的，数据只发到组织指定的服务），看不到成员的私人数据。`ALLOWED_EMAIL_DOMAINS` 可以限制登录的邮箱域名。见 [organizations.md](organizations.md)。

### 3.4 安装、升级、备份

```bash
# 把 server 目录传到服务器
rsync -a --exclude node_modules --exclude dist --exclude .wrangler server/ root@服务器:/opt/ardelva/
# 安装（重复运行就是升级，数据和配置保留）
sudo bash /opt/ardelva/selfhost/install.sh --domain agent.example.com
```

安装脚本会做这些事：

- 安装 Node.js 22、Docker、Caddy；
- 建系统用户；
- 构建网页和 Worker；
- 生成私有化配置；
- 生成主密钥和访问令牌；
- 注册 systemd 服务和每日备份。

服务器要求：

- Ubuntu 22.04 / 24.04 或 Debian 12；
- 建议 2 核 4 GB 内存以上，磁盘 20 GB 以上（沙盒镜像约 1.5 GB）；
- 机器最好只用来跑 Ardelva：沙盒需要 Docker 权限，而 Docker 权限等同于 root。

恢复备份：`systemctl stop ardelva && tar -xzf 备份文件 -C /var/lib/ardelva && systemctl start ardelva`。

**也可以用 Docker 镜像部署**（`server/selfhost/Dockerfile` + `compose.yaml`，见 [selfhost/README.md](../../server/selfhost/README.md#用-docker-部署)）：镜像里是同一份构建产物和同一个启动器，数据卷结构和上面一样。沙盒通过挂进去的 `docker.sock` 在宿主机的 Docker 里启动（所以用 `network_mode: host`）；HTTPS 可以用同一个 compose 里的 Cloudflare Tunnel（证书在 Cloudflare，服务器不开端口），也可以照旧用 Caddy。私有化部署的端到端测试（`test/selfhost-e2e.mjs`）就是跑这个镜像。沙盒镜像按宿主机 Docker 的架构构建（ARM 服务器、Apple 芯片的 Mac 上原生 arm64）：wrangler 固定用 x86，由 `selfhost/docker-platform.sh` 替换；Cloudflare 只发布 x86 的 `sandbox-shim`，arm64 时 `sandbox/Dockerfile` 从同一版本源码编译。云端版仍是 x86。

> **`MASTER_KEY` 必须和数据一起保存。** 服务器上保存的 API Key 是用它加密的，丢了就解不开。

详细步骤见 [server/selfhost/README.md](../../server/selfhost/README.md)。

---

## 4. 同一份代码，两种运行方式

![同一份代码，两种运行方式](build-deploy.svg)

- 两边都从 `npm run build` 的产物出发：`dist/ardelva_agent/`（Worker）和 `dist/client/`（网页）。
- **云端版**：用 `wrangler deploy` 发布到 Cloudflare。
- **私有化版**：先用 `selfhost/prepare.mjs` 从云端配置派生出本地运行配置，再由 `selfhost/server.mjs` 启动。派生时只改运行环境相关的部分：
  - 去掉自定义域名；
  - 改用绝对路径；
  - 沙盒指向本机 Docker；
  - 清空云端的默认变量，避免私有化部署不知不觉连到云端版的 Logto。
- **唯一的业务代码差异是可选变量 `PUBLIC_URL`**：私有化部署放在反向代理后面时，Worker 收到的是内网地址，要用它算出正确的登录回调地址、Cookie 的 Secure 标记和同源检查。云端版不设置，行为不变。

为了保持这一点，开发时遵守以下约定（也写在仓库根目录的 `CLAUDE.md` 里）：

- 只用 wrangler 能在本机运行的 Cloudflare 服务（Durable Object、R2、Containers、KV、D1、Queues 等），不用只能在云端运行的服务（Workers AI、Browser Rendering、Vectorize 等）。
- 配置一律通过环境变量读取，新变量补充到 `server/selfhost/ardelva.env.example`。
- 不依赖 `request.cf`、Cloudflare 专有请求头或自定义域名。
- 私有化部署的端到端测试平时不随推送运行，改动运行环境相关的代码后手动运行 GitHub Actions 的 `selfhost` 工作流。它会在本机 workerd 上跑完整流程：登录、对话、WebSocket、真实 Docker 沙盒画图、文件下载、重启后数据仍在。

---

## 5. 数据不出域检查清单

私有化部署后，服务器和客户端对外发出的所有连接如下。要做到「数据不出域」，按右列配置即可。

| 连接 | 谁发起 | 带用户数据吗 | 怎样留在域内 |
|---|---|---|---|
| 模型服务（对话、标题、记忆整理） | 服务器 | 是 | 在「模型服务商」里只配置内部模型（vLLM、Ollama 等兼容 OpenAI 的接口），删除外部服务商 |
| 向量、重排 | 服务器 | 是（记忆和对话片段） | 新账号默认用 `DEFAULT_LLM_BASE_URL` 上的服务（私有化部署默认不设置），配置成内部服务 |
| 语音识别、朗读、翻译、快捷问答 | 服务器（手机把录音、文字交给服务器，`/api/speech/transcribe`、网页听写的实时识别 `/api/speech/stream`（转发到识别服务的 vLLM 实时接口 `{Base URL}/realtime`，没有就整段识别）、`/api/tts`、`/api/translate`、`/api/ask`） | 是（录音、文字） | 语音识别默认用 `DEFAULT_LLM_BASE_URL` 上的 Qwen3-ASR（私有化部署默认不设置）。改成内部服务，或用 Apple 系统识别（在手机上完成）；朗读默认是 Apple 系统朗读，在手机上完成 |
| 搜索、网页读取、HTTP 请求、地图 | 服务器 | 搜索词、网址 | 需要上网能力时才开；不需要就在「工具」里关闭搜索、网页、HTTP 请求 |
| MCP、自定义 API | 服务器 | 是 | 只配置内部服务 |
| 从 GitHub 导入技能 | 服务器（用户点「从 GitHub 导入」时） | 否（只下载仓库的 zip） | 不用这个功能，或改用上传 zip |
| 账号登录 | 服务器、浏览器 | 账号信息 | 用访问令牌，或对接内部的 OIDC 身份系统 |
| 推送通知 | 服务器 → Apple | 通知标题 | 默认不启用（没有 APNs 密钥就不发） |
| 音视频通话与桌面共享（LiveKit） | 客户端（SRTP/DTLS 音视频与屏幕画面）+ 服务器（Twirp 管理与 Webhook） | 是（通话媒体流） | 默认不启用（未配置时不发起任何外部连接）；私有化在内网自托管开源 `livekit-server`，通过 `DEFAULT_RTC_URL` 或组织级「外部服务 → 音视频会议」指向内网地址并将主机加入 `ALLOW_PRIVATE_HOSTS`，即可做到音视频全程不出域 |
| `https://workers.cloudflare.com/cf.json` | wrangler 启动时 | 否（只下载请求元数据的默认值） | 拿不到时自动用默认值，可以在防火墙上拦掉 |
| 软件源、npm、Docker 镜像 | 安装和升级时 | 否 | 内网环境可以改用内部镜像源，或做离线安装包 |

> 新账号默认的模型、向量、重排、语音识别服务由 `DEFAULT_LLM_BASE_URL` 决定（云端版是 `tg.ardelva.ai`）。私有化部署不设置时新账号不带这些服务，由用户自己添加；也可以设成客户的内部服务（加进 `ALLOW_PRIVATE_HOSTS`）。

---

## 6. 当前限制

| 方面 | 云端版 | 私有化版 |
|---|---|---|
| 扩容 | Cloudflare 自动处理，每个用户的 Durable Object 分布在不同机器上 | 单台服务器。每个用户的数据库只能在一台机器上运行，多机需要按用户分片（未实现） |
| 运行时 | Cloudflare 生产环境 | Cloudflare 官方的本地运行时（wrangler / workerd）。单个客户 200 人以内没有问题（初步压测、推荐配置和存储容量见 `server/selfhost/README.md`）。所有用户的 Durable Object 跑在一个 workerd 进程里，主要用一个 CPU 核，不是为大规模多租户设计的 |
| 推送通知 | 有 | 需要 App 所属开发者账号的 APNs 密钥，默认没有；App 打开时照常收到结果 |
| 数据迁移 | — | 不提供从云端到私有化的数据迁移，私有化部署从空数据开始。iPhone 上的模型和服务配置会在第一次登录时合并上去 |
| 沙盒隔离 | Cloudflare 的容器隔离 | 普通 Docker 容器（不联网）。企业环境建议加 gVisor 等更强的隔离，并放在单独的机器上 |
| 高可用 | Cloudflare 负责 | 每日备份；需要时可以加热备机器 |

### 6.1 Google 日历和 Gmail：AI 访问的规定

Google 规定从 2027 年 2 月 1 日起，**外部** AI 工具读写 Gmail、Google 日历、Drive，要走 Google 托管的 MCP 服务器（或官方 CLI），不能再直接调 REST 接口；组织**内部**自用的 AI 不受这一条限制。我们的做法：

| 部署 | Google OAuth 客户端 | 助理读写 Google（`mail_search`、`mail_read`、建 / 改日程、邮件待办的判断） | 后台同步（日历页显示） |
|---|---|---|---|
| 私有化 / 公司内部自用（现在） | 客户自己 Workspace 组织下的项目，同意屏幕选「内部」，只能连本公司账号 | REST（现在的实现） | REST |
| 云端版对外开放（以后） | 我们的项目，「外部」 | 改走 MCP（未实现，到时加环境变量切换） | REST |

个人账户（@gmail.com）连不了「内部」类型的客户端，改用不经过 Google 授权的方式：邮件用应用专用密码走 IMAP，日历用「iCal 格式的私密地址」添加 ICS 订阅（只读）。

在 Workspace 里建客户端、放行的操作步骤见 [google-workspace.md](../google-workspace.md)。

---

图由 [`diagrams.py`](diagrams.py) 生成（`python3 docs/architecture/diagrams.py docs/architecture`），改图时改脚本再重新生成。

声明式视图协议、统一渲染和导出链路详见 [views.md](views.md)。

## 知识库整理与跨库操作

外部库导入、个人与企业库之间的复制、企业库节点移动及权限边界的设计见 [library-transfer.md](library-transfer.md)。当前只实现个人库导入与同库整理，企业库和跨库复制尚未接入。

### 企业文档链接

持久化的跨空间引用使用 `[[org:<企业ID>/<空间ID>/<文档ID>|显示名称]]`。显示名称不参与定位，改名后仍指向原文档。每次打开均检查目标空间和文件权限，来源空间的权限不传递。普通 `[[名称]]` 在企业文档和企业技能中只解析当前空间，不能跨空间搜索同名文件。

企业品牌规范定位到企业全员空间的规范文档；个人助理的企业引用必须携带完整来源。兼容旧的品牌规范链接时，多个企业要求选择来源。个人规范仍使用个人库。文档不存在时只允许具备目标库写入权限的用户确认创建；只读管理员不能创建或修改。明确 ID 的失效链接不自动创建替代文件。

个人日历、GTD、跨时区排期与通知的平台边界见[个人计划](personal-planning.md)。
