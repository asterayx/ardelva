# 04　技能与外部集成

基线：`demo@c53d311`。返回[总报告](../demo-full-review-2026-12-26.md)。

## 范围与方法

- 通读：`skills/{index,sync(略读),company}.ts` 与 `builtin/` 目录结构；`mail/` 的 `campaigns / delivery / events / outbound / gmail / smartlead / index / mime(后半) / triage(后半) / imap(部分)`；`calendar/` 的 `ics / google / caldav / dav(前段)` 与 `index.ts` 的写入、同步、助理工具段；`meetings/{index(分段、导入、HTTP),audio}`；`speech-stream.ts`（缓冲与背压段）；`attach/{index(前 200 行),zip}`；`export/{index,html,docx,markdown(部分)}`；`apps/{runs,sharing,request,pdf}`；`google/auth.ts`；`device.ts`；以及相关的 `runner.ts` 审批段、`index.ts` 的 OAuth 回调、`notes/tools.ts`。
- 未细读：`skills/builtin` 下的 Python 脚本、`attach/office.ts`、`export/{pptx,xlsx}`、`calendar/{personal,library,davMap,slots,planning,reminders}`、`speech-cutter.ts`、`apps/{cases,quotation,index}`。
- 测试：范围内 13 个单测文件 231 项全部通过（skills、mail、campaigns、calendar、meetings、speech-stream、speech-cutter、attach、export、app-runs、app-sharing、light-apps、company-skills）。另写了两个一次性脚本复现 S1、S4、S12、S13。其中一个临时测试文件曾放在 `server/test/` 下，跑完即删；未调用任何真实外部服务。

## 总体评价

**功能正确性**：外发副作用的幂等做得比多数同类产品认真。群发是「先认领再发送、结果不明不重放、只对明确拒绝重试」，日历新建是「requestId 预留 + 指纹 + 结果未知不二次 POST」，轻应用写表是「token + 同事务提交」。主要问题集中在信任边界：Google OAuth 回调没有绑定发起会话，技能文件夹和日历内容成了提示注入的入口。iCalendar 在非 IANA 时区和少数 RRULE 写法上有可复现的偏差。

**性能**：大文件处理普遍有上限和流式意识（录音直接流进 R2、按 8 MB 分块进沙盒、ZIP 按块累计防炸弹、ICS 边读边数、IMAP 限制每封字节数）。短板是日历同步每 10 分钟全量拉取并重建，企业技能每次工具调用都重新读取并哈希全部内容，技能导入整包进内存。

**易用性**：错误提示具体且可操作（各邮箱的授权码提示、Gmail API 未启用或权限不足、CalDAV 只读原因、只读日历给模型的说明）。缺口是「结果未知」之后的恢复路径基本靠用户手工核对，大录音没有分片或断点续传，笔记没有直接导出 Word 的入口。

**代码整洁**：`ics.ts`、`campaigns.ts`、`zip.ts` 职责清晰、注释解释了约束原因。债务有三处：`calendar/index.ts`（1423 行）和 `mail/index.ts`（998 行）把同步、写入、HTTP、助理工具揉在一起；个人技能与企业技能是两套加载语义；工具的 `untrusted` 标记靠各模块自觉，没有统一约束。`apps/*` 与 `campaigns.ts` 的无空格紧凑写法和仓库其他部分风格不一致。

**典型场景**：群发、日历单次事件、100 MB 以内录音转写、轻应用报价都能走通。「助理发送回复」「助理建重复会议」「200 MB 录音」「笔记导出 Word」按当前产品边界走不通，或只能绕行。

**最佳实践差距**：Webhook 验签、退订（RFC 8058 一键退订）、令牌加密和 SSRF 防护达到或接近业界水平。差距在 OAuth 会话绑定与最小权限、技能供应链（无版本锁定、无权限清单）、iCalendar 的 Windows 时区映射、外发幂等键没有传到对端。

## 发现

