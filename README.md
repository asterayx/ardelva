# Ardelva：iOS 个人助理 Agent

一个 SwiftUI 写的 iOS 应用，主要用作 **Inkling 2 Small** 的客户端（默认服务地址 `https://tg.asteraix.com/v1`，另预置 Fireworks、AI/ML API 两家托管服务），同时支持 **OpenAI 格式**（`/chat/completions`）和 **Anthropic 格式**（`/messages`）两种接口。任何兼容这两种格式的服务都能接入，例如 OpenAI、Claude、DeepSeek、OpenRouter、通义千问、Kimi、智谱、Groq、Ollama 或自建代理。它会自动调用工具来完成日常任务。

## 功能

- **多服务商**：每个服务商可以单独设置 Base URL、API Key（存在钥匙串里）、模型、流式输出和额外请求头，还能从服务器获取模型列表。聊天页右上角可以随时切换。
- **Agent 循环**：模型调用工具 → 执行 → 把结果交回模型 → 重复，直到给出最终答复。可以设置最大步数，也可以随时中断。
- **内置工具**（可以分别开关）
  - 日期时间、网页搜索、读取网页、任意 HTTP 请求（GET 以外的方法需要确认）
  - **生成文件**（`create_file`）：Word、Excel、PowerPoint、PDF、Markdown、HTML、CSV、TXT、JSON。文件以卡片显示在对话里，点开预览，右侧直接分享
  - **位置与地图**：当前位置（`get_current_location`）、附近地点搜索（`search_places`）、地址查询（`geocode`）、路程时间（`travel_time`，Apple 地图实时路况，附导航链接）
  - 日历：查询和创建事件
  - 提醒事项：查询、创建和完成
  - 本地定时通知、剪贴板读写
  - 打开链接或 App（电话、地图、短信等，需要确认）
  - 长期记忆（跨对话生效）
- **自定义 API 工具**：不写代码就能把任何第三方 HTTP API 变成工具。URL、请求头和请求体里用 `{{参数名}}` 和 `{{SECRET}}` 做占位符。
- **图片和文件输入**：输入框左边的 **+** 可以选照片（最多 5 张），或从「文件」选 Word、Excel、PowerPoint、PDF、文本、代码、CSV、JSON。
  - 所有文档都在**手机本地**解析，Inkling 这类没有文档输入能力的模型也能读：
    - **Word (.docx)**：正文、标题层级、列表和表格转成 Markdown，内嵌图片单独提取。
    - **Excel (.xlsx)**：每个工作表转成 Markdown 表格，识别共享字符串和日期格式，每表最多 2000 行。
    - **PowerPoint (.pptx)**：按放映顺序输出每页文字和演讲者备注，提取每页图片。
    - **PDF**：有文字层的页面直接取文字；扫描页用 Apple Vision 做中英文 OCR（最多 30 页），同时保留页面截图。
    - **照片**：同样做一次 OCR，给不支持图片的模型用。
  - 发送方式：
    - OpenAI 格式（包括 Inkling）：文字以 `<file name="…">` 内联到消息里。如果在服务商设置里打开了「模型支持图片输入」，还会附上照片、扫描页截图和文档内嵌图片（每个附件最多 8 张）。
    - Anthropic 格式：PDF 作为原生 document 块发送；Office 文件发送提取出的 Markdown 和内嵌图片。
  - 不支持旧版 .doc / .xls / .ppt 和 Pages / Numbers / Keynote，导入时会提示先另存为新格式。
  - 照片会缩放到长边 1568px 并转成 JPEG。附件保存在 App Group 共享容器里，删除对话时一并删除。
- **生成文件（反向输出）**
  - 让助理「做成 Word / 做个 PPT / 导出成表格」，它会调用 `create_file`。Word 支持标题、列表（真正的 Word 编号）、表格、引用、代码、链接；Excel 支持多个工作表、公式（`=SUM(...)`）、冻结表头；PPT 为 16:9，带封面页和要点页；PDF 为 A4 排版。
  - 长按任意一条回复 → **导出为文件**，可以直接把回复存成 Word / PDF / PPT / Excel / Markdown。
  - 所有生成的文件都在「文件」App → 我的 iPhone → Ardelva → 导出。
- **分享入口**：在任何 App 里点「分享 → Ardelva」，支持网页、文字、图片、PDF、Word、Excel、PPT。
  - **在这里回答**：弹窗里直接总结 / 翻译 / 提取待办 / 提问，不用打开 App。
  - **发到 App 继续**：交给主 App 新建对话，可以使用日历、提醒、生成文件等全部工具。会弹一条通知，点开即可。
- **翻译入口**
  - 翻译默认使用当前选中的模型服务（和对话同一个），也可以在翻译页单独指定一个。
  - **翻译** Tab：文字翻译，或者整篇翻译 Word / Excel / PPT / PDF（分段翻译，保留 Markdown 格式），译文可导出为 Word / PDF。可以选目标语言和专门用于翻译的模型。
  - **系统操作菜单「AI 翻译」**：在任何 App 里选中文字 → 分享 →「AI 翻译」，可以复制译文，在备忘录等支持的 App 里还能直接替换原文。
  - 长按对话里的消息 → **翻译**。
  - **快捷指令 / Siri**：「翻译文本」「问助理」两个动作，不打开 App 直接返回结果，可以串进其他快捷指令。
