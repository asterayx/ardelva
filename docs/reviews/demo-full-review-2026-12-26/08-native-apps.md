# 08　原生端（iOS / Mac / 扩展 / Android / Windows）

基线：`demo@c53d311`。返回[总报告](../demo-full-review-2026-12-26.md)。

## 范围与方法

- 范围：`Ardelva/`（不含 `Resources/` 构建产物）、`Mac/`、`Extensions/`、`Android/`、`Windows/`、`Package.swift`、`ArdelvaTests/`、`ArdelvaUITests/`、`i18n/`、`swiftpm/`，并对照 `server/core/{local,sync}.ts`、`server/web/ui/HtmlPreview.tsx` 核对桥和同步的另一半。
- 方法：只读静态审查（Linux，无 Xcode / Swift 工具链，Swift 测试没有运行）。唯一实际运行的是 `npx tsx --test test/i18n-consistency.test.ts`（6/6 通过）。下文证据级别除注明外都是「静态阅读」。
- 已读过 `docs/full-code-review.md`、`docs/review-followup.md`、`docs/ssot-code-review.md`：S01–S13、R01–R11 已整改的不重复；仍残留的标「旧问题残留」。

## 总体评价

**功能正确性**：同步主干做得扎实——换账号有 `switching` 落盘日志和「上一个账号」备份文件夹，批量删除有闸门，待同步有带代号的 `Pending` 日志，编辑器保存有基线（rev / inode / 内容）校验并能落恢复稿（S11 整改确实在）。问题集中在外围：WebView 桥只对一种消息校验了主框架；分享扩展「发到 App」的收件箱不分账号；录音在换耳机和磁盘写失败两种情况下会静默丢音频；`read()` 把读失败当空文本，有一条路径会据此覆盖原文。

**性能**：对话文件拆分、后台编码、`warmPageIndex` 后台预热、哈希按大小 + 修改时间缓存都是对的方向。但笔记库的状态文件仍是「每次自动保存整份重写」，启动时在主线程同步扫全库，改名、待办汇总也在主线程读全部 Markdown，库大了以后会成为主要卡顿来源。

**易用性**：离线可写、同步状态有图标和待同步清单、锁屏小组件隐藏内容、Spotlight 默认关闭且按账号隔离，这些都好。差距在系统集成的深度：小组件不可交互、快捷指令只有翻译和提问两个、分享网页不能直接存进知识库、退出登录时不提示还有未同步的修改。

**代码整洁**：「规则只写一份 TypeScript」在同步、本机接口上落实得好（Swift 确实只读写文件）。但文档承认的四处重复之外还有几处新的 Swift 重复规则；约 13 个只用 Foundation 的文件没进 `Package.swift`；`try?` 340 处、`nonisolated(unsafe)` 14 处、`@unchecked Sendable` 18 处、`MainActor.assumeIsolated` 12 处，工程仍是 Swift 5 语言模式。

**典型场景**：五个场景里，离线编辑 + 冲突、Windows 登录主流程通顺；Safari 分享、两小时录音、换账号各有一处会让用户丢东西或串账号的缺口（见走查）。

**行业最佳实践**：登录用 PKCE + `ASWebAuthenticationSession`、Android 壳的顶层框架桥令牌、Tauri 能力拆分和 `site_path` 测试都达到了基线。缺的是发布工程：没有隐私清单、没有线上崩溃 / 卡顿监控、Windows 和 Mac 录音助手没有自动更新和签名、原生 CI 目前只能手动触发。

## 发现