| # | 严重度 | 角度 | 位置 | 问题与触发条件 | 影响 | 建议 | 证据 | 旧问题？ |
|---|---|---|---|---|---|---|---|---|
| S1 | **P1** | 安全 / 技能信任边界 | `server/src/notes/tools.ts:150-165`（`note_create`，`reversible: true`）；`server/src/runner.ts:944`（`guarded = sideEffect && !reversible && tainted`）；`server/src/skills/index.ts:167-204`（`list()` / `section()`）、`:217`（`skill_load` 的 `untrusted: false`） | 笔记库里任何 `技能/<x>/SKILL.md` 都自动成为技能，name 和 description（最多 600 字）原样进入之后**所有对话**的系统提示。助理读过网页或邮件后（本轮已 tainted）调用 `note_create` 写这个路径不需要确认，因为它是可逆工具。实际：一次提示注入可以落地成长期指令，并在未 tainted 的新对话里生效；预期：写入技能目录应视为提权操作。 | 持久化提示注入。后续对话里不可逆工具和外链访问都不再受 tainted 保护，可诱导外传邮件、日程、笔记。记忆模块已处理同类问题（`runner.ts:1290` 传了 `untrusted`），技能目录漏了。 | ① 助理工具（`note_create / append / edit / move`）写入技能目录时一律要求确认，tainted 时拒绝；② 技能登记改为显式（`skill_sources` 有记录或用户在界面确认过才进系统提示），不再靠文件位置自动生效；③ description 进系统提示前压成单行并限长，标注来源。 | **已跑测试复现**（`writeAssistantNote` 写入后 `skills.section()` 含注入文本） | 新发现 |
| S2 | **P1** | 安全 / OAuth | `server/src/index.ts:180-196`（`googleCallback`）；`server/src/google/auth.ts:90-136`；`server/src/agent.ts:1662-1666` | state 是「DO ID.随机串」，回调只校验随机串存在且未过期，**不校验发起授权的浏览器会话**（注释写明「不经过登录」）。反例：同事 A 在自己账号点「连接 Google」，拿到授权链接后不打开，发给同事 B；B 用自己的 Google 账号同意（同意页是公司自己的 Ardelva 应用，看起来可信）；回调把 B 的 refresh token 存进 **A 的** Durable Object。 | A 的助理可以读 B 的 Gmail（`gmail.readonly`），读写 B 的日历，带 `send` 时还能以 B 的名义发信。需要受害者点链接并同意，15 分钟内有效。 | 发起时在浏览器种一个一次性 Cookie（或把 nonce 绑定登录会话），回调时由 Worker 校验「当前登录用户的 DO ID == state 里的 DO ID」且 Cookie 匹配，否则拒绝。同时加 PKCE。 | 静态阅读（调用链完整核对） | 新发现；`full-code-review.md` 04-3 只写了「真实 OAuth 回调未验」 |
| S3 | **P1** | 安全 / 工具信任标记 | `server/src/calendar/index.ts:1185-1198`（`calendar_agenda` 没有 `untrusted`）、`:1141-1150`（`line()` 输出标题和地点）；整个 `calendar/` 没有任何 `untrusted: true` | 日历事件的标题和地点来自外部：别人发的邀请（Google 默认自动上日历）、ICS 订阅、共享日历。工具结果不标记 untrusted，本轮不会 tainted。对照：`mail_search / mail_read` 已正确标记（`mail/index.ts:781,819`）。 | 一封会议邀请就能把指令送进助理上下文，而且外链外传检查（`runner.ts:950`）和不可逆操作确认都不触发。这是已知的攻击类型（邀请标题注入）。 | `calendar_agenda`、`calendar_free_busy`（如果返回标题）、`inbox_clarify` 等返回外部文本的工具标记 `untrusted: true`；标题和地点截断并包上「外部内容」说明。建议加一条测试：凡返回第三方文本的工具必须带该标记。 | 静态阅读 | 新发现 |
| S4 | **P2** | 功能 / 时区 | `server/src/calendar/ics.ts:116-134`（`TZ_ALIAS` 只有 12 项、`resolveTZ`）、`:137-147`（`vtimezoneOffsets` 只取 STANDARD） | Outlook / Exchange 的 ICS 用 Windows 时区名。未收录的名字（`Romance Standard Time`、`Central Europe Standard Time`、`India Standard Time`、`AUS Eastern Standard Time`、`Mountain Standard Time`、`Korea Standard Time` 等）退回到 VTIMEZONE 的标准时偏移，夏令时期间差 1 小时；没有 VTIMEZONE 时**静默按用户自己的时区**解释。实测：巴黎 2026-07-01 10:00（应为 08:00Z）被算成 09:00Z。 | 跨时区会议在日历页、找空档、提醒里时间错误，且没有任何提示。Outlook.com 和 Exchange 发布的订阅地址是常见来源。 | 引入 CLDR `windowsZones` 完整映射（约 140 项，纯数据）；VTIMEZONE 同时解析 DAYLIGHT 及其 RRULE；实在认不出时把事件标为「时区未识别」，不要静默套用用户时区。 | **已跑脚本复现** | 新发现；`full-code-review.md` 01-3 只写「calendar.test.ts 覆盖重复事件、时区」 |
| S5 | **P2** | 性能 / 同步 | `server/src/calendar/index.ts:113`（10 分钟）、`:114`（过去 30 天 + 未来 120 天）、`:525-535`（Google 分支）、`:489-503`（ICS 分支）；`calendar/google.ts:57-68` | Google 日历每 10 分钟对每个启用的日历**全量**拉 150 天窗口并重建，不用 `syncToken` 或 ETag；而且每次都置 `changed = true`，触发 `calendar_changed` 推送，客户端跟着刷新。ICS 订阅每 10 分钟整份重新下载（上限 20 MB），不带 `If-None-Match / If-Modified-Since`；内容哈希没变才跳过重建，但下载已经发生。 | 配额和带宽浪费，多日历用户的 DO 被周期性唤醒；公共 ICS 源（Outlook、节假日）可能限流；所有在线端每 10 分钟无谓刷新。 | Google 改增量同步（`syncToken`，410 时全量），事件无变化时不发 `changed`；ICS 用条件请求并按 `Cache-Control` 或 `REFRESH-INTERVAL` 放宽间隔。 | 静态阅读 | 新发现 |
| S6 | **P2** | 最佳实践 / 技能供应链 | `server/src/skills/index.ts:439-463`（`importGitHub / update`）、`:132`（zip 取 `HEAD` 或分支） | GitHub 技能按可变分支导入。「更新」直接用最新 HEAD 覆盖，不记录 commit SHA、不展示差异、不需要二次确认。SKILL.md 作为可信指令加载，脚本进沙盒执行。 | 上游仓库被接管或改坏后，用户点一次「更新」就把新指令引入自己的助理。脚本受沙盒约束，但指令可以驱动助理的其他工具。 | 导入时解析并保存 commit SHA，更新前展示文件级差异并确认；技能声明所需能力（联网、写笔记、发信），加载时按清单收窄工具集。 | 静态阅读 | 新发现 |
| S7 | **P2** | 功能 / 易用性（录音） | `server/src/meetings/index.ts:104`（默认 100 MB）、`:885-899`、`:695-711` | 导入音频是单个请求体一次上传，默认上限 100 MB，云端受 Cloudflare 请求体上限约束；没有分片、断点续传或 R2 multipart。请求没有 `content-length`（分块传输）或运行环境没有 `FixedLengthStream` 时，会 `req.arrayBuffer()` 整个读进内存，之后才检查大小。 | 200 MB 录音（约 2 小时 WAV 或高码率 m4a）在云端传不上，只得到「音频超过 100 MB」；弱网下大文件失败后要从头再来；回退路径可能撑爆 128 MB 的 DO 内存。 | 提供分片上传：客户端按 8–16 MB 分片，带会话、序号、摘要，服务端用 R2 multipart 合并；可以复用现有 `addChunk` 的按序去重。回退路径改用 `limitedBody`。 | 静态阅读 | 新发现；与 R02「录音积压」不同，R02 是客户端上传队列 |
| S8 | **P2** | 性能 / 企业技能 | `server/src/skills/company.ts:45-62`（`current`）、`:104-110`（`checked / beforeTool`） | 每次模型请求和**每次工具调用**都执行 `current()`：查一次目录，每个组织查一次列表，每个技能读一次全文（合计最多 12 MB），再对全部内容做 `JSON.stringify` 和 SHA-256。 | 一轮 10 次工具调用就是 10 轮跨 DO 调用和 10 次大对象序列化；单组织 200 人并发时 Org DO 成为热点（与 R04–R06 同类）。 | 让 Org 端返回版本戳（技能版本 + 权限版本），`beforeTool` 只比较戳；戳变化时再取正文。 | 静态阅读 | 新发现 |
| S9 | **P2** | 易用性 / 幂等恢复 | `server/src/calendar/index.ts:818-855`、`:189`（`cal_operations`） | 新建日程结果未知（超时或 5xx）时预留记录保留，同一 requestId 永远返回「上次写入结果未知，请先刷新原日历核对」。系统不会自己去对端查证，`cal_operations` 也从不清理。 | 用户只能人工比对后重新让助理创建（新的 requestId），这时可能真的重复；表无限增长。 | 把 requestId 传到对端做真正的幂等：CalDAV 用它派生 UID 和 href（已有 `If-None-Match: *`，重放得到 412 即「已存在」）；Google `insert` 传客户端生成的 `id`（重放得到 409）。未知结果在下次同步后自动对账。预留记录加 TTL。 | 静态阅读 | 部分对应 `full-code-review.md` 故障矩阵「外部已创建事件却丢回包的幂等恢复未验证」——现状是防重复已实现，恢复未实现 |
| S10 | **P2** | 功能 / 群发恢复 | `server/src/mail/campaigns.ts:390-405`（`control` 只有 cancel / pause / resume）、`:626-665` | 结果不明或失败的收件人在活动内没有「核实后重发」或「标记为已送达」的操作。恢复活动只继续 `queued` 的；要补发只能为这些行新建活动。客户开发用途没有跨活动去重（只有 Smartlead 有，`:228-238`）。 | 500 封中途超时暂停后，那 1 封 unknown 和之后人工补发全靠用户自己记，容易漏发或重复发。 | 增加针对 `unknown / failed` 的逐条处置（确认未送达后重新入队，或确认已送达），并提供「同主题 N 天内已发过」的跨活动提示。 | 静态阅读 | 文档已列「跨活动对账」为待建设，这里是具体缺口 |
| S11 | **P2** | 最佳实践 / OAuth 最小权限与明文回退 | `server/src/google/auth.ts:9-13`；`server/src/secure.ts:80-85`；`server/src/mail/index.ts:258` | ① 日历申请的是完整 `calendar` 范围（含 ACL 和日历管理），实际只用到事件读写和日历列表。② 没配 `MASTER_KEY` 时 `SecretBox.seal` 退回明文 `p:`，Google refresh token、IMAP 授权码、CalDAV 密码都会明文落库。只有群发凭据强制要求加密（`campaigns.ts:206-211`）。 | 权限过宽会加重 Google 审核负担，也放大泄露面；私有化部署漏配密钥时，长期凭据明文存在 SQLite 和备份里，只有一条 `console.warn`。 | 范围改为 `calendar.events` + `calendar.calendarlist.readonly`；外部账户凭据统一用严格模式，未配置时拒绝连接并在设置页提示。 | 静态阅读 | 新发现；与 R11（客户端令牌）不同 |
| S12 | P3 | 功能 / RRULE | `server/src/calendar/ics.ts:324-343`、`:428-432` | `WKST` 被忽略，周固定从周一起算。`FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=SU,TU`（起始 2026-01-06）应得 01-06、01-18、01-20、02-01，实际得 01-06、01-11、01-20、01-25。另外：`EXDATE;VALUE=DATE` 用在有时刻的事件上不生效（实测 5 次应为 4 次）；`UNTIL` 为浮动时间时按用户时区而不是 DTSTART 的时区；`BYWEEKNO / BYYEARDAY / HOURLY`、`RANGE=THISANDFUTURE` 不支持，其中不认识的 FREQ 会退化成只显示一次。 | Apple 日历在美国区域会写 `WKST=SU`，隔周且含周日的事件会错位一周。其余是少见写法。 | 实现 WKST；EXDATE 按日期兜底匹配；不支持的规则给事件打「重复规则未完全支持」标记，不要静默显示成单次。 | **已跑脚本复现**（WKST、EXDATE 两项） | 新发现 |
| S13 | P3 | 功能 / 邮件头 | `server/src/mail/delivery.ts:78`、`:91` | 主题按 15 个码点切分后做 Base64 编码。含 emoji 等 4 字节字符时单个编码字长 92，超过 RFC 2047 的 75 上限。显示名最多 50 个字，整体编码成一个编码字，中文时约 212 个字符。 | 部分 MTA 或反垃圾系统对超长编码字降分或显示乱码，影响到达率。 | 按 UTF-8 字节数切分（每段不超过 45 字节），显示名同样处理。 | **已跑脚本复现**（主题） | 新发现 |
| S14 | P3 | 合规 | `server/src/mail/delivery.ts:65-104` | 营销邮件正文只有退订链接，没有强制的发件方实体名称和邮寄地址（CAN-SPAM 要求）；签名是可选的自由文本。也没有在启用发件时检查发件域的 SPF / DKIM / DMARC。 | 面向美国或欧盟收件人的 Newsletter 合规和到达率风险由用户自担，产品没有提示。 | Newsletter 用途下要求填写实体和地址并自动写入页脚；启用时做一次 DNS 检查，给出提示。 | 静态阅读 | 文档 `mail-campaigns.md` 把 DNS 列为待验收；地址要求没有提到 |
| S15 | P3 | 性能 / 内存 | `server/src/skills/index.ts:22-23`、`:354-411`、`:550`；`server/src/attach/zip.ts:15-16` | 技能包（最大 60 MB）整包读进内存后再逐文件解压，单个技能的文件还会全部攒在 `files` 数组里再写。另外 `readZip` 的 50 MB 总量上限是**整包累计**的，一个包里装多个技能时，后面的技能会报「解压后太大」而只导入一部分。 | 大仓库导入接近 128 MB 的 DO 内存上限；整仓库导入（例如几十个带模板的技能）只成功前几个。 | 逐文件解压后立即写入并释放；总量上限按技能分别计。 | 静态阅读 | 新发现 |
| S16 | P3 | 功能 / 邮件同步 | `server/src/mail/index.ts:515-519`、`:379-383`、`:604-607` | Gmail API 每次只列最新 200 封，更早的未处理邮件不会留下任何记录就被跳过；IMAP 分支超过 200 封同样直接推进游标。超过每日上限的邮件记为 `limit` 后游标照常前进，第二天不会补分析。 | 长假后或首次连接大邮箱时，中间一段邮件悄悄不进待办，用户以为都看过了。 | 跳过时写一条可见记录（「有 N 封较早邮件未分析」），`limit` 的邮件次日额度恢复后补处理，或提供手动补扫。 | 静态阅读 | 新发现 |
| S17 | P3 | 性能 / 数据增长 | `server/src/mail/campaigns.ts:59-60`（`mail_events`）；`server/src/calendar/index.ts:189` | `mail_events`（回调去重表）和 `cal_operations` 只增不删。 | 长期运行的账号 SQLite 持续增长。 | 分别加保留期（例如 90 天和 30 天），放在现有的维护周期里清理。 | 静态阅读 | 新发现 |
| S18 | P3 | 整洁 / 可维护性 | `server/src/skills/index.ts` 对比 `skills/company.ts`；`calendar/index.ts`、`mail/index.ts`；`apps/*.ts` | ① 个人技能通过 `skill_load` 的工具结果加载，企业技能写进系统提示段落，沙盒目录、大小上限、文件读取各写一套。② 两个大文件把存储、同步、HTTP、工具定义放在一个类里。③ `apps/` 与 `campaigns.ts` 的无空格紧凑风格和仓库其余部分不一致，评审和比对成本高。④ `untrusted / sideEffect / reversible` 靠每个工具手写，没有类型或测试约束（S1、S3 的根因）。 | 新增技能来源或日历提供方时容易漏掉安全标记和上限。 | 抽一个 `SkillSource` 接口（列表、读取、文件），两种来源共用加载和沙盒同步；工具定义加一个必填的「数据来源」字段（internal / user / external），由它推导 untrusted；统一格式化工具。 | 静态阅读 | `full-code-review.md` 07-2 已点名大文件，这里补充范围内的具体文件 |
| S19 | P3 | 易用性 / 导出 | `server/src/export/index.ts:17-20`、`:56-57`；`server/src/notes/http.ts:82-120`；`server/src/apps/pdf.ts:106-112` | ① 笔记只有「导出 PDF」（需要沙盒），没有直接导出 Word 的入口；`export/docx.ts` 只给助理的生成文件工具用，而且它的 Markdown 解析不处理图片、嵌入、任务列表、公式。② 报价 PDF 不内嵌中文字体（声明 SimSun 但不嵌入），在没有该字体的阅读器上中文可能不显示——文档已说明。 | 「把笔记导出成 Word 发给客户」只能让助理重新生成一份，图片和格式会丢；报价单在部分手机阅读器上中文缺字。 | 笔记导出 Word 走已有的 docx 内置技能（沙盒），或在 `export/docx` 补上图片和任务列表；报价 PDF 内嵌子集字体，或复用沙盒的 PDF 渲染。 | 静态阅读 | ② 是已记录的限制，没有回归；① 新发现 |