- **语音输入**：点麦克风开始说话，再点一次停止，识别结果填进输入框。默认用 `tg.asteraix.com` 上的 Qwen3-ASR-1.7B 识别（录完上传）；也可以换成 Apple 系统识别（边说边出字）。
- **朗读**：长按回复 →「朗读」；设置里打开「自动朗读回复」后，正在看的对话会边生成边逐句朗读（去掉 Markdown、代码块和网址）。声音在「外部服务 → 朗读」里选：Apple 系统朗读（免费，可选语言和声音）或 OpenAI 兼容 `/audio/speech`（如 gpt-4o-mini-tts，逐句请求并预加载下一句）。
- **实时语音对话**：输入框旁的波形按钮打开全屏语音模式：说完停顿约 1.2 秒自动发送，回复边生成边读，读完接着听。朗读时直接说话即可打断（麦克风开启回声消除）；助理还在工作时说的话，云端模式作为插话排队，本机模式先停止当前任务再发送。可以静音麦克风、打断或结束；需要确认的工具调用照常弹出确认框（此时暂停听写）。
- **可配置的外部服务**：在「设置 → 外部服务」里，每类可以保存多个服务，轻点选择当前使用的，并可直接测试。
  - 语音识别支持三种：任何 OpenAI 兼容的 `/audio/transcriptions` 接口（默认 Qwen3-ASR，另有 OpenAI、Groq、硅基流动、自建 Whisper 预设）、Apple 系统识别（免费，边说边出字），以及 Deepgram。
  - 网页搜索支持 Tavily、Brave、Serper（Google 结果）、Exa、自建 SearXNG。助理用 `search_web` 工具搜索，保存了多个服务时，助理也可以指定用哪一个。
  - 网页提取支持本机提取（免费，默认）、Jina Reader、Firecrawl（可填自建地址）、Tavily Extract。助理用 `fetch_webpage` 读取网页，网上的 PDF 也能读。
  - 地图与位置支持 Apple 地图（免费，默认）、高德地图 Web 服务、Google Maps Platform。当前位置始终来自手机定位；高德查询时会自动把 GPS 坐标转换成 GCJ-02。
  - 朗读支持 Apple 系统朗读（免费，默认）和 OpenAI 兼容 `/audio/speech`，可以直接试听。
- **MCP 服务器**：在「工具」页添加远程 MCP 服务器（Streamable HTTP 传输）。
  - 可以填访问令牌（作为 Bearer 发送）和自定义请求头。
  - 「测试连接」会列出服务器提供的工具。启用后，这些工具会自动加入助理，工具名带服务器前缀。
  - 默认调用前需要确认，可以关闭。
- **长期记忆与知识库**（设置 > 记忆）：
  - **检索全在手机上**：SQLite 存储，向量常驻内存，用 Accelerate 计算相似度。向量检索和关键词检索（中文按双字切分）用 RRF 融合，取前 40 条候选，再交给 rerank 精排，过滤低分后放进系统提示词。
  - **服务端模型**：Embedding 用 Qwen3-Embedding-8B，Rerank 用 Qwen3-Reranker-4B，语音识别用 Qwen3-ASR-1.7B，默认地址都是 `https://tg.asteraix.com/v1`，新安装和新账号默认就配好。没配 Key 时，会沿用同一主机上服务商的 Key。
    - 向量默认截断到 1024 维（MRL）后重新归一化。
    - 查询会加 Qwen3 的 `Instruct: …\nQuery:` 指令前缀。
  - **自动提取**：每轮对话结束后，用远端模型提取「新增 / 修改 / 删除」操作。可以开「先确认再写入」，所有改动都有日志，可以按批撤销。
  - **每日整理**：每天一次，合并重复、清理过时的记忆。
  - **核心记忆**：最多 20 条，始终放在提示词里；其余记忆按相关度召回。
  - **知识库**：对话会按轮切块建索引。附件文档先生成摘要，再给每块补一句上下文（Contextual Retrieval），然后入库。
  - **工具**：助理可以调用 `memory_search` / `memory_save` / `memory_update` / `memory_delete`。
  - **召回测试**：可以直接看命中结果和分数。
  - **语音识别热词**：从记忆里提取人名、地名、机构名和术语，作为语音识别的热词，记忆有变化时自动更新；也可以手动添加热词。
    - Apple 识别用 `contextualStrings`。
    - OpenAI 兼容接口用 `prompt`。
    - Deepgram 用 `keyterm`（nova-3）或 `keywords`。
  - **降级**：Embedding 或 Rerank 服务不可用时，自动退回关键词检索，或跳过精排。
