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

已经迁移的方法：`todo.*`、`structure.*`、`properties.*`、`calquery.*`、`template.*`（含默认模板的内容）、`journal.*`、`memory.sectionText / sectionHash`。

还在 Swift 里各写一份的规则：`NotePages`（页面查询）、`NotePageTypes`、`NotePaths`、`NoteLang`。它们和界面、笔记库写在一起，等对应的界面换成内置网页时一起处理。

## 界面：内置网页

App 里已经是网页的部分：对话回复的阅读器（`reader.html`）、笔记编辑器（`editor.html`）、表格页（`tables.html`）。网页和 App 之间：

- 网页 → App：`webkit.messageHandlers.ardelva.postMessage({ type, … })`（`server/web/embed/bridge.ts`）。
- App → 网页：调 `window.ardelva` 上的方法。
- 网页照常请求 `/api/…`，`server/web/embed/apiBridge.ts` 把请求转成消息交给 App：笔记相关的由 App 用本机笔记库回答（离线可用），表格等只在服务器上的由 App 带上登录信息转给服务器。

测试时由 `server/test/embed/host.mjs` 顶替 App 一侧：提供构建产物、收消息、回答 `/api/…`。

## 不需要 Mac 的测试

| 测什么 | 命令 | CI |
|---|---|---|
| 规则包在 JavaScriptCore 里的结果和源码一样 | `cd server && npx tsx --test test/core-jsc.test.ts` | `server.yml` |
| 内置网页（浏览器 + 假的 App 一侧） | `cd server && npm run test:embed` | `server.yml` |
| 构建产物没过期 | `npm run embed:build && npm run core:build` 后没有改动 | `server.yml` |
| Swift 逻辑（和模拟器上是同一份测试） | `swift test` | `logic.yml`（`swift:6.2-noble` 容器） |

仍然需要 macOS 的：原生外壳、WKWebView 特有的行为、EventKit 等系统框架（`apple.yml`）。