## 典型场景走查

**1. 连接 Gmail 后让助理起草并发送回复 —— 只能走到「起草」**
连接（`mail/index.ts:980-984` → `google/auth.ts`）、定时分拣、生成详情笔记和建议回复都能走通，笔记里给出「在 Gmail 里回复」的预填链接（`triage.ts:156-162`）。卡点：助理只有 `mail_search` 和 `mail_read` 两个只读工具，没有发送或存草稿的能力；`gmail.send` 范围只给群发用。「发送」要用户点链接到 Gmail 自己发，这是当前产品边界（`light-apps.md` 的「受控发信」列为后续）。另外，连接这一步受 S2 影响。

**2. 跨时区创建带重复规则的会议 —— 助理路径走不通，手动路径部分可用**
助理的 `calendar_add_event`（`calendar/index.ts:1247-1298`）支持 `tzid`，确认卡同时显示两个时区的时间，这点做得好；但没有重复规则参数，也不能邀请别人。重复事件只能在内置日历（`personal.ts`）里手动建。写到外部 CalDAV 的事件用 UTC 时刻（`ics.ts:545-566`），单次事件没问题。外部日历的重复事件「整个系列改时间」被明确拒绝，提示去原 App 改（`:875`）。读取方向上，来自 Outlook 的跨时区会议可能差 1 小时（S4）。

