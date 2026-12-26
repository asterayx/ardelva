# 06　网页前端：知识库与编辑

基线：`demo@c53d311`。返回[总报告](../demo-full-review-2026-12-26.md)。

## 范围与方法

- 逐行读了 `App.tsx`、`main.tsx`、`ui/Notes.tsx`、`ui/notes/NoteEditor.tsx`、`embed/editor.tsx`、`markdown/Markdown.tsx`、`lib/notes.ts`、`lib/drafts.ts`、`lib/pages.ts`、`ui/notes/{Palette,LibrarySearch,ConflictMerge,NoteSurface,NotePage,InspirationButton}.tsx`、`ui/MobileTabs.tsx`、`ui/PlanCapture.tsx`；按关键路径读了 `Tree.tsx`、`livePreview.ts`、`blocks.ts`、`listCommands.ts`、`Suggestions.ts`、`uploads.ts`、`documentCopy.ts`、`lib/todo.ts`、`ui/common.tsx`、`Calendar.tsx`、`embed/apiBridge.ts`、`vite.config.ts` 和 7 个样式文件。`Tables.tsx` / `TableGrid.tsx` 只核对了虚拟化和撤销结构；`Settings.tsx`、`Planner.tsx`、`TableViews.tsx`、`FormulaEditor.tsx`、`PrintNote.tsx` 未细读。
- 跑过：`tsc --noEmit -p tsconfig.web.json` 通过；11 个编辑器 / Markdown / 列表 / 竞态相关单测文件共 99 项全过；两个 Node 微基准（`resolveLink` 在 5000 篇下的耗时、文件树排序耗时）。没有启动浏览器。
- 对照了 `docs/full-code-review.md`（R01–R11）、`web-acceptance.md`、`mobile-navigation-parity.md`，其中 R08（最近文档排序、device 分块）、R09（双处导航、触控尺寸）不再重复。

## 总体评价

- **功能正确性**：编辑器保存链路是这半边最扎实的部分。`pendingSaves` 把同一篇的保存串行化，带 `baseRev` 和标签页 client 让服务器三方合并，`sinceSave` 把保存期间的输入映射回去，别处的修改不进撤销栈，卸载时走 `detached` 保存。待办勾选有乐观更新和回滚，日历拖动有撤销。短板在保存失败后的兜底（W1-1）、粘贴优先级（W1-4）、拖拽落点（W1-5）和几处迟到响应。
- **性能**：表格行列双向虚拟化并做了 memo，Markdown 增量分块，KaTeX / Mermaid / Shiki 懒加载，路由按需加载，文件树每层分页 150。问题集中在库变大以后：多条路径的开销与笔记总数成正比（W1-2、W1-3），在 5000 篇时会从无感变成卡顿。
- **易用性与可访问性**：对话框有焦点陷阱、Esc 栈、`aria-modal`；右键菜单有 `role=menu` 和方向键；`--ink-3` 对背景约 4.9:1，过 AA；有 `web-a11y.mjs` 自动检查。文件树、命令面板、行菜单的语义和键盘模型不完整（W1-11），浮层不进历史栈（W1-8）。
- **代码整洁**：规则集中在 `src/notes/*` 三端共用，工具清单 `tools.ts` 一份多用，注释质量高。债务是几个超大组件（W1-10）、全局 CSS 约 5000 行且文件名与内容对不上（W1-18）、少量文案绕过词典（W1-12）。
- **典型场景**：在线桌面端的主流程都走得通。走不顺的是大库加多链接的笔记、从 Excel 粘贴、弱网或离线的网页端、以及拖拽整理。
- **行业差距**：斜杠命令、命令面板、快速切换、块移动、折叠、文内 AI 差异审阅、分屏、反向链接和未链接提及都已具备。主要差距是可观测性、全局命令入口、无障碍树语义和性能预算。

## 发现