| 编号 | 严重度 | 角度 | 位置 | 问题与触发条件 | 影响 | 建议 | 证据级别 | 是否旧问题 |
|---|---|---|---|---|---|---|---|---|
| M1 | P1（真机确认子框架可达后升 P0） | 功能 / 安全 | `Ardelva/Design/Markdown/WebEmbed.swift:240-260`（只有 `library` 在 247 行查 `isMainFrame`）；处理方 `Ardelva/Views/WebScreenView.swift:281,336-338`、`WebEmbed.swift:569-591`、`Ardelva/Notes/WebNoteEditor.swift:269` 起 | `EmbedPage.received` 只对 `library` 消息校验「主框架 + `ardelva-embed` 协议」，其余类型直接交给 `onMessage`。不可信 HTML（模型生成的 `html` 代码块、`.html` 附件、空间里别人写的文档）渲染在 `/api/preview` 的 iframe 里（`previewCSP` 第 81 行带 `allow-scripts`）。WKWebView 的脚本消息处理器对子框架也可见，所以这段脚本可以 `postMessage({type:"api",method:"DELETE",path:"/notes/…"})`、`{type:"link",url:"任意协议"}`、`{type:"copy"}`。实际：被当成页面自己的请求，带登录令牌转给服务器或本机笔记库。预期：只有内置页面的主框架能用桥 | 打开一段恶意 HTML 预览就可能被盲写 / 盲删笔记、表格，剪贴板被改，被拉起任意 App。回复只回主框架，所以是「能写不能读」 | `received` 开头对所有类型统一要求 `message.frameInfo.isMainFrame` 且来源协议是 `ardelva-embed`（Android 壳已用桥令牌防同一问题）；`link` 只放行 http / https / mailto / tel | 静态阅读；子框架能否拿到处理器未在真机验证 | 新问题 |
| M2 | P1 | 功能 / 账号隔离 | `Extensions/Share/ShareViewController.swift:150`；`Ardelva/Agent/AgentRunner.swift:135-137`；`Ardelva/Shared/Inbox.swift` | 分享扩展「发到 App 继续」写入的 `InboxItem` 不带 `account`，App 端 `Inbox.take(notes: false)` 也不按账号过滤。反例：账号 A 登录时分享一段文字但没打开 App → 退出、登录账号 B → 打开 App，这段内容连同附件作为新对话发到 B 的服务器。存进知识库的那类条目是带账号的，只有这条路漏了 | 内容跨账号、跨部署泄露（家用账号的内容进了公司私有部署，或反过来） | 入箱时写入 `CloudAccount.noteIdentity`，取出时只取当前账号的；别的账号的留着并在界面上提示 | 静态阅读 | 新问题 |
| M3 | P1 | 功能 / 录音 | `Ardelva/Notes/Meetings.swift:458-470` | iOS 会议录音只监听 `interruptionNotification` 和 `mediaServicesWereReset`，没有监听 `AVAudioEngineConfigurationChange` / 路由变化（`DictationMic.swift:98`、`VoiceConversation.swift:231`、`Mac/Recorder.swift:271` 都处理了）。反例：录音中插拔耳机或蓝牙耳机断开 → 引擎停止，界面仍显示「录音中」 | 会议后半段没有声音，用户到结束才发现 | 监听配置变化，重装 tap 并重启引擎；重启失败时把状态改成暂停并提示 | 静态阅读 | 新问题 |
| M4 | P1 | 功能 / 录音 | `Mac/TrackWriter.swift:136-151`（iOS、Mac 共用） | `openSegment` 用 `try? AVAudioFile(forWriting:)`，失败后 `writeFrame` 的 `guard let file … else { return }` 把之后所有音频丢掉；`file.write` 抛错只是关掉分片。没有任何错误传给录音界面，全工程也没有剩余空间检查。反例：磁盘写满或目录不可写 | 录音静默丢失，电平表还在动，用户无从知道 | 打开 / 写入失败上报给录音器，转成「已暂停：存储空间不足」；开始录音前和每个分片前查可用空间 | 静态阅读 | 新问题 |
| M5 | P1 | 功能 / 数据 | `Ardelva/Notes/NotesStore.swift:817-819`、`1137-1145` | `read()` 是 `(try? String(contentsOf:encoding:.utf8)) ?? ""`，读失败和空文件无法区分。`append(to:)` 以它的结果为底稿再整篇 `write`。反例：一篇不是合法 UTF-8 的 `.md`（外部导入的 GBK 文件）→ 在对话里「追加到这篇笔记」→ 原文被只含追加段的新内容覆盖，随后同步到服务器 | 特定文件原文丢失并传播到服务器 | `read` 改成会抛错（或返回可选值），`append`、`leave`（887 行按空内容删笔记）、页面索引遇到读失败时中止而不是当空处理 | 静态阅读 | 新问题 |
| M6 | P1 | 性能 | `Ardelva/Notes/NotesStore.swift:822-830` | `mutate()` 每保存一次就把整份同步状态（全部条目）编码并原子写盘，在主线程上；`pending.record` 还要遍历全部条目。编辑器自动保存、勾待办都走这里，代价随笔记总数线性增长 | 几千篇笔记的库里每次自动保存都有可感知的卡顿，也白耗闪存和电量 | 待同步日志单独存小文件（只追加或只含 pending），完整状态只在一轮同步结束时写；编码和写盘挪到串行后台队列 | 静态阅读 | 新问题 |
| M7 | P2 | 性能 | `Ardelva/Notes/NotesStore.swift:171` 起（`init` 同步 `reload()`）、`676`（`allTasks`）、`815`（`exists`）、`963`（`relink`） | 启动时在主线程同步扫全库（代码注释自己写了「笔记多时重扫整个文件夹要一秒多」）；新建文件夹、移动、删除后也同步重扫；改名时 `relink` 在主线程读所有 Markdown；`exists` 每次线性遍历并对每项做 NFC + 小写 | 大库冷启动白屏时间变长，改名、整理文件夹时卡住 | 启动先用上次的索引快照显示，后台扫描完成再替换；维护 `key → Item` 字典；`relink` 像 `warmPageIndex` 一样放后台 | 静态阅读 | 新问题 |
| M8 | P2 | 功能 / 易用 | `Ardelva/Cloud/CloudSession.swift` 约 `1393-1411`（`signOut`）；`Ardelva/App/AppSidebar.swift:906-915`；`Ardelva/Notes/NotesStore.swift` 约 `1208-1275` | 退出登录不做最后一次同步，也不看 `pendingChanges`；确认框写的是「笔记和设置留在服务器上，重新登录就回来」。反例：离线改了三篇 → 退出 → 登录另一个账号：旧文件夹被挪成「笔记（上一个账号 日期）」，那三篇既没上传，重新登回原账号时也不会并回去 | 未同步的修改被悄悄搁在备份文件夹里，用户以为已经在服务器上 | 退出前有待同步项时先尝试同步；仍有剩余就在确认框里列出条数；登回原账号时提示从备份文件夹恢复 | 静态阅读 | 新问题 |
| M9 | P2 | 功能 / 录音 | `Mac/Uploader.swift:130` | 顺序上传：一个分片持续 5xx / 401 / 408 / 429 时重试 6 次后 `scheduleRetry(); return`，后面的分片全部等它。R02 只解决了「读不出来的分片跳过」 | 一个坏分片堵住整场会议的上传和转写 | 超过次数的分片移到 `failed/`（iOS 端已经这么做）继续传后面的，并在菜单里显示 | 静态阅读 | 旧问题残留（R02） |
| M10 | P2 | 功能 / 同步 | `Ardelva/Notes/NoteSync.swift:329-332`、`121` | 下载分支先 `files.hash(to) != expect` 再 `files.write`，两步之间没有一直持有 `fileLock`，而编辑器保存（`WebNoteEditor.swift:381`）在主线程持锁写同一文件，存在检查后被改的窗口。另外 `url(p) = root.appendingPathComponent(p)` 不校验结果仍在库内，只依赖服务器路径可信 | 极小窗口内服务器版本覆盖刚保存的本机修改；服务器或中间人给出 `../` 路径时可写出库外 | 比较和写入放进同一次加锁；`url(p)` 标准化后校验前缀，失败就抛错 | 静态阅读 | 新问题 |
| M11 | P2 | 安全 / Android | `Android/android/app/src/main/AndroidManifest.xml:10`；`Android/android/app/src/main/java/ai/ardelva/android/ShellPlugin.java:77` | 全应用 `usesCleartextTraffic="true"`，没有 `network_security_config`；桥令牌校验是 `expectedToken == null \|\| …`，WebView 不支持 `DOCUMENT_START_SCRIPT` 时令牌为空，校验直接放行 | 明文 HTTP 下会话和内容可被同网段窃听；旧 WebView 上 iframe 可借桥调壳命令 | 默认禁明文，只对用户明确填写的内网地址放行；不支持该特性时拒绝桥调用或提示升级 WebView | 静态阅读 | 新问题 |
| M12 | P2 | 安全 / 发布 / Windows | `Windows/src-tauri/tauri.conf.json:12`；`Windows/src-tauri/Cargo.toml`；`Windows/src-tauri/src/lib.rs`；`.github/workflows/windows.yml` | `"csp": null`；没有 `tauri-plugin-updater`，安装包未签名；配置里的服务器地址解析失败时 `expect` 直接崩溃；`save_config` 不是原子写；登录中的 PKCE 状态只在内存里 | 安全修复到不了已安装的用户，SmartScreen 拦截；配置文件写坏后应用起不来；登录途中应用被关就要重来 | 加签名和带签名校验的更新；给本地壳页面配 CSP；配置损坏时回到设置页；配置用「写临时文件再改名」 | 静态阅读 | 部分旧（签名、更新在 windows.yml 里注明以后再做） |
| M13 | P2 | 整洁 / 并发 | `project.yml:26`；`Package.swift`；例 `Ardelva/Core/JSCore.swift`、`Ardelva/Notes/LocalNotesAPI.swift` | 工程是 Swift 5 语言模式，靠 `nonisolated(unsafe)`（14 处）、`@unchecked Sendable`（18 处）、`MainActor.assumeIsolated`（12 处）绕过检查。`LocalNotesAPI.attach` 的闭包里用 `assumeIsolated`，一旦有人从后台线程调 `local.request` 就会崩溃 | 数据竞争靠约定而不是编译器保证，新增调用点容易踩 | 先对 Foundation-only 的包目标开 Swift 6 严格并发（Linux CI 能跑），再逐个模块推进；`assumeIsolated` 处加主线程前置断言或改成 `@MainActor` 接口 | 静态阅读 | 新问题 |
| M14 | P2 | 整洁 / 约定落实 | `Ardelva/Notes/LineDiff.swift`、`Ardelva/Notes/NoteAnchor.swift`、`NotesStore.swift` 的 `conflictOriginal`、`Ardelva/Notes/NotePaths.swift`（`rewriteLinks` / `tags` / `aliases`）；`Package.swift` | 除 `app-shared-code.md` 承认的四处外，行级差异、锚点、冲突副本文件名正则、双链改写仍是 Swift 重写的规则（网页有对应 `web/lib/linediff.ts`、`noteAnchor.ts`、`paths.ts`）。另有约 13 个只用 Foundation 的文件没进 `Package.swift`（`CloudTasks`、`OfficeExtractor`、`CloudAPI`、`CloudConfigSync`、`LLMCore`、`ServerAssist`、`MeetingCaptions`、`SyncFailures`、`Translator` 等），4 个测试文件（`ChatInputFieldTests`、`ConversationCacheTests`、`TypographyRenderTests`、`ZipReaderTests`）不在 Linux 测试目标里 | 两端规则悄悄走偏；这些文件的回归只能等手动跑 macOS CI 才发现 | 把这几处登记到 `server/core/methods.ts` 或补共用对照用例；加一个 CI 检查：只 `import Foundation` 的文件必须在 `Package.swift` 列表里 | 静态阅读 | 部分旧（四处重复已记录，其余是新的） |
| M15 | P2 | 最佳实践 / 上架 | 全仓库（`git ls-files` 无 `PrivacyInfo.xcprivacy`）；`Ardelva/Design/Markdown/WebEmbed.swift:328-345`；`project.yml` | 没有隐私清单（代码用到了 UserDefaults、文件时间戳等需要申报原因的 API）；`setInputAccessory` 用运行时改写 WebKit 私有类 `WKContent*`；在 Swift、三本词典和网页界面里都搜不到「删除账号」入口（App 内可以注册）；`aps-environment` 写死 `development` | 提交 App Store 时可能被拒或收到警告邮件；系统升级后私有类改名会让输入栏失效 | 补 `PrivacyInfo.xcprivacy`；私有类改写加存在性判断和降级；提供应用内删除账号入口（或跳转到网页的对应页面） | 静态阅读（检索未命中） | 新问题 |
| M16 | P2 | 最佳实践 / 可观测 | `Ardelva/App/HangWatch.swift`（仅 DEBUG）；`Ardelva/Core/JSCore.swift:80` 起；全工程 `try?` 340 处、`try!` 20 处 | 发布版没有任何崩溃、卡顿上报（检索不到 MetricKit 或任何崩溃收集）；`JSCore.call` 出错时返回 nil，只在 DEBUG 打印。规则包抛错在线上表现为「功能没反应」 | 线上问题只能靠用户描述；规则包和 Swift 不匹配时无声失效 | 接 MetricKit，把诊断写到本机并由用户在「运行统计」里主动导出（符合数据不出域）；`JSCore.call` 的失败计入 `SyncFailures` 一类的本机统计 | 静态阅读 | 新问题 |
| M17 | P3 | 安全 | `Ardelva/App/ArdelvaApp.swift:147` 及同一 `onOpenURL`；`Ardelva/Notes/Meetings.swift`（`handleHelperURL`）；`Mac/AppHandoff.swift:54` | `ardelva://` 各入口不验证来源：任何 App 都能伪造 `ardelva://recorder?event=…` 改录音状态；`translate` 主机实际是新建一条灵感笔记（看起来是笔误）；Mac 端把 URL 里的 `id` 直接拼进 `/meetings/\(id)`，没有用 `API.segment` 转义 | 别的 App 可以干扰录音界面或让录音助手请求任意 `/meetings/…` 子路径 | 录音事件带一次性配对码；`id` 做路径段转义并校验格式；修正 `translate` 的处理 | 静态阅读 | 新问题 |
| M18 | P3 | 易用 | `Ardelva/Views/WebScreenView.swift:338` | 网页发 `paste` 消息时直接读 `UIPasteboard.general.string`，iOS 16 起每次都弹「允许粘贴」；结合 M1，子框架也能触发这个弹窗 | 打扰用户，并且是一个可被滥用的系统弹窗入口 | 改用系统粘贴菜单或 `UIPasteControl`，并限制为用户手势触发 | 静态阅读 | 新问题 |
| M19 | P3 | 易用 / 系统集成 | `Extensions/Widgets/ArdelvaWidgets.swift`；`Ardelva/Intents/AppIntents.swift`；`Extensions/Share/ShareViewController.swift`；`Ardelva/App/ArdelvaApp.swift`（`WidgetFeed.refresh` 只在进后台时调用） | 小组件是静态的，不能直接勾待办，内容只在 App 进后台时刷新；快捷指令只有「翻译」「提问」，没有新建笔记、加待办、追加到今日笔记；分享网页只能发到对话，不能直接存进知识库；分享扩展里一次读入最多 5 张原图并在扩展内解析文件 | 和同类笔记 App 相比系统入口偏少；大图或大文件分享可能撞上扩展内存上限 | 用 `AppIntent` 按钮做可交互小组件；补 3–4 个笔记和待办的快捷指令；分享网页时提供「存到知识库」；扩展里只落文件，解析交给主 App | 静态阅读（内存上限未实测） | 新问题 |
| M20 | P3 | 功能 / 发布 | `Mac/Account.swift`；`Ardelva/Storage/Keychain.swift`；`Ardelva/Notes/Meetings.swift`（`MeetingUploader`） | Mac 录音助手没有自动更新；`Keychain.set` 和 `Secrets.set` 不看 `SecItemAdd` 的返回值（登录处靠回读兜底，其他密钥没有）；别的账号留下的录音分片一直留在磁盘上，没有界面能看到或清理 | 旧版录音助手长期在用户机器上；钥匙串写失败时配置看起来保存了、实际没有；磁盘被看不见的录音占用 | 加 Sparkle 或至少启动时查版本并提示；钥匙串写入失败时向上抛错；设置里列出「不属于当前账号的录音」并可删除 | 静态阅读 | 新问题 |
| M21 | P3 | 易用 / 本地化 | `Android/shell/index.html`、`Windows/shell/index.html`（`lang="zh-CN"`）；`Android/.../ShellPlugin.java`、`Windows/src-tauri/src/device.rs`；分享扩展的提示词 | 壳自己的设置页、Toast、错误信息和设备工具的返回文字都是写死的中文，不走三本词典；`i18n-consistency` 测试也覆盖不到 | 英文用户在填服务器地址、登录失败、设备工具出错这些最需要看懂的地方看到中文 | 壳页面按 `navigator.language` 取词；原生错误返回错误码，文字交给网页的词典 | 静态阅读；i18n 一致性测试已跑（6/6 通过，但不含这些文件） | 新问题 |