**3. 上传 200 MB 录音转写成会议纪要 —— 云端走不通**
默认上限 100 MB，直接返回 413（S7）。私有化部署调大 `MAX_AUDIO_IMPORT_MB` 后可以：流式进 R2 → 按 8 MB 分块进沙盒 → ffmpeg 切成 30 秒的 mp3 → 逐段转写、失败按指数退避重试、失败行可重新转写，这一段设计稳妥。没有沙盒时只接受 25 MB 以内的常见格式。体验上的问题：上传没有断点续传；导入音频的时间轴是「接在已有录音后面，或从现在算起」，不是录音的真实时间。

**4. 把笔记导出为 PDF / Word —— PDF 可以，Word 没有直达入口**
PDF 有后台任务、版本校验和品牌键（`notes/http.ts:96-120`），依赖沙盒；没有沙盒时返回 503 并说明原因。Word 见 S19。

**5. 群发 500 封中途失败后恢复 —— 能走通，收尾靠人工**
预览（最多 1000 人，15 分钟快照）→ 审批 → 每轮维护最多 10 封、5 秒时间片 → 明确拒绝按 `Retry-After` 或 30 / 60 / 120 秒退避最多 3 次 → 超时记为 `unknown` 并暂停活动、绝不自动重放 → 用户点恢复后继续剩余的 `queued`。退订、硬退信、投诉在提交前再检查一次（`campaigns.ts:580`），滚动 24 小时限额按发件配置计（`:590-605`）。卡点见 S10：`unknown` 的那一封没有活动内的处置入口。