| # | 级别 | 角度 | 位置 | 问题与触发条件 | 影响 | 建议 | 证据 | 旧问题 |
|---|---|---|---|---|---|---|---|---|
| W1-1 | P1（数据丢失类，条件触发） | 功能 | `ui/notes/NoteEditor.tsx:852-865, 886-906`；`lib/drafts.ts:13-27`；`lib/notes.ts:117-118` | 服务器模式下（非本机库、非同步库），未保存内容只放在 `sessionStorage`，`beforeunload` 只调 `flush` 不提示。三种情况会丢：① 离线或 5xx 时保存失败，用户关标签页，上次成功保存后的全部修改消失；② 正文 ≥60 KB（约 2 万汉字）时 `keepalive` 被关掉，关页瞬间的请求会被取消，丢最后一段输入；③ 离线改完 A 再切到 B，A 的草稿只在同一标签页重新打开 A 时才补传，没有全局补传，也没有"有未同步草稿"的入口。同文件的附件上传（`uploads.ts:48-53`）和聊天发件箱（`outbox.ts:54`）都有离页确认，笔记正文没有。 | 长文和弱网用户会无提示丢稿。 | 在状态为 dirty / saving / error 时注册带 `preventDefault` 的 `beforeunload`；≥60 KB 时改用 IndexedDB 草稿；登录后和 `online` 事件时扫描草稿并后台补传；侧栏显示"N 篇未同步"。 | 静态阅读 | 新 |
| W1-2 | P1 | 性能 | `ui/notes/NoteEditor.tsx:455-456, 593`；`ui/notes/livePreview.ts:706, 804`；`ui/notes/blocks.ts:364`；`src/notes/paths.ts:819-830` | 实时预览在每次光标移动、输入、滚动时重建可见区装饰。每个可见的 `[[链接]]` 调一次 `exists`，它先把全库 `filter().map()` 成路径数组，再做两遍线性扫描并逐条 `normalize + toLowerCase`。实测 5000 篇时每个链接约 4 ms：可见 10 个链接约 40 ms，50 个约 200 ms，每次按键或移动光标都付一次。 | 大库里的索引页、日记汇总页打字和选区明显卡；iOS 内嵌编辑器用同一份代码，手机上更重。 | 按 `notes` 版本缓存 `Map<linkKey, path[]>` 和 `Set<pathKey>`，`exists` 降到 O(1)；每次 build 内再对同一目标记忆。 | 已跑微基准复现 | 新 |
| W1-3 | P1 | 性能 | `lib/pages.ts:31-57`；`ui/Notes.tsx:104-107, 232, 265-285, 1035-1038`；`ui/notes/Tree.tsx:499-500`；`lib/sync.ts:288-291` | 每次自动保存（停笔 0.8 秒）后服务器广播 `notes_changed`，客户端 `seq` 变化引发连锁：全量重拉 `/notes/pages`（每页带 props、links、excerpt，5000 页约 MB 级 JSON）和 `/notes/types`，重拉反向链接和会议列表，待办界面开着时再拉 `/notes/tasks?all=1`；`notesMap` 换引用后文件树全量重建并排序（实测 5000 篇 14–32 ms），`pageMaps` 重建。 | 大库下每次停笔都有一轮 MB 级下载、解析和整页重渲染；移动网络耗流量，同时加重服务器负载。 | 页面索引改成按 `since` 增量或带 ETag；自己这次保存引起的变更只局部更新；文件树按目录增量维护或至少延后到空闲时；反向链接只在链接集合变化时刷新。 | 静态阅读 + 排序微基准 | 新（R08 只提到最近文档排序） |
| W1-4 | P2 | 功能 | `ui/notes/NoteEditor.tsx:718` | 粘贴处理顺序是 `pasteDocument → pasteFiles → pasteUrlOverSelection → pasteHtml`。从 Excel、Numbers 或 Word 复制单元格时，剪贴板同时带 `text/html` 和一张位图，`pasteFiles` 先命中，结果上传一张截图并插入 `![[…]]`，`pasteHtml` 的表格转换被跳过。 | "把表格贴进长文"这个常见动作得到的是图片，既不可编辑也搜不到。 | 剪贴板含 `text/html` 或 `text/plain` 时优先走文本，只有纯文件才走上传；或在落下后提供"粘贴为图片 / 表格"的选择。 | 静态阅读（Excel 剪贴板带位图是已知行为，未实机验证） | 新 |
| W1-5 | P2 | 功能 / 易用 | `ui/notes/Tree.tsx:192-198, 477-484, 511, 672-675, 712-713` | 只有文件夹行有 `onDrop`。把笔记拖到某文件夹内的另一个文件行或行间空白松手，事件冒泡到根容器，`onDropTo(e, "")` 把它移到库的根目录。拖动移动（包括整个文件夹）没有确认、没有撤销提示，也不是乐观更新（等服务器返回才变）。HTML5 拖放在触屏上基本不可用，只能走"移动到…"。 | 整理文件夹时误移到根目录，要手工移回；慢网下松手后界面没有反馈。 | 文件行上的落点按其父目录处理，或直接禁止；移动后弹带"撤销"的提示；先乐观更新，失败再回滚。 | 静态阅读 | 新 |
| W1-6 | P2 | 功能（SSOT 顺序） | `ui/notes/ConflictMerge.tsx:57-70` | 原文正开着时，合并只是 `h.replaceAll(after)` 写进编辑器（要等 0.8 秒后自动保存），随即逐个 `NotesAPI.remove` 删除副本，没有先 `await h.saveNow()`。删除也不带 `baseRev`，弹窗打开后副本在别处的新修改会直接进回收站而没并入。 | 保存失败或被关页时，副本已删而合并结果未落库。回收站保留 30 天，可恢复，但违反"服务器确认后再做后续破坏性动作"。 | 先 `saveNow()` 并确认成功再删副本；删除带读取时的 rev，冲突则重新合并。 | 静态阅读 | 新 |
| W1-7 | P2 | 功能 / 易用 | `ui/Notes.tsx:370-379, 600, 669-676` | 全文搜索请求失败时 `catch → setHits([])`，界面显示"个人笔记中没有匹配项"，和真的没有结果无法区分；请求期间没有加载态，旧结果一直留着；点结果只打开笔记，不跳到命中处也不高亮；从笔记里用"全文搜索"命令会离开当前笔记回首页。 | 断网时用户会以为内容不存在；找到笔记后还要再按 ⌘F 搜一次。 | 区分错误态和空态并给重试；结果带行号或偏移，复用已有的 `setPendingLine` 跳转并闪烁；搜索做成浮层，不离开当前文档。 | 静态阅读 | 新 |
| W1-8 | P2 | 易用（移动） | `ui/common.tsx:63-93`；`ui/Notes.tsx:862-866`；`App.tsx:369`；`Android/…/MainActivity.java:169-172` | 全站没有 `pushState` / `popstate` 处理，弹窗、大纲浮层、助理底部面板、主菜单抽屉都不进历史栈。手机浏览器的返回手势或 Android 壳的返回键（实现是 `webView.goBack()`）会直接离开当前页，而不是关闭浮层。 | 移动端与原生习惯不符；打开弹窗后按返回会连同当前笔记页一起退出。 | 浮层打开时压一条历史状态，`popstate` 时关闭，或统一一个 overlay 栈 hook。 | 静态阅读 | 新（导航核对文档未覆盖浮层返回） |
| W1-9 | P2 | 最佳实践（健壮性 / 可观测） | `embed/editor.tsx:327`、`embed/screen.tsx:174`、`embed/reader.tsx:54`、`embed/tables.tsx:89`；`App.tsx:75, 112` | 四个内嵌入口都是 `createRoot().render(<App/>)`，没有错误边界。渲染异常会让 WKWebView 白屏，原生侧也收不到信号。网页端的 `componentDidCatch` 只 `console.error`，全仓没有 `window.onerror` 或 `unhandledrejection` 收集。 | App 里编辑器、表格、整屏页面一旦抛错就是白屏，无法自恢复，线上也定位不了。 | 内嵌入口包一层边界，出错时 `post("error", …)` 给原生并提供重载按钮；加一个可关闭、发往自部署服务器的前端错误上报端点（符合"数据不出域"）。 | 静态阅读 | 新 |
| W1-10 | P2 | 整洁 / 性能 | `ui/notes/NoteEditor.tsx:703, 439-909`；`ui/Notes.tsx:81-904, 842`；`ui/Tables.tsx`（3429 行，135 个 `useState`） | 每次按键都调 `onState("dirty")`，`setSaveState({s,msg})` 每次是新对象，约 820 行的 `NotesPage` 整页重渲染（40 多个 state；分屏下拉每次对全库 `filter + sort`；`AgentPanel`、`FormatBar` 都没 memo）。`NoteEditor` 的建编辑器逻辑是一个约 470 行、只依赖 `note.id` 并关掉了 `exhaustive-deps` 的 effect。 | 打字时有多余的协调开销，大库下更明显；修改风险高，难做单元测试。 | 保存状态值相同时不触发更新，或下沉到独立小 store / 组件；把补全源、handle、保存器拆成模块或 hook；`Tables.tsx` 按网格、工具栏、弹窗拆文件。 | 静态阅读 | 新 |
| W1-11 | P2 | 可访问性 | `ui/notes/Tree.tsx:650-662, 824-838`；`ui/notes/Palette.tsx:57-71`；`ui/notes/NoteEditor.tsx:1036`；`ui/notes/NotePage.tsx` 的 `SaveBadge` | 文件树每行是 `role="button"` 的 span，没有 `tree` / `treeitem` / `aria-level`，也没有方向键导航，每行一个 Tab 停靠点。`RowMenu` 的弹出层没有 `role=menu` 和方向键（同仓库的 `useContextMenu` 有）。命令面板的输入框没有 `combobox` / `aria-activedescendant`，读屏听不到当前选中项。字数状态栏是 `aria-live="polite"`，`SaveBadge` 是 `role=status`，打字时不断播报。 | 键盘和读屏用户在大库里难以导航，写作时被状态播报打扰；不满足 WCAG 2.2 的 4.1.2 和 2.1.1。 | 文件树改用 roving tabindex 加 tree 语义；`RowMenu` 复用 `useContextMenu`；面板按 combobox / listbox 模式实现；状态栏去掉 live，保存状态只在出错时播报。 | 静态阅读 | 部分相关：R09 只说"键盘焦点需复查" |
| W1-12 | P2 | i18n 一致性 | `ui/Notes.tsx:682, 698, 700`；`embed/NativeWriting.tsx:13, 17, 21, 24`；`embed/apiBridge.ts:24, 27, 38, 50, 53, 76, 94`；`embed/tables.tsx:70-71`；`lib/notes.ts:122`；`lib/shell.ts:62` | 这些用户可见的中文没有经过 `t()`。`embed/tables.tsx` 用 `lang==="en" ? … : …` 内联双语，绕过词典。英文界面下会出现中文提示，一致性测试也覆盖不到。 | 英文用户看到中文报错；违反 CLAUDE.md "按中文原文查词典"的约定。 | 全部改为 `t()` 并补词典；给"JSX 文本和 Error 字面量含中文但未包 t"加一条 lint 或测试。 | 静态阅读（脚本扫描后人工核对） | 新 |
| W1-13 | P2 | 性能 | `ui/notes/blocks.ts:910-1000, 1156-1160`；`ui/notes/NoteEditor.tsx:626, 700, 702`；`ui/notes/Suggestions.ts:151-153`；`ui/notes/listCommands.ts:38, 79-80` | 结构块用 StateField，每次文档变化或语法树推进都全文逐行正则重扫并重建全部块装饰。团队文档的 `changeFilter` 每个事务做两次全文 `toString()`；有修改建议时每次改动再做一次；列表重编号把新旧全文各 `split("\n")` 一次；草稿每 200 ms 把全文 JSON 写进 `sessionStorage`。 | 2 万字基本无感；10 万字以上或低端手机上每键开销线性增长，没有上限保护。 | 用 `tr.changes` 只重扫受影响的行区间，装饰用 `map` 保留；`allowChange` 改为传变更集；草稿写入用 idle 回调并按长度拉长间隔。 | 静态阅读（headless 基准因 CSS 依赖未跑成） | 新 |
| W1-14 | P3 | 功能 | `ui/Notes.tsx:112, 842-843, 571-580, 422-428` | `editor.current` 只在新编辑器就绪时覆盖，切换笔记时不清空。新笔记读取期间（慢网），或读取失败后一直，它仍指向上一篇已销毁的编辑器。此时"复制全文"会复制上一篇的内容并提示成功；导出和分享提示"还没保存好"；插入模板用的是上一篇的正文。 | 慢网或加载失败时出现错内容或误导提示。 | `id` 变化时同步把 `editor.current` 置空，或让 handle 带上 `noteId` 并在使用处校验。 | 静态阅读 | 新 |
| W1-15 | P3 | 功能（竞态） | `ui/notes/NoteEditor.tsx:946-956` | "别处改了这篇"的 effect 遇到 `saving.current` 直接返回，之后只有 `live.rev` 再变才重跑。远端新版本的通知如果恰好在本地保存进行中到达，编辑器会停在旧内容，直到下次输入（那时由服务器合并）或下一次远端变更。 | 短暂显示过期内容，不丢数据。 | 保存完成后补判一次 `live.rev > rev.current` 且无未保存修改时重读。 | 静态阅读（窄竞态，未复现） | 新 |
| W1-16 | P3 | 功能（迟到响应） | `ui/Notes.tsx:1315`；`ui/notes/Trash.tsx:28-32`；`lib/pages.ts:31-45, 52-57` | 历史版本列表和回收站预览连点两项时，先发出的请求后返回会覆盖后选的内容（没有取消或序号）。`usePages.refresh` 在请求进行中直接返回旧 promise，没有"再来一次"标记：请求期间 `seq` 又变了的话，索引停在旧版本，直到下一次笔记变更（`useNotes.refresh` 有 `again`，这里没有）。 | 预览内容与选中项不一致；子页面、面包屑、助理素材偶发过期。 | 用 `live` 标记或 AbortController；`pages.refresh` 仿照 `useNotes` 加 `again`。 | 静态阅读 | 新 |
| W1-17 | P3 | 易用 | `ui/Notes.tsx:346-357`；`ui/notes/NoteEditor.tsx:983` | ⌘/Ctrl+O、P、L 只在知识库路由注册，其他页面没有命令面板；在 Windows / Linux 上 Ctrl+L（地址栏）和 Ctrl+P（打印）被覆盖且不可配置；没有统一的快捷键帮助（只有日历有"?"）。编辑器加载失败只显示一行错误文字，没有重试按钮。 | 快捷键体系不成体系，键盘用户丢了地址栏快捷键；加载失败只能刷新整页。 | 把命令面板提到 Shell 一层全局可用，并加"?"速查；Ctrl+L 换成不冲突的组合；`loadError` 加"重试"。 | 静态阅读 | 新 |
| W1-18 | P3 | 整洁 | `styles/*.css` 加组件 CSS 共约 5000 行，`!important` 39 处；例：`styles/meetings-and-team.css:242-243` 放的是文件树焦点样式，`styles/mobile-and-tables.css:159-187` 放的是待办样式 | 全局样式按"7 个文件保持原层叠顺序"切分，文件名与内容不对应，没有作用域（CSS Modules 或 `@layer`），改一处要全局搜类名。`prefers-reduced-motion` 只覆盖 2 处动画，抽屉和面板过渡未覆盖。输入框多处 `outline: 0`，靠容器或边框色提示焦点，不统一。 | 样式回归风险高；动效敏感用户体验差。 | 按组件就近放 CSS，或用 `@layer` 加命名前缀；统一 `:focus-visible` 样式；全局加一条 reduced-motion 兜底。 | 静态阅读 | 新 |
| W1-19 | P3 | 易用（移动） | `ui/notes/InspirationButton.tsx:12-27`；`ui/MobileMenu.tsx:78`；`ui/MobileTabs.tsx:28-34` | 手机网页上"记一条灵感"要先点主菜单再点灵感，而且必须等服务器建好空笔记才跳转；"今日手帐"同样先请求。服务器模式下离线或慢网只会弹一条错误，没有本地先写、稍后同步。 | 快速捕捉最需要零等待，弱网下却走不通。iOS 内嵌和本机库模式不受影响。 | 先在本地生成 id 并乐观进入编辑器，首次保存用 `baseRev: 0` 创建；底栏给一个常驻的"＋"捕捉入口。 | 静态阅读 | 新 |