- **今天（首页）**：第一个标签页是对话式的今日手帐，和网页首页一样：说的每句话都带上时间记进今天手帐的「随心聊」（「好的」「谢谢」这类客气话不记），同时交给助理回答或去做；手帐里的「随手记」一节留给自己随手写，助理只在你说「记一下…」时记进去。首页只接着在首页聊的对话，在笔记的助理面板里改笔记的对话不会接到首页、也不记进手帐。对话挂在今天的手帐上，再打开时接着当天最近的对话；左上角「新话题」另起一个，书本按钮打开今天的手帐，右上角「+」新建页面；过了零点自动换到新一天。云端模式由服务器记（和网页同一篇手帐），本机模式直接写进「笔记」里今天的日记。
- **笔记的助理**：笔记右上角的 ✨ 按钮（iPad 外接键盘 ⌘L）打开助理面板，自动带上这篇笔记和选中的文字；这篇引用的附件显示在输入框上方，点一下就一起交给助理；云端模式还可以选结果放哪（只回答 / 写进这篇 / 新建笔记，改动前会请你确认）。输入框上方有这类页面的快捷指令（手帐：整理今天、规划今天、写今天的日报；会议：整理成纪要、列出行动项……，模板属性「快捷指令」可以改），结果默认放哪也按类型来。每次打开助理都是一个新对话（上下文就是这篇），面板开着时一直接着聊；在这里开始的对话关联到这篇，以前的对话（包括首页聊的、关联到今天日记的）在对话列表里，点一下接着聊，右上角可以切换这篇的其他对话或开新话题，和网页的助理侧栏是同一批对话；对话列表里这些对话带笔记图标，打开后右上角可以回到那篇。手帐的菜单 →「处理随手记和随心聊」逐条列出今天这两节的条目，每条可以「转成页面」「并入…」「写成博客」，交给助理去做（云端模式，改动前确认，原条目后面留下 → [[链接]]）。本机模式把笔记和附件作为附件交给本机助理，只回答、不改笔记。
- **子页面和页面查询**（和网页同一套规则）：页面属性里的「上级: "[[某篇]]"」决定父子关系，和文件放在哪个文件夹无关。笔记顶部的面包屑顺着「上级」显示 `华东机械改造 › 需求调研 › 这篇`（点一层打开那一篇；没有上级时显示所在文件夹 `项目 / 华东 / 这篇`，点一层打开那个文件夹）；菜单 →「子页面」列出上级是这篇的页面，可以「新建子页面」。笔记页和今天页的「+」→「新建页面…」、点一个还没建的 [[链接]] 都会弹出新建页面（和网页同一个框）：上面一排类型卡片（今日手帐 / 会议 / 人 / 组织 / 项目 / 文档 / 博客 / 其他模板 / 空白页，选「今日手帐」直接打开今天的手帐），改放在哪（默认：链接里写了文件夹就放那里，否则放模板类型的文件夹，人、组织、项目、会议、文档、博客等放同名文件夹，再否则放当前页面所在的文件夹），默认写上「上级」。阅读模式下 ` ```pages ` 查询块显示查询结果（列表、卡片、时间线、表格，条件写法见网页说明）。
- **笔记（本地 Markdown 知识库）**：「笔记」标签页。
  - 文件就在「文件」App → 我的 iPhone → Ardelva → 笔记，普通的 `.md` 文件，也可以用其他编辑器改（回到 App 时自动发现）。
  - 整理：笔记菜单 →「移动到」选文件夹（[[链接]] 照常能找到）；笔记列表里长按任意一项（笔记、附件、文件夹）可以重命名、移动到、分享、删除，附件行右边还有「⋯」按钮，也可以左滑删除。删附件时会提醒引用它的笔记里会显示成找不到。
  - 编辑器是实时预览：光标不在的行隐藏 `#`、`**`、`[[ ]]` 等标记，显示成排好版的样子；光标所在行显示原文。单独一行的图片（`![[图.png]]`、`![](地址)`）直接显示图片，表格显示成真正的表格，光标移进去才露出原文。点 `[[双链]]` 打开笔记（不存在就新建），点 `[ ]` 勾选待办，菜单里看反向链接。键盘上方有标题、加粗、列表、待办、双链、标签、插入表格（3 列空表格，选中第一个表头直接改）、代码块（选中几行就把它们放进代码块）、图片、缩进按钮，输入 `[[` 时显示笔记名补全。右上角可以切换到阅读模式。
  - `[[笔记#标题]]` 跳到那一节，`[[笔记#^段落ID]]` 跳到那一段（输入 `[[笔记#` 时补全标题，`[[笔记#^` 时补全段落并自动加上 ID）；改了标题，其他笔记里指向它的链接自动更新（云端模式）。菜单里有「大纲」（点标题跳转）和「快速打开」（按名字、路径、frontmatter 的 `aliases` 模糊查找，最近打开的排前面；iPad 键盘 ⌘O）。
  - 和 Obsidian 一样的扩展语法：`> [!note] 标题` 提示框（按类型配色，`-` 默认折叠）、`==高亮==`、`$公式$` 和 `$$ … $$` 公式块、` ```mermaid ` 流程图 / 时序图等（App 内置 Mermaid，本地渲染、不联网，阅读模式和聊天里也能显示）、`[^1]` 脚注（点一下看内容）、`%%注释%%`（不显示）、代码块按语言上色。单独一行的 `![[笔记]]` / `![[笔记#标题]]` / `![[笔记#^段落ID]]` 把那篇 / 那一节 / 那一段嵌进来显示，点一下打开。
  - 日记和模板：「+」→「新建页面…」→「今日手帐」打开今天的日记（没有就按「日记」模板新建在「日记/2026-12-05.md」），选其他类型卡片就是用那个模板新建；笔记菜单 →「插入模板」在光标处插入（模板的属性合并进当前笔记）。模板是「模板」文件夹里的普通笔记，第一次使用时自动放进日记、会议、人、组织、项目、文档、博客、回顾、视图 9 个（每种类型一个）；打开其中一个，菜单 →「恢复成默认模板」把改过的内容换回默认（历史版本里可以找回）；变量 `{{title}}` `{{date}}` `{{time}}` `{{date:YYYY年M月D日 dddd}}` `{{yesterday}}` `{{tomorrow}}` `{{cursor}}`。「+」→「笔记设置」改模板文件夹、日记文件夹和文件名格式（和网页同步）。
  - 待办：和 Obsidian Tasks 写法一样，`- [ ] 交报价单 📅 2026-12-10`（⏳ 计划、🛫 开始、⏫ 优先级、🔁 every week 重复）。日期显示成带颜色的小标签（过期红、今天橙），点一下弹出日期选择；在待办后面输入 `@明天`、`@周五`、`@计划下周一`、`@高`、`@每周`，键盘上方出现补全；键盘工具条的日历按钮给当前行加到期日。勾选时自动记完成日期，重复的待办在上面生成下一次。右上角 ☑ 按钮打开「待办」：按 已过期 / 今天 / 明天 / 7 天内 / 以后 / 无日期 汇总全部笔记，可以勾选、改日期（左滑或点日期）、点击跳到原文；菜单里可以打开到期提醒（到期那天上午 9 点本机通知）；到期日也列在「工具 → 日历」的当天，可以直接勾掉或点开原文。阅读模式下 ` ```tasks ` 查询块显示查询结果，` ```calendar ` 日程块（`today`、`this week`、`2026-12-10` 等）显示手机日历里那段时间的日程；日记模板里自带一个，显示那天的日程。
  - 会议笔记（云端模式）：笔记页右上角的日程按钮列出今天、明天和之后 7 天的日程，点「记笔记」新建这场会议的笔记（和网页同一篇，同一场只建一次），也可以「临时会议」，或在笔记菜单里「开始会议记录」。会议笔记上方的录音条可以录音：录的是现场的声音（用手机开线上会议时 iOS 不允许同时录会议声音，请用电脑网页录或会后导入），锁屏、切到别的 App 时继续录；每 30 秒一段先存在手机上再上传，断网或被打断不丢，来电打断时会通知你回来「继续录音」。转写稿、导入转写（文件或粘贴）、「整理笔记」（预览差异后接受）和网页一样。「+」→「笔记设置」可以改会议文件夹和录音保留时间。
  - 附件：附件行的「⋯」→「反向链接」列出引用了它的页面（`[[附件]]` 或 `![[附件]]`），点一下打开。
  - 属性：打开笔记时光标在属性之后（不会落在属性里）；笔记开头的 YAML 属性显示成一张卡片，点一下用表单编辑（文字、列表、数字、勾选、日期，可以改类型；不支持的写法直接改 YAML）。
  - 标签：「+」→「浏览标签」按层级列出（`项目/甲` 分层），点正文里的 #标签 直接看带这个标签的笔记。
  - 助理（写到这里）：选中文字后菜单里点「助理」，或点键盘上方的 ✨（没选文字时就是光标处），也可以单独一行写 `@ai 指令` 换行：打开笔记助理并记下这个位置，结果放「写到这里」时助理的回答就是要写在那里的内容（「改成正式语气」「插入一个预算表」「把刚才的方案写进来」，前面聊过的都算数）；回答出来后面板收起，按段显示改动（红删绿加），接受后写进笔记，可以撤销，「接着调整」回到助理。云端和本机模式都可以用（本机模式由 App 自己写回）。右上角不再有单独的助理按钮，菜单里「助理」也能打开。
  - 表格公式：单元格以 `=` 开头就是公式（`=SUM(B2:B5)`、`=B2*C2`、`=IF(…)`、`=SUMIF(…)` 等，表头算第 1 行），显示计算结果，光标移进表格看公式；文件里只存公式，和网页、助理看到的一致。
  - 长按助理的回答 →「存为笔记」：这条回答或整段对话，新建一篇或追加到已有笔记。
  - 云端模式下和网页、其他设备双向同步：按 id 跟踪每个文件，改名、移动、删除都会同步；两边改了不同段落自动合并，改到同一处时另存「冲突副本」，不会丢内容。笔记进入助理的知识库，助理可以搜索、阅读、新建笔记，修改已有笔记前会请你确认。删掉的笔记先进服务器的回收站（「+」→「回收站」，默认保留 30 天，「笔记设置」里可以改），可以预览、恢复或彻底删除；笔记菜单 →「历史版本」查看最近 50 个版本并恢复。
- **日历**：「工具」→「日历」。按天列出手机上所有日历（iCloud，以及在「设置 → 日历 → 账户」里添加的 Google、飞书等）的日程，上方一周日期条点选，左右滑换一天，邀请显示回复状态。点日程打开系统的详情页（可以回复邀请、编辑，重复事件由系统问改这一次还是以后所有），「+」打开系统的新建界面。云端模式下，网页的「日历」还可以把 iCloud、飞书、Google 日历连到服务器，助理就能查忙闲、找空档，并在你确认后把日程写进主日历（只能改它自己建的）。
- **邮件待办**（云端模式）：在网页或 iPhone 的「设置 → 邮件」连接 Gmail、QQ、163、企业邮箱等，服务器自动把报价要求、项目需求、该回复的邮件、账单、安全事件等整理成「邮件/邮件待办」里的待办，每条附摘要、建议回复和原邮件链接；这些待办和详情笔记会同步到手机的笔记和待办里。回复了对方后待办自动勾掉，紧急邮件推送到手机，也可以让助理帮你查邮件。
- **敏感操作确认**：会弹出确认框，先给你看完整参数，再决定允许还是拒绝。
- **思考强度（effort）**：两种格式都可以设。选「按问题自动」时，云端服务器按每个问题挑 low / medium / high（简单的少想、复杂的多想，回答更快），规则见 `server/src/llm/effort.ts`；Inkling 没设时默认就是自动（它不指定时按 high 思考）。本机模式下「自动」等于不指定。输入框里麦克风左边可以按条选择：自动 / 快速 / 均衡 / 深度思考，手动选的档位云端和本机模式都生效（服务商支持思考强度时才显示）。
- **Anthropic 专属选项**：adaptive thinking 摘要、拒答时自动回退模型、服务端 `web_search`。助理的回复（包括 thinking 块）会原样回传，保证多轮工具调用正确。

## Mac 录音助手

`Mac/` 里是一个菜单栏小工具「Ardelva 录音助手」（macOS 14.4 及以上），给在 Mac 上用桌面版飞书、腾讯会议、Zoom、Teams、钉钉等开会时用：

- **两路分开录**：麦克风记成「我」，电脑正在播放的声音（Core Audio 系统音频旁路，不影响正常播放，也不用装虚拟声卡）记成「对方」。和网页、iPhone 一样每 30 秒一段上传，服务器转写后按时间写进那场会议的转写稿，在网页或 iPhone 上看、点「整理笔记」。整段很安静的不上传。
- **开始录音**：菜单栏面板里列出今天和明天的日程（来自网页「设置 → 日历」连接的日历，和网页是同一场会议），点「录音」；也可以开「临时会议」，或「接着录」最近的会议。录音时菜单栏显示红点和时长，面板里有两路音量条和「停止录音」，旁边的文档按钮在网页里打开会议笔记。
- **检测到会议时提醒**：会议 App 开着、而且麦克风正被别的 App 用着，就发一条通知「在开飞书会议？」，点「开始录音」就开始（有正在进行的日程就记到那场日程上）。只看进程名和麦克风是否在用，可以关掉。
- **断网不丢**：录好的段先存在 `~/Library/Application Support/Ardelva Recorder/Queue`，有网再按顺序传，退出后下次打开接着传；合上盖子时自动停止录音。
- **回声消除**：戴耳机开会最好；用外放时打开「回声消除」（默认开），免得对方的话从麦克风再录一遍、记成「我」说的。
- **权限**：第一次录音时系统会问麦克风和「录制系统音频」两个权限。没给系统音频权限时系统不报错、只给静音，录了 20 秒还一点电脑的声音都没有，面板会提示去「系统设置 → 隐私与安全性 → 屏幕与系统录音」的「仅系统录音」里打开。系统音频旁路建不起来时（系统太旧等）这次只录麦克风，记成「现场」。
- **登录**：和 iPhone 一样用系统的网页登录窗口（`/auth/login?client=mac`），网页「设置 → 账号」的设备列表里显示为这台 Mac，可以随时吊销；私有化部署用访问令牌的，可以直接填令牌。

构建：`xcodegen generate` 后选 `ArdelvaRecorder` target（macOS），在 Signing & Capabilities 里选 Team。它不用 App Sandbox（系统音频旁路要建聚合设备），开了 Hardened Runtime（带麦克风权限），对外分发时用 Developer ID 签名并公证。

## 云端模式

服务端（`server/`）同时提供网页版：用浏览器打开 Worker 的地址、登录账号即可使用，说明见 `server/README.md` 的「网页版」。

默认情况下 Agent 循环在手机上运行，App 退到后台或锁屏后任务可能被系统挂起。开启云端模式后，Agent 循环改在你自己部署的 Cloudflare Worker 上运行，App 只是客户端：

- **怎么开**：**设置 → 云端 Agent**，填写 Worker 地址，点「登录 / 注册」（Logto 账号，首次登录自动注册；设备令牌只存在钥匙串），再打开「云端模式」。服务端没配账号登录时，也可以展开「使用访问令牌」填 `AUTH_TOKENS` 里的令牌。同一页能看到账号下已登录的设备，左滑可让其他设备退出登录。服务端部署见 [server/README.md](server/README.md)，接口见 [server/PROTOCOL.md](server/PROTOCOL.md)。
- **运行在哪里**：

  | 在服务器上 | 在手机上 |
  | --- | --- |
  | 模型调用、Agent 循环、多个对话同时运行 | 界面、附件解析（OCR、PDF、Office 转文字）后上传 |
  | 网页搜索、网页提取、HTTP 请求、自定义工具、MCP | 日历、提醒事项、本地通知、剪贴板、打开链接 |
  | 生成 Word / Excel / PPT 等文件（存 R2，点开时下载） | 定位、路程时间；地图服务是 Apple 地图时的地点搜索和地理编码 |
  | 记忆提取、整理、检索、知识库、语音热词 | 生成 PDF（服务端转交手机）、翻译页、分享和翻译扩展、快捷指令 |

- **手机端工具**：服务端需要调用手机上的工具时，通过 WebSocket（App 不在前台时先发推送）交给手机执行，需要确认的会弹出和本地模式一样的确认框。服务端工具需要确认时也一样。
- **同步**：模型服务、外部服务、自定义工具、MCP 和助理设置属于账号，在 iPhone 或网页上修改后按条目合并、实时同步到其他设备（两台设备改不同的条目互不覆盖）。钥匙串里改过的密钥会上传；密钥只写不读，网页上填的密钥只在服务端使用。设备时区和手机端工具由每台设备各自上报。对话以服务端为准，镜像到手机上；云端对话和本机对话分开保存，关掉云端模式后本机对话原样还在。
- **推送**：任务完成或需要手机处理、而 App 不在前台时，服务端通过 APNs 推送；点通知直接打开对应对话。需要在 Signing & Capabilities 里开启 Push Notifications（`project.yml` 已加 `aps-environment`）。
- **断线**：WebSocket 断开后自动重连（指数退避），回到前台时立即重连，并按事件序号补齐错过的消息。
- **插话**：任务进行中输入框仍可发送（发送键变成橙色），消息立即显示并标注「已排队，下一步会看到」，服务端在下一次请求模型前把它插进对话，助理据此调整。
- **定时任务**：设置 → 云端 Agent → 定时任务（工具页也有入口）。支持每天 / 每个工作日 / 每周几、每月几号、每隔 N 分钟（≥30）和一次性任务；可以启用 / 暂停、立即运行、左滑删除，轻点打开任务专用的对话。到点后服务器以你的身份发送内容（消息上标「⏰ 定时任务」），完成后推送结果。也可以直接对助理说「每天早上 8 点汇总新闻」。
- **运行统计**：设置 → 云端 Agent → 运行统计。近 7 / 30 天的运行次数、成功率、输入 / 输出 tokens、缓存命中率、平均首字延迟和耗时、工具调用与出错率，每日柱状图和常用工具；「最近运行」可查看每一步的首字延迟、耗时、tokens、缓存命中、停止原因和工具耗时，并跳转到对应对话。
- **附件原件**：所有附件（包括 Office 和文本）都会上传原文件，服务端代码沙箱 `run_python` 可以直接读取。

## 构建

需要 macOS、Xcode 26 及以上（swift-markdown 的包清单要求 Swift 6.2），iOS 17 及以上。

第一次生成工程时会通过 Swift Package Manager 拉取两个依赖：[swift-markdown](https://github.com/swiftlang/swift-markdown)（GFM 解析）和 [SwiftMath](https://github.com/mgriebling/SwiftMath)（LaTeX 公式排版）。

```bash
brew install xcodegen
cd Ardelva
xcodegen generate
open Ardelva.xcodeproj
```

每次推送改到 `Ardelva/`、`Extensions/`、`Mac/` 或 `project.yml` 时，GitHub Actions（`.github/workflows/apple.yml`，macOS 26 + 最新 Xcode）会生成工程并编译 iOS App（含两个扩展）和 Mac 录音助手，不签名、不运行，只为尽早发现编译错误。

项目包含四个 target：主 App `Ardelva`、分享扩展 `ShareExtension`、翻译操作扩展 `TranslateExtension`（iOS），以及 Mac 录音助手 `ArdelvaRecorder`（macOS，见上面「Mac 录音助手」）。三者通过 App Group `group.com.ardelva.app` 共享配置、附件和钥匙串里的 API Key。

签名时：

1. 每个 target 都在 Signing & Capabilities 里选择你的 Team。
2. 如果修改了 Bundle ID 前缀，把 `project.yml` 里的 `group.com.ardelva.app` 和 `Ardelva/Shared/AppGroup.swift` 里的 `AppGroup.id` 改成同一个新的 App Group，然后重新 `xcodegen generate`。
3. App Group 配不上时主 App 仍能用（退回自己的 Documents 目录），但扩展会提示「还没有可用的模型服务」。

**上传 TestFlight**：`.github/workflows/testflight.yml` 在 GitHub 上归档 iOS App 并直接上传到 TestFlight（手动运行，或推送 `ios-v*` 标签）。签名用 App Store Connect API 密钥做自动签名，不用导出证书；构建号每次自动加一。第一次用之前：

1. App Store Connect 里新建 App（Bundle ID `com.ardelva.app`），并在 developer.apple.com 确认 App Group `group.com.ardelva.app` 已建好（自动签名一般会自己建，建不了就手动建）。
2. App Store Connect → 用户和访问 → 集成 → App Store Connect API 新建密钥，角色选「管理」，下载 `.p8`。
3. 仓库 Settings → Secrets and variables → Actions 加四个密钥：`APPLE_TEAM_ID`、`ASC_KEY_ID`、`ASC_ISSUER_ID`、`ASC_KEY_P8`（`.p8` 文件全文）。

上传后 App Store Connect 处理 10–30 分钟，内部测试员就能在 TestFlight 里装；外部测试员的第一版要过一次 Beta 审核。Mac 录音助手不走 TestFlight（没用 App Sandbox，Mac App Store 和 TestFlight 都要求沙盒），用 Developer ID 签名、公证后直接分发。

旧版本的数据（state.json、附件、钥匙串里的密钥）会在第一次启动新版本时自动搬到共享容器。

## 使用

1. 打开 **设置 → 模型服务**，点 **+** 选一个模板，填入 API Key，点「从服务器获取模型列表」检查连接，然后保存。
   - OpenAI 格式的 Base URL 一般写到 `/v1`，例如 `https://api.deepseek.com/v1`
   - Anthropic 格式写 `https://api.anthropic.com/v1`
   - 也可以直接填完整的 `.../chat/completions` 或 `.../messages` 地址
2. 回到 **对话**，新建一个对话，比如：
   - 「明天下午三点提醒我给妈妈打电话」
   - 「看看我这周有哪些日程，帮我把周五空闲时间安排一个健身」
   - 「读一下这个网页并总结要点：https://…」
   - 「20 分钟后提醒我关火」
3. 在 **工具** 页可以开关内置工具，或者添加自己的 API 工具。

## 代码结构

```
Ardelva/
  App/Ardelva.swift          App 入口、Tab 布局、通知代理
  Models/                     数据模型、JSONValue
  Shared/                     主 App 和扩展共用：App Group、翻译、收件箱、只读配置、导出目录
  Storage/                    AppStore（JSON 持久化）、Keychain、AttachmentStore（附件导入、OCR）
  Export/
    Markdown.swift            轻量 Markdown 解析（只给导出用：ExportMarkdown / ExportBlock）
    ZipWriter.swift           写 ZIP（Office 文件就是 ZIP 包）
    DocxWriter.swift          Markdown → Word
    XlsxWriter.swift          表格 → Excel（公式、冻结表头、自动列宽）
    PptxWriter.swift          要点 → PowerPoint（16:9，封面 + 内容页）
    Exporter.swift            统一入口；Markdown → HTML → PDF
  Documents/
    ZipReader.swift           纯 Swift ZIP 读取（Compression 框架解压 DEFLATE）
    OfficeExtractor.swift     docx / xlsx / pptx → Markdown + 图片
  LLM/
    LLMCore.swift             统一接口、HTTP/SSE、模型列表
    AnthropicClient.swift     Anthropic Messages 格式（流式和非流式）
    OpenAIClient.swift        OpenAI Chat Completions 格式（流式和非流式）
  Services/
    WebSearchClient.swift     搜索 API 统一封装
    WebExtractClient.swift    网页提取（本机 / Jina / Firecrawl / Tavily）
    LocationService.swift     定位、地点搜索、地理编码、路程时间、坐标转换
    Transcriber.swift         云端语音识别（multipart 上传）
  Cloud/
    CloudAPI.swift            云端 REST 客户端（鉴权、错误解析、文件上传下载）
    CloudModels.swift         云端数据结构（附件、消息、任务状态、记忆）
    CloudSession.swift        WebSocket、对话镜像、配置同步、手机端工具执行
    CloudClientTools.swift    上报给服务端的手机端工具
    CloudPush.swift           APNs 注册、点推送打开对话
    CloudSettingsView.swift   设置 > 云端 Agent（登录、账号、已登录的设备）
    CloudAuth.swift           账号登录（ASWebAuthenticationSession + PKCE 兑换设备令牌）
    CloudConfigSync.swift     按账号同步配置（与上次同步的配置比较，提交改动）
    CloudTasks.swift          定时任务、运行记录、统计的数据结构和接口
    ScheduledTasksView.swift  定时任务列表与编辑
    RunStatsView.swift        运行统计、最近运行、运行详情
  Voice/
    TTSPlayer.swift           朗读：分句、清理 Markdown、Apple / OpenAI 兼容 TTS 播放队列
    VoiceConversation.swift   实时语音对话：持续识别、停顿检测、打断、回声过滤
    VoiceModeView.swift       语音对话全屏界面
  Agent/
    AgentRunner.swift         Agent 主循环、确认流程、系统提示词（云端模式下转为发送 / 停止）
    Tools.swift               工具协议、自定义 HTTP 工具、工具函数
    BuiltinTools.swift        内置工具（EventKit、通知、剪贴板等）
    MCPClient.swift           MCP 客户端（initialize / tools/list / tools/call）
    SpeechInput.swift         语音输入（AVAudioEngine + Speech）
  Notes/                      笔记：本地 Markdown 文件夹（NotesStore，含和服务器的同步）、实时预览编辑器（TextKit 1，图片 / 表格 / 公式 / Mermaid / 嵌入笔记由自定义 NSLayoutManager 绘制；Mermaid 用看不见的 WKWebView 加载内置的 mermaid.min.js 画图）、界面
  Memory/
    MemoryDB.swift            SQLite（记忆、日志、待确认、知识块）
    MemoryManager.swift       召回、提取、整理、索引、撤销
    MemoryPrompts.swift       提取 / 整理 / 文档上下文提示词、切块
    RetrievalClients.swift    Embedding、Rerank 客户端，向量运算，关键词打分
  Design/
    Typography.swift          字体：Noto Sans / Noto Serif + 思源（Noto Sans SC / Noto Serif SC）级联，跟随动态字体
    Theme.swift               中性暖灰配色（浅色 / 深色）、代码高亮色
    ToolPresentation.swift    工具调用在聊天里的名称、图标、摘要
    Markdown/
      MarkdownModel.swift     swift-markdown → 渲染用的块 / 行内结构，公式预处理
      MarkdownView.swift      SwiftUI 渲染：标题、列表、任务列表、引用、表格、代码块、图片、公式
      CodeHighlighter.swift   代码块的轻量语法高亮
      MathRenderer.swift      SwiftMath 公式转图片（带缓存）
  Resources/Fonts/            Noto 字体（OFL 授权，见 OFL.txt）；中文字体只保留了常用汉字区
  Intents/AppIntents.swift    快捷指令：翻译文本、问助理
  Views/                      SwiftUI 界面（含翻译页）
  Assets.xcassets             App 图标（浅色 / 深色 / 着色三种外观）、Logo 图形、主题色
Extensions/
  Common/                     扩展共用：读取分享内容、界面嵌入
  Share/                      分享扩展
  Translate/                  「AI 翻译」操作扩展
```

**添加一个新的内置工具**：在 `BuiltinTools.swift` 里用 `FunctionTool(name:description:schema:handler:)` 定义，再加进 `catalog` 和 `make(_:store:memory:)`。

## 排版

- 界面文字用 Noto Sans，中文落到 Noto Sans SC；回复正文默认用 Noto Serif + Noto Serif SC，可以在 **设置 → 阅读** 换成无衬线。代码用系统等宽字体，其中的中文用 Noto Sans SC。
- 字号跟随系统「文字大小」设置。
- Markdown 支持 GFM：标题、粗斜体、删除线、行内代码、链接、有序 / 无序 / 任务列表、引用、表格（列对齐、横向滚动）、代码块（语言标签、高亮、复制）、图片、分隔线，以及 `$…$`、`$$…$$`、`\(…\)`、`\[…\]` 公式。
- 中文字体做了子集化（CJK 基本区 + 标点、全角符号、假名），生僻字会退回系统字体。全部字体约 49 MB，压缩进 IPA 后会小不少。
- 系统菜单、弹窗、长按菜单，以及分享和翻译扩展，仍然用系统字体。

## 注意事项

- 数据存在 App Group 共享容器的 state.json 里，API Key 和工具密钥存在钥匙串（共享访问组）里。扩展只读配置，从不写 state.json。
- 分享扩展和翻译扩展里的「直接回答」不调用工具；需要日历、提醒、生成文件时请选「发到 App 继续」。iOS 不允许分享扩展直接打开主 App，所以用通知提醒你点开。
- PPT 导出目前只有文字和要点，不含图片、图表和演讲者备注；Word 导出不含图片。
- 「AI 翻译」的「替换原文」只在支持编辑类操作扩展的 App 里有效（例如备忘录），其他 App 里请用复制。
- 高德地图返回的坐标是 GCJ-02，Google 返回 WGS84，结果里会标明。
- 第三方 Anthropic 兼容服务通常不支持 thinking、effort、web_search、fallbacks 这些参数。遇到 400 错误时，请在服务商设置里关掉它们。
- 模型输出的工具调用会真实执行。高风险工具（非 GET 的 HTTP 请求、打开链接，以及你标记为需要确认的自定义工具）会先请求你确认。如果想每一步都确认，可以在设置里打开「每次调用工具前都确认」。
- MCP 目前只支持远程 HTTP 服务器：iOS 不能启动本地 stdio 进程。需要 OAuth 浏览器登录的服务器，暂时要先在服务商那里生成令牌再填进来。
- Inkling 2 Small 的模型 ID 来自各服务商公开页面，可能会变。如果报「模型不存在」，请在服务商控制台确认 ID，或者在设置里用「从服务器获取模型列表」。
- 文档解析只取文字、表格和图片：图表、SmartArt、幻灯片版式不会渲染；Excel 公式只读 Excel 保存的计算结果。单个文件不超过 30MB，提取的文字最多 20 万字。
- 语音识别默认用设备语言，第一次使用会请求麦克风和语音识别权限。
- 记忆服务部署：用 vLLM 部署两个模型。
  - Embedding：`vllm serve Qwen/Qwen3-Embedding-8B --task embed`，提供 `/v1/embeddings`。
  - Reranker：`vllm serve Qwen/Qwen3-Reranker-4B --task score`，提供 `/v1/rerank`。vLLM 的 Reranker 需要按官方说明加 `--hf_overrides`。
  - 模型名必须和设置里填的一致。在「服务」编辑页用「测试」验证：相关句子的分数应明显高于无关句子。如果 rerank 分数异常，切换「套用 Qwen3 检索指令模板」（服务端已经套过模板时要关掉）。
- 更换 Embedding 模型或维度后，到「记忆设置」里点「重建索引」。
- 记忆数据存在 App Group 的 memory.sqlite 里，不进 state.json。
