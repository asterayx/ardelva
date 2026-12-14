# App 和网页、服务器共用代码

iOS / Mac App（`Ardelva/`）要同时满足三件事：

1. **界面和网页一致**：同一个功能在 App 和网页上长得一样、行为一样。
2. **离线可用**：没有网络时笔记、待办、手帐照常能看能改，联网后同步。
3. **不需要 Mac 就能自动测试**：绝大部分改动在 Linux 上几秒到几分钟出结果。

做法是把 App 分成三层，上面两层和网页、服务器是同一份代码：

| 层 | 代码 | 在 App 里怎么运行 | 在哪测 |
|---|---|---|---|
| 界面 | `server/web`（React），App 用的入口在 `server/web/embed` | 构建到 `Ardelva/Resources/WebEmbed`，WKWebView 从 App 包里加载（`ardelva-embed://`，不联网） | Linux：浏览器加假的 App 一侧（`server/test/embed-e2e.mjs`） |
| 规则 | `server/src/notes/*` 等 TypeScript，给 App 用的方法登记在 `server/core/methods.ts` | 构建成 `Ardelva/Resources/ArdelvaCore.js`，系统自带的 JavaScriptCore 运行（`Ardelva/Core/JSCore.swift`） | Linux：真正的 JavaScriptCore（`server/test/core-jsc.test.ts`）；Swift 一侧 `swift test` |
| 原生 | Swift：外壳（导航、侧栏、分享面板）、系统能力（文件、网络、日历、通知、语音） | 直接编译 | 只用 Foundation 的部分在 Linux 上 `swift test`；界面和系统框架在 macOS |

网页代码和规则包都**打在 App 里**，随 App 版本一起发布，运行时不从服务器下载代码。

## 规则：JavaScriptCore 运行服务器的 TypeScript

以前笔记的规则（待办、结构、属性、模板、日历查询…）是 TypeScript 和 Swift 各写一遍，再用 `server/test/fixtures` 里的用例对照。现在只有 TypeScript 那一份：

```
server/src/notes/todo.ts ──┐
server/src/notes/…        ─┼─ server/core/methods.ts ── npm run core:build ──▶ Ardelva/Resources/ArdelvaCore.js
server/src/memory/pages.ts ┘                                                          │
                                                                                      ▼
                              NoteTodo.parse(md)  ──▶  JSCore.call("todo.parse", md)  （JavaScriptCore，JSON 进出）
```

- `server/core/index.ts` 在全局挂 `ArdelvaCore.call(方法名, 参数的 JSON 数组) → {"ok": …}` 或 `{"error": …}`。
- `JSCore.swift` 只用 JavaScriptCore 的 C 接口。Linux 上的 WebKitGTK 有一模一样的接口，所以这一层连同上面的 Swift 代码可以在 Linux 上编译和测试（仓库根目录的 `Package.swift`）。
- Swift 里原来的 `NoteTodo`、`NoteStructure`、`NoteProperties`、`NoteTemplates`、`NoteCalendarQuery`、`NoteJournal`、`SectionHash` 保留了类型和函数签名（调用它们的界面代码不用改），函数体改成调用规则包。
- 规则包里没有运行环境：不能用 `fetch`、`crypto`、`TextEncoder`、定时器。需要时由 App 提供（例如哈希用 `server/core/sha256.ts` 的同步实现）。测试会在一个只有 ECMAScript 自带东西的环境里跑一遍来保证这一点。

已经迁移的方法：`todo.*`、`structure.*`、`properties.*`、`calquery.*`、`template.*`（含默认模板的内容）、`journal.*`、`memory.sectionText / sectionHash`、`merge.*`（三方合并、合并冲突副本）、`local.request`（本机的 `/api/notes/…`）、`sync.*`（同步）。

还在 Swift 里各写一份的规则：`NotePages`（页面查询）、`NotePageTypes`、`NotePaths`、`NoteLang`。它们和原生的笔记页、新建页面的界面写在一起，等这些界面换成内置网页时一起处理（网页那边用的是 `local.request` 里的同一份规则）。

### 规则向 App 要东西

规则包本身碰不到文件和网络。需要时用 `host("名字", 参数…)`（`server/core/host.ts`）调 App 登记的函数（`JSCore.provide("名字") { 参数 in … }`），同步返回。现在有两组：`vault.*`（本机接口读写笔记）、`sync.*`（同步时读写、移动、删除文件，算哈希）。测试里由 `server/test/core/jsc.ts` 的 `HOST_JS`（内存里的笔记库）顶替。

### 本机的 /api/notes/…（离线）

离线可用的网页页面（待办等）和网页端是同一份界面，照常请求 `/api/notes/…`。App 里由 `server/core/local.ts` 用设备上的笔记库回答，返回的样子和服务器的 `NotesService.handleHTTP` 一样、规则是同一份代码；Swift 一侧（`Ardelva/Notes/LocalNotesAPI.swift`）只把笔记库（一个文件夹）、本机时间和设置交给它。