## 典型场景走查

1. **手机网页上快速记一条想法并加待办**：在线可用，离线不可用。路径是主菜单 →「灵感」→ 等服务器建笔记 → 输入 → 顶栏"转待办 / 日程"（需已配置模型）或格式栏待办按钮。卡点是入口两步、建笔记要联网（W1-19）、识别依赖模型。待办写入后的乐观勾选、撤销提示、自动展开分组做得好。键盘弹出时底栏正确收起。
2. **在 5000 篇的库里搜索并跳转**：能用但会卡。⌘O 模糊切换每键约 2 万次打分，可接受，结果限 60 条。全文搜索要回首页，失败显示成无结果，打开后不定位命中处（W1-7）。打开链接多的笔记后光标移动卡顿（W1-2）。每次停笔触发全库索引重拉和文件树重排（W1-3）。
3. **编辑 2 万字含表格和图片的长文**：在线基本顺畅。装饰只算可见区，图片有 LRU blob 缓存，上传有占位和离页确认，表格块可就地编辑。卡点是从 Excel 粘贴变成图片（W1-4），正文超 60 KB 后关页会丢最后一段且无确认（W1-1），每键全文重扫的余量有限（W1-13）。
4. **拖拽整理文件夹**：桌面可用但容易误操作。拖到文件夹行正确；拖到文件行或空白处被移到根目录，无撤销、无乐观反馈（W1-5）。触屏只能用"移动到…"。删除有确认、有引用提示、有回收站，做得好。
5. **iOS 内嵌网页离线编辑后联网**：设计上走得通。编辑器的 `/api/notes/…` 经 `apiBridge` 由本机库回答，保存失败 5 秒重试，原生同步完成后调 `rebase` 把服务器差异套到未保存的输入上，双缓冲换篇不白屏。风险是内嵌入口无错误边界，抛错即白屏（W1-9）；大库下链接解析在手机上更慢（W1-2）；`setNotes` 不递增 `version`（见疑点）。原生文件竞争和 WKWebView 输入法行为无法在此验证。