## 典型场景走查

**1. 地铁里离线记笔记，出站后同步，其间电脑端改了同一篇**
离线保存走 `LocalNotesAPI` → `NotesStore.mutate`，修改落盘并记进 `Pending`；出站后 `scheduleSync` 触发 `sync.ts` 的 `pull` / `push`，两边都改过时先做合并，合不了就在本机生成「（冲突副本 …）」并保留服务器版本，这条主线是通的。体验上的缺口：冲突副本只是多出一个文件，没有并排对比和「保留哪一份」的入口；每次保存的代价见 M6；如果同步进行到一半 App 被系统杀掉，已上传成功的版本号还没写进状态文件（见疑点 3）。

**2. Safari 分享网页到 Ardelva**
扩展能读到 URL 和选中的文字，可以「发到 App 继续」或在扩展里直接问一句。缺口：不能把网页直接存进知识库（M19）；发到 App 的内容不带账号，换账号后会进到另一个账号的对话里（M2）；提示词是写死的中文（M21）；发通知前没有检查通知权限，被拒绝时用户得不到任何「已收到」的反馈。

**3. Mac 菜单栏录 2 小时会议并上传**
分片写成 16 kHz AAC、边录边传、睡眠和退出有处理、元数据在写入队列里同步落盘，主流程稳。风险点：磁盘写满时静默丢音频（M4）；一个分片持续 5xx 会堵住后面全部分片（M9）；录音助手没有自动更新（M20）。同一场景放到 iPhone 上，中途换耳机会让录音停掉而界面不变（M3）。