## 行业最佳实践差距

| 实践 | 现状 | 差距 | 建议优先级 |
|---|---|---|---|
| OAuth：state 绑定用户代理会话 + PKCE | state 是一次性随机串 + DO ID，15 分钟过期 | 不绑定浏览器会话，没有 PKCE（S2） | 高 |
| OAuth 最小权限 | `gmail.readonly`、`gmail.send` 按需分开申请，这点好 | 日历用完整 `calendar` 范围（S11） | 中 |
| 令牌静态加密 | AES-GCM + HKDF 分域 + 多密钥轮换 | 未配主密钥时静默明文，只有群发凭据强制加密（S11） | 中 |
| Webhook 验签 | Smartlead 按 Standard Webhooks 对原始字节做 HMAC，5 分钟时效，事件 ID 去重；SES 用共享密钥头并做定时安全比较；旧密钥保留 90 天 | SES 没有采用 SNS / EventBridge 的签名方案，共享密钥依赖 TLS 和保密；可以接受 | 低 |
| 外发幂等键 | 本地「认领后发送」+ 不明结果不重放；日历 requestId 预留 | 幂等键没有传到对端（CalDAV UID、Google event id、SES 标签只用于回执），所以无法自动对账（S9、S10） | 中 |
| 邮件合规 | `List-Unsubscribe` + One-Click、GET 只显示确认页防止扫描器误退订、主题级许可、硬退信和投诉不可解除、不可变许可日志 | 没有强制的实体和地址页脚，没有发件域认证检查，没有订阅双重确认（文档已列）（S14） | 中 |
| iCalendar RFC 5545 | 保留未知属性原样写回、DST 空档不占 COUNT、SEQUENCE / DTSTAMP 维护、内置 CalDAV 服务带 VTIMEZONE | Windows 时区映射不全、VTIMEZONE 只读标准时、WKST、THISANDFUTURE、部分 BY* 规则（S4、S12） | 中 |
| 增量同步 | CalDAV 用 ctag 跳过未变的日历 | Google 不用 syncToken，ICS 不用条件请求，Gmail 用时间窗口而不是 historyId（S5） | 中 |
| 技能 / 插件沙盒模型 | 脚本在容器沙盒里运行，文件按对话隔离，企业技能按实时权限读取、不落个人库 | 没有能力清单，没有版本锁定和更新差异；技能目录等于可信指令且可以被助理自己写入（S1、S6） | 高 |
| 工具输出的信任分级 | 有 tainted 机制、外链外传检查、不可逆操作确认 | 标记靠手写，日历类工具漏标（S3）；「可逆」写入可以改变后续对话的指令面（S1） | 高 |
| 大文件上传 | 流式进对象存储，分块进沙盒 | 没有可续传的分片上传协议（S7） | 中 |