## 行业最佳实践差距

| 实践 | 现状 | 差距 | 建议优先级 |
|---|---|---|---|
| 未保存保护（Notion、飞书：本地持久化队列加离页拦截） | sessionStorage 草稿，无离页确认 | 关页或崩溃会丢稿，无全局补传 | 高（W1-1） |
| 前端可观测性（错误上报、Web Vitals RUM） | 只有 `console.error`；有离线性能脚本 `web-performance.mjs` | 线上错误和 INP / LCP 不可见；内嵌页白屏无信号 | 高（W1-9；做成可关闭、发往自部署端点） |
| 大库性能预算（Obsidian：链接解析用索引，元数据增量） | 多条路径 O(笔记数)，每次保存全量重拉索引 | 5000 篇以上明显退化 | 高（W1-2、W1-3） |
| 乐观 UI 加撤销（Linear） | 待办和日历已做到；移动、重命名、新建笔记、搜索未做 | 文件操作等服务器返回，无撤销 | 中（W1-5、W1-19） |
| 全局命令面板和快捷键体系（Linear ⌘K、Notion） | 面板只在知识库页，快捷键分散，无帮助页 | 不全局、不可发现、与浏览器冲突 | 中（W1-17） |
| WCAG 2.2 AA | 对话框、对比度、右键菜单较好，有自动检查 | 文件树、面板、行菜单语义和键盘模型缺失；live 区噪音；reduced-motion 覆盖少 | 中（W1-11、W1-18） |
| 移动端历史栈一致性 | 浮层不入历史 | 返回手势行为与原生不一致 | 中（W1-8） |
| 块编辑（Notion、飞书：块拖拽手柄、块级菜单） | Markdown 源加实时预览，有块上下移动、折叠、斜杠菜单、块 ID 引用 | 无块手柄和拖拽重排；表格外的块没有悬浮操作 | 低（属产品取向，Obsidian 路线可接受） |
| 骨架屏和加载态 | 多为"正在加载…"文字；搜索无加载态 | 感知性能一般 | 低 |
| 包体积和 Core Web Vitals | 入口 JS gzip 约 346 KB、CSS gzip 约 117 KB（已记录在 `web-acceptance.md`）；编辑器懒加载加空闲预取 | 高于常见预算（约 170 KB）；CSS 单包 | 低–中（已知，建议设 CI 体积阈值） |
| 组件规模和可测试性 | `NotesPage` 约 820 行、`Tables.tsx` 3429 行、单个 effect 470 行 | 难以单测和局部重渲染 | 中（W1-10） |