**4. 退出登录后换账号登录**
`signIn` 会等正在进行的同步结束再换文件夹，`prepareAccount` 用 `switching` 日志保证崩溃后能接着完成，Spotlight 和小组件在退出时清空，录音按账号隔离（S04），这些都对。缺口：退出时不提示未同步的修改，旧账号的未同步内容被搁在备份文件夹里（M8）；分享收件箱串账号（M2）；旧账号的录音分片留在盘上没有入口（M20）；退出后笔记文件仍留在设备上，而确认框只说了会删对话缓存，共用设备时需要说清楚。

**5. Windows 壳登录并接收更新**
登录走系统浏览器 + PKCE + 深链接回调，导航和新窗口都限制在服务器源内，`site_path` 的开放重定向过滤有测试，主流程通。「接收更新」这半个场景目前不成立：没有更新插件、安装包未签名（M12），用户只能自己去下载新安装包。网页内容每次从服务器加载，所以界面本身是新的，但壳的安全修复送不到。

## 行业最佳实践差距

| 实践 | 现状 | 差距 | 建议优先级 |
|---|---|---|---|
| WebView 桥只信任主框架和自家来源 | Android 有顶层框架令牌；iOS 只校验了 `library` 一种消息 | iOS 其余消息不校验框架（M1）；Android 令牌在旧 WebView 上放行（M11） | 高 |
| Swift 6 严格并发 | Swift 5 模式，大量 unsafe 标注 | 没有编译器保证（M13） | 中，先从 Linux 可测的包目标开始 |
| App Store 审核要求 | 网页打包进 App、PKCE 登录符合要求 | 缺隐私清单、应用内删除账号、私有类改写的降级（M15） | 高（上架前必须） |
| local-first 冲突体验 | 自动合并 + 冲突副本文件 + 恢复稿预览（R07） | 没有并排对比和一键取舍；退出登录不提示未同步（M8） | 中 |
| 后台同步 | 进后台时申请约 30 秒后台时间做一次同步 | 没有 `BGTaskScheduler` 和静默推送触发的同步，长时间不开 App 时内容是旧的，小组件也跟着旧 | 中 |
| 崩溃和性能监控 | DEBUG 下有 `HangWatch`、`PerfMarks` | 发布版没有任何采集（M16） | 中，用 MetricKit + 本机导出，不违反数据不出域 |
| 桌面端签名和自动更新 | Windows、Mac 录音助手都没有 | 安全修复无法送达（M12、M20） | 高（对外分发前） |
| Android 网络安全基线 | `allowBackup=false`、SafeBrowsing 开、禁文件访问 | 全局允许明文，没有网络安全配置（M11） | 中 |
| UI 自动化和原生 CI | `WalkthroughTests` 763 行；内置网页有 `test:embed`；Linux 上有 `swift test` | `apple.yml` 只能手动触发（R03 残留），原生外壳、扩展、录音没有持续验证 | 中 |
| 可访问性 | 字号跟随动态字体（`Typography.embedSize`），部分控件有标签 | 全工程约 119 处无障碍标注，对比约 150 处纯图标和 161 处按钮，覆盖不全；没有 VoiceOver 走查用例 | 低到中 |
| 系统集成（HIG） | 锁屏小组件隐藏内容、Spotlight 需用户开启 | 小组件不可交互、快捷指令少、没有 Handoff（M19） | 低 |