## 待验证的疑点

1. **邮件笔记里的远程图片**：`triage.ts:186` 把邮件主题原样写进笔记，正文放在引用块里。主题或正文里的 `![](https://tracker/…)` 是否会在 Web / iOS 渲染时发起请求（相当于邮件追踪像素），取决于 Markdown 渲染器对外部图片的策略，没有核实渲染端。任务行不会被注入（引用块前缀让 `TASK_LINE` 不匹配，已核对）。
2. **Gmail API 发信后的回复匹配**：`campaigns.reply()` 用 `In-Reply-To` 里的 token 或 `provider_id` 匹配（`:671-689`）。SES 会改写 Message-ID，代码用 `provider_id` 兜住了；Gmail API 是否保留自定义的 `Message-ID: <token@域>` 无法在不调用真实服务的前提下确认。如果被改写，Gmail 渠道的「已回复」统计会漏。
3. **`google.release()` 的连带撤销**（`auth.ts:159-171`）：撤销一个 refresh token 会撤销该 Google 用户对这个 OAuth 客户端的整个授权。如果同一个 Google 账号被两个 Ardelva 账号连接，其中一个断开可能让另一个失效。需要用真实账号验证。
4. **ICS 订阅的内存峰值**：20 MB 文本做字符串拼接，再 `parseICS`、`splitFeed`、逐份序列化（`calendar/index.ts:356-372`、`:1406-1423`），峰值可能到原文的数倍，接近 128 MB。没有实测。
5. **紧急邮件推送标题**：`mail/index.ts:658-664` 的推送标题来自模型对外部邮件的概括（「安全事件：…」）。攻击者可以构造邮件让用户手机收到看起来像系统发出的安全通知，是否构成可利用的钓鱼面要结合推送的展示样式判断。
6. **`speech-stream.ts:463,518`**：握手或换句期间缓冲超过 30 秒 PCM 后的音频被静默丢弃，没有通知客户端。上游长时间不返回 `done` 时会先触发超时失败，所以实际能否丢到有感知的程度没有验证。
7. **轻应用并发重复提交**：`apps/runs.ts:99-112` 先查后插，同一个 run ID 的两个并发请求在 DO 单线程下应当串行，但 `start` 内有 `await`；第二个请求在第一个插入之后、完成之前到达时会拿到 `running` 状态返回，这符合预期。只有在两者都通过第一次 `find` 时才会主键冲突并抛出未包装的 500，判断在 DO 输入门控下不会发生，没有实测。