## 待验证的疑点

1. **输入法合成期间的外部事务**：自动保存返回服务器合并内容时（`NoteEditor.tsx:389-399`）会在合成中 `dispatch` 修改；实时预览在每次 `docChanged` 重建装饰（`livePreview.ts:804`），"按链接露出原文"模式下可能替换紧邻合成区的文本。CodeMirror 对不重叠的修改通常安全，但 iOS Safari / WKWebView 和 Android 上是否打断拼音或五笔上屏需要真机验证。旧评审同样标为未真机验证。
2. **内嵌编辑器链接状态不刷新**：`embed/editor.tsx:61-65` 的 `setNotes` 只替换 `notes`，不递增 `version`，而 `NoteEditor.tsx:295-304` 靠 `version` 触发 `refreshPreview`。在 App 里新建了某个缺失链接的目标后，回到原文该链接可能仍显示为"不存在"，直到下一次光标移动。
3. **Excel 粘贴（W1-4）的实际表现**取决于浏览器是否把位图放进 `clipboardData.files`（Chrome 和 Edge 会；Safari 和 WKWebView 待确认）。
4. **`/notes/pages` 的实际体积和耗时**（W1-3）未对真实 5000 篇库测量。服务端是否有缓存或 304 未核对，属另一半评审范围。
5. **Mermaid 缓存** `markdown/mermaid.ts:3` 的 `mermaidCache` 以完整源码为键且无上限。实时预览下编辑大图时是否每键产生一条缓存，取决于光标在围栏内时是否仍渲染小部件，未确认。
6. **分屏时同一 `saveState` 横幅**：主栏保存出错后切到另一篇，新笔记加载完成前顶部仍显示上一篇的"保存失败 / 重试"（`Notes.tsx:779-780`），点重试会作用在 W1-14 所述的旧 handle 上。预期无副作用，未实测。
7. **表格网格**（`Tables.tsx`、`TableGrid.tsx`）的输入法、粘贴、撤销重做和合并单元格虚拟边界只核对了结构（有行列虚拟化、memo、40 步撤销栈），没有逐路径验证。旧评审记为"网格 IME 与导航通过"。