- 本机能答的：笔记清单和内容、保存、待办（清单、勾选、改期、添加）、页面和类型、页面查询、今天的手帐。
- 快速待办、灵感转待办先写本机手帐，再通过同步层提交。即使在线也不切换写入入口。原生首页随心聊涉及服务器会话，先同步，再由服务器追加到手帐。
- 助理和记忆等服务端任务通过服务器执行。系统日历由设备接口操作，事件由日历提供方同步。各动作遵循[SSOT 设计约束](README.md#ssot-设计约束)和[动作核对表](../personal-library-action-order.md)。
- `server/test/local-notes.test.ts` 用同样的笔记、同样的请求，把结果和服务器逐项对照。

### 同步

设备上的笔记库和服务器的双向同步（离线写的东西靠它传上去）也是规则包里的：`server/core/sync.ts` 决定拉什么、传什么、哪些算改名、怎么合并、冲突了怎么办。JavaScriptCore 里没有事件循环，所以写成一步一步的：`sync.start` 交出一个请求，App 发完用 `sync.resume` 把回答送回去，直到结束。Swift 一侧（`Ardelva/Notes/NoteSync.swift`，只用 Foundation）只读写文件、发请求；`NotesStore` 把结果记到界面上（提示、冲突副本、哪些笔记被改写了）。

`server/test/note-sync.test.ts` 让几台「设备」（内存里的文件夹）对着真正的 `NotesService` 同步：离线各改各的自动合并、改到同一处出冲突副本、改名、删除、一下子少了很多文件、传到一半断网、上传期间接着写等。加同步规则时在这里加用例。

## 界面：内置网页

App 里已经是网页的部分：对话回复的阅读器（`reader.html`）、笔记编辑器（`editor.html`）、表格页（`tables.html`），以及整屏用网页的页面（`screen.html`）：记忆、定时任务、运行统计、技能、品牌设置、待办。笔记编辑器外面的标题栏、菜单还是原生的；键盘上方的工具栏和选中文字的菜单虽然是原生控件，按钮清单（名字、图标、顺序、做什么）向编辑器要（`window.ardelva.tools`，和网页编辑栏、选中格式条同一份 `server/web/ui/notes/tools.ts`），点了按 id 调回去。网页和 App 之间：

- 网页 → App：`webkit.messageHandlers.ardelva.postMessage({ type, … })`（`server/web/embed/bridge.ts`）。
- App → 网页：调 `window.ardelva` 上的方法。
- 网页照常请求 `/api/…`，`server/web/embed/apiBridge.ts` 把请求转成消息交给 App：笔记相关的由 App 用本机笔记库回答（离线可用），表格等只在服务器上的由 App 带上登录信息转给服务器。

测试时由 `server/test/embed/host.mjs` 顶替 App 一侧：提供构建产物、收消息、回答 `/api/…`。

### 把一个页面换成网页

`server/web/embed/screen.tsx` 是一个通用入口：里面登记「路径 → 网页端的页面组件」，原生用 `WebScreenView(path:)` 显示，导航栏、返回、标题仍是原生的。

1. 在 `screen.tsx` 的 `SCREENS` 里登记页面（直接用网页端的组件）。
2. Swift 里把原来的界面换成 `WebScreenView(path: "/…")`。数据只在服务器上的页面这样就够了（请求经 `CloudBridge` 带登录信息转给服务器，服务器推来的变化经 `.serverChanged` 通知页面刷新）。
3. 要离线可用的页面加 `local: true`：`/api/notes/…` 由本机回答（上一节），笔记库变了（`.localNotesChanged`）页面自动重新取数。
4. 页面里要跳到别处（打开笔记、对话）时发 `nav` 消息，由原生导航。
5. 在 `server/test/screens-e2e.mjs` 加用例：数据在服务器上的页面对着本地启动的真服务器（`startDevServer` + `forwardApi`），离线页面用 `localApp`（在 Node 里运行打包好的规则包 + 内存里的笔记库），然后 `npm run embed:build`。

留在原生的页面：日历（用系统日历 EventKit 和系统的日程界面）、今天页和笔记列表（和原生导航、拖放、系统搜索结合得紧，规则已经共用）、对话（输入框、语音、流式显示；回复内容本身是网页）、设置里和系统有关的项。邮箱、日历账号的设置走系统浏览器打开网页端（Google 登录不允许在内嵌网页里进行）。

## 不需要 Mac 的测试

| 测什么 | 命令 | CI |
|---|---|---|
| 规则包在 JavaScriptCore 里的结果和源码一样 | `cd server && npx tsx --test test/core-jsc.test.ts` | `server.yml` |
| 内置网页（浏览器 + 假的 App 一侧）：阅读器、编辑器、表格（`embed-e2e.mjs`），整屏页面含离线的待办（`screens-e2e.mjs`） | `cd server && npm run test:embed` | `server.yml` |
| 本机的 `/api/notes/…` 和服务器的结果一样 | `cd server && npx tsx --test test/local-notes.test.ts` | `server.yml` |
| 同步（几台设备对着真正的服务器逻辑） | `cd server && npx tsx --test test/note-sync.test.ts` | `server.yml` |
| 构建产物没过期 | `npm run embed:build && npm run core:build` 后没有改动 | `server.yml` |
| Swift 逻辑（和模拟器上是同一份测试），包括本机接口和同步的 Swift 一侧（真的文件夹、真的 JavaScriptCore） | `swift test` | `logic.yml`（`swift:6.2-noble` 容器） |

仍然需要 macOS 的：原生外壳、WKWebView 特有的行为、EventKit 等系统框架（`apple.yml`）。