## 待验证的疑点

1. **M1 的前提**：沙盒 iframe（没有 `allow-same-origin`）里是否确实能拿到 `window.webkit.messageHandlers.ardelva`。按 WebKit 的一般行为可以（`WKScriptMessage.frameInfo` 正是为区分这种情况而设），但没有在真机上验证。建议用一段 `html` 代码块在 iOS 上实测，结果决定 M1 是 P0 还是纵深防御。
2. **Tauri 远程能力对子框架是否开放**：`ensure_server_caller` 只看顶层 `webview.url()`。如果同源路径下的 `/api/preview` 沙盒 iframe 也能调用 IPC，就能通过 `shell_device_tool` 读剪贴板。需要在 Windows 上实测。
3. **同步中途被杀**：`NotesStore.sync()` 在一整轮结束后才 `saveState()`。上传已被服务器确认、状态还没落盘时进程被杀，下一轮会不会把同一份内容当成两边都改而生成冲突副本？内容相同时大概率按哈希相等处理，但没有找到对应的测试用例。
4. **分享扩展内存上限**：一次 5 张原图加 50 MB 文件在扩展内解析，是否会被系统终止，需要真机测。
5. **`MainActor.assumeIsolated` 的调用路径**：`LocalNotesAPI` 的库访问闭包假定在主线程。没有逐一确认 `JSCore.background` 引擎的所有路径都不会触达它。
6. **Mac Catalyst 上的钥匙串访问组**：entitlements 里只有 App Group，没有显式 `keychain-access-groups`，用 App Group 当访问组在 Catalyst 和各扩展里是否都能读写，需要在 macOS 上确认。
7. **`TrackWriter` 的强制解包**（`floatChannelData![0]`、`AVAudioFormat(...)!`）在非常规输入格式（多声道聚合设备）下是否可能为 nil，未能验证。
