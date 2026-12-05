# Ardelva 云端 Agent（Cloudflare Workers）

App 开启「云端模式」后，agent 循环跑在这里：手机锁屏、切后台、断网都不影响任务，完成后推送通知。日历、提醒事项、定位、剪贴板这些只能在手机上做的操作，会转交给手机执行。

同一个 Worker 还提供**网页版**（`web/`，Vite + React）：打开 Worker 的地址、登录账号即可在浏览器里对话，功能见下文「网页版」。

**账号**：用 OIDC 登录（默认对接 `auth.asteraix.com` 上的 Logto，首次登录自动注册）。每个账号一个 Durable Object，对话、记忆、定时任务、配置都按账号隔离；同一账号的 iPhone 和网页实时同步，详见下文「账号与同步」。

## 架构

```
iPhone / 浏览器 ──HTTPS / WebSocket──▶ Worker（/api/* 鉴权；其余路径返回网页静态资源）──▶ Durable Object「UserAgent」（每个用户一个）
                                                  ├─ SQLite：配置、加密的 API Key、对话、运行状态、事件、记忆
                                                  ├─ alarm：驱动任务（每 13 分钟让出一次）、每日整理记忆
                                                  └─ R2：附件、生成的文件
```

- **任务持久化**：每一步（模型回复、工具结果）都先写入 SQLite 再继续。对象被回收或重新部署后，alarm 会从断点接着跑；执行到一半的服务端工具记为「中断」，不自动重试，避免重复产生副作用。
- **手机端工具**：模型调用日历等工具时，任务暂停并通过 WebSocket 通知手机（不在线时发推送）。手机执行后回传结果，任务继续。
- **断线续传**：所有事件带递增序号，重连时补发；流式增量只在线推送。
- **防提示注入**：一轮里读过网页、搜索结果、MCP 返回等外部内容后，所有有副作用的工具（写日历、发 HTTP 请求、打开链接等）都要用户确认。
- **上下文管理**：历史超出预算（`settings.contextTokens`，默认 6 万）时，较早部分自动压缩成摘要；较早的工具结果只保留开头。
- **前缀缓存友好**：系统提示只放不常变的内容；当前时间和本轮召回的记忆写进触发这一轮的用户消息（`contextBlock`）并保存，之后原样发送。同一对话的每次请求都是上一次请求加上新内容，模型服务（vLLM `--enable-prefix-caching`、Anthropic 提示词缓存）可以命中缓存。
- **插话**：任务进行中发的消息先排队，在下一步请求模型前插入；模型刚好答完时会接着处理排队的消息。
- **定时任务**：一次 / 每天（可选星期）/ 每月 / 每隔 N 分钟，按用户时区计算；到点在任务专属对话里自动运行并推送结果。用户也可以直接跟助理说（`schedule_task` 等工具）。
- **防外泄**：读过外部内容后，带可疑数据的网址需要确认才读取；这一轮提取的记忆只进待确认列表。
- **可观测性**：每次运行记录 token（含缓存命中）、首字延迟、模型与工具耗时、每步工具调用；`/api/runs`、`/api/stats` 查看。服务器发出的每一次外部 API 调用（模型、向量、重排、搜索、提取、地图、MCP 等）记录状态码、首字节、耗时、字节数和 tokens，`/api/api-calls`、`/api/api-calls/summary` 查看，网页和 iPhone 的「运行统计」里按服务展示。
- **存储清理**：删除对话时一并删除 R2 里的附件和生成的文件。
- **其他**：模型请求在 429 / 5xx 时指数退避重试；Anthropic 官方 API 自动开启提示词缓存；同一步里的多个服务端工具并行执行。

代码：

| 文件 | 内容 |
|---|---|
| `src/index.ts` | 入口、鉴权、OIDC 登录回调 |
| `src/oidc.ts` | OIDC：discovery、授权码换令牌、ID Token 验签（JWKS） |
| `src/sessions.ts` | 设备会话（每台登录的设备一个令牌）、iOS 一次性兑换码 |
| `src/configsync.ts` | 按条目合并配置改动 |
| `src/agent.ts` | Durable Object：路由、WebSocket、alarm 调度、推送 |
| `src/runner.ts` | agent 主循环、工具执行、确认、上下文压缩 |
| `src/store.ts` | SQLite 表结构与读写 |
| `src/llm/` | OpenAI 兼容 / Anthropic 客户端（流式、重试、缓存） |
| `src/tools/` | 服务端工具：时间、搜索、网页提取、HTTP、地图（高德 / Google）、自定义 API、MCP、生成文件、Python 沙箱 |
| `sandbox/` | Python 沙箱的容器镜像（Dockerfile、matplotlib 中文字体配置） |
| `src/export/` | Word / Excel / PPT / HTML / CSV 生成（纯 TypeScript，无依赖） |
| `src/tasks.ts` | 定时任务：时间计算（时区、夏令时）、接口、模型工具 |
| `src/memory/` | 记忆系统：提取、整理、混合检索 + 重排、知识库、语音热词 |
| `src/secure.ts` | API Key 加密（AES-GCM）、APNs 推送 |

协议见 [PROTOCOL.md](PROTOCOL.md)，记忆接口见 [MEMORY_API.md](MEMORY_API.md)。

## 部署

需要 Cloudflare 付费版 Workers（Durable Objects 的 SQLite 存储和更高的 CPU 上限）。

```bash
cd server
npm install
npx wrangler login
npx wrangler r2 bucket create ardelva-files

# 账号登录（Logto）：在 wrangler.jsonc 的 vars 里填 OIDC_ISSUER、OIDC_CLIENT_ID，密钥单独设置
npx wrangler secret put OIDC_CLIENT_SECRET
# 可选：旧版访问令牌 {"令牌": "用户ID"}（没配 OIDC 时只能用这个；配了也可以继续用）
npx wrangler secret put AUTH_TOKENS
# 加密保存 API Key 的主密钥（任意长随机字符串，设置后不要改，否则已保存的 Key 无法解密）
npx wrangler secret put MASTER_KEY

# 可选：推送通知（Apple 开发者后台创建 APNs Key，.p8 文件内容整段粘贴）
npx wrangler secret put APNS_KEY
npx wrangler secret put APNS_KEY_ID
npx wrangler secret put APNS_TEAM_ID
npx wrangler secret put APNS_TOPIC         # 即 App 的 Bundle ID：com.ardelva.app

# 可选：用 Google 账号连日历和 Gmail（同一个 OAuth 应用）。Google Cloud 控制台 → 启用 Google Calendar API 和 Gmail API →
# OAuth 同意屏幕的数据访问里加上 .../auth/calendar 和 .../auth/gmail.readonly → 凭据 → OAuth 客户端 ID，类型「Web 应用」，
# 已获授权的重定向 URI 填 https://<你的域名>/auth/google/callback。
# 用户类型选「内部」：只有本组织（Google Workspace）的账号能连，不需要 Google 审核；
# 选「外部」：Gmail 只读属于受限权限，正式发布要通过 Google 的应用验证和每年一次的安全评估（CASA），
# 之前只能加最多 100 个测试用户，而且「测试」状态下授权 7 天就过期。只要日历的话只需要普通的应用验证。
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET

npm run deploy                     # = vite build（网页 + Worker）&& wrangler deploy
```

生成随机字符串：`openssl rand -base64 32`。

### 自动部署（GitHub Actions）

`.github/workflows/server.yml`：PR 和推送时跑类型检查、单元测试、两套端到端测试和构建；**推送到 master 且测试通过后自动 `npm run deploy`**。第一次使用前：

0. 正式地址是 `wrangler.jsonc` 里 `routes` 配置的自定义域名 `agent.ardelva.ai`：`ardelva.ai` 要先添加到同一个 Cloudflare 账号（NS 指向 Cloudflare），部署时自动创建 DNS 记录和证书。API 令牌需要再加「区域 → Workers 路由 → 编辑」（区域资源选 ardelva.ai）。
1. 在本机按上面的步骤 `wrangler login`、建 R2 桶、`wrangler secret put` 设置好运行时密钥（只需一次，之后部署不会覆盖）。
2. Cloudflare 控制台 > 我的个人资料 > API 令牌，用模板「编辑 Cloudflare Workers」创建令牌，并加上 R2 存储编辑、Containers 编辑权限（用到 Python 沙箱时）。
3. GitHub 仓库 Settings > Secrets and variables > Actions，添加 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`。
4. 可以在 Settings > Environments > production 里加上「需要审批」，部署前先人工确认。

部署后在 App 的 设置 > 云端 Agent 里填 `https://agent.ardelva.ai`，点「登录 / 注册」，再打开「云端模式」。第一次登录时，手机上已有的服务商、外部服务、自定义工具、MCP 和 API Key 会合并到账号里。

### 在 Logto 里创建应用

1. Logto 控制台 > 应用 > 创建应用，类型选 **传统网页应用**（Traditional Web，有 client secret）。
2. **重定向 URI** 填 `https://agent.ardelva.ai/auth/callback`（本地开发再加一条 `http://localhost:5173/auth/callback`）；**退出登录后重定向 URI** 可以不填（退出只清除 Ardelva 自己的会话）。
3. 把 App ID 填到 `wrangler.jsonc` 的 `vars.OIDC_CLIENT_ID`，App Secret 用 `wrangler secret put OIDC_CLIENT_SECRET` 保存。`OIDC_ISSUER` 是 `https://auth.asteraix.com/oidc`（Logto 的 issuer 带 `/oidc`）。
4. 需要邮箱和昵称显示在账号信息里时，确认应用的 scope 里有 `email`、`profile`（Worker 默认请求 `openid profile email`）。

只有 Worker 持有 client secret（BFF 模式），浏览器和 App 都不接触 Logto 的令牌：

- **网页**：`/auth/login` → Logto → `/auth/callback`，Worker 验证 ID Token（签名、iss、aud、exp、nonce，授权码带 PKCE）后为这台浏览器建一个设备会话，放进 HttpOnly、SameSite=Lax 的 cookie，有效期 180 天。用 cookie 的写操作必须带 `x-ardelva: 1` 头，WebSocket 校验 Origin，防跨站请求。
- **iPhone**：App 用 `ASWebAuthenticationSession` 打开 `/auth/login?client=ios&challenge=…`，登录完 Worker 带一次性兑换码跳回 `ardelva://auth?code=…`，App 再用 PKCE verifier 换成这台设备的令牌（存钥匙串）。兑换码 5 分钟内有效、只能用一次。
- **用户 ID**：`lt-<Logto 的 sub>`。之前用访问令牌、想保留原有数据的，设置 `USER_ALIASES`（JSON，`{"<Logto sub>":"<原用户 ID>"}`）把账号映射到原来的 Durable Object。
- 设备令牌只在服务端存哈希。设置页可以看到已登录的设备，并让任意一台退出登录（它的 WebSocket 会立即断开）。

### 账号与同步

- **对话、记忆、定时任务**：本来就保存在账号的 Durable Object 里，所有设备通过 WebSocket 实时看到同一份。
- **配置**（服务商、外部服务、自定义工具、MCP、助理设置）：以服务端为准，各设备只提交改动（`POST /api/config/ops`）。改动按条目合并：两台设备分别改了不同的服务商互不影响，同一条目以后到的为准，助理设置按字段合并。服务端广播 `config_changed`，其他设备拉取最新配置。
- **密钥**：只写不读。任何设备都能设置或清除，但读不回明文，所以在网页上填的 Key 只在服务端使用；语音识别、朗读、翻译扩展等在手机上直接调用的服务需要在手机上也填一次。删除条目时密钥一起删除。
- **新账号的默认配置**（`src/defaults.ts`，与 iOS 第一次启动一致）：模型 Inkling 2 Small，语音识别 Qwen3-ASR-1.7B、向量化 Qwen3-Embedding-8B、重排 Qwen3-Reranker-4B（都在 `tg.asteraix.com/v1`），网页提取用服务端直接抓取，地图和朗读用手机系统自带的。网页搜索没有免费默认项，需要自己添加。
- **只属于设备的**：时区（由设备在 WebSocket hello 里上报，定时任务按最近上报的时区）、手机端工具列表（每台设备各自上报，服务端取最近 90 天活跃设备的并集）、外观、自动朗读、云端模式开关。

模型服务（Inkling、Qwen3-Embedding、Qwen3-Reranker）都需要能从公网访问。

### Python 代码沙箱（可选）

`run_python` 工具让 agent 在隔离的 Linux 容器里跑 Python：读用户发来的 Excel / CSV，计算，用 matplotlib 画图，生成的文件直接发回 App。基于 Cloudflare Containers + `@cloudflare/sandbox`（1.x）。

- **要求**：Workers 付费版（Containers 只在付费版提供）；执行 `wrangler deploy` 的机器要装好并启动 Docker，部署时会按 `sandbox/Dockerfile` 构建镜像并推送到 Cloudflare 的镜像仓库（`--dry-run` 也会构建）。第一次部署镜像较大（pandas、matplotlib、Noto CJK 字体），需要几分钟。
- **不需要**：删掉 `wrangler.jsonc` 里的 `SANDBOX` 绑定和 `containers`，并去掉 `v2` 迁移（还没部署过的话）或改成删除类的迁移，再从 `src/index.ts` 去掉 `Sandbox` 导出。没有 `SANDBOX` 绑定时不提供这个工具，其余功能不受影响。用户也可以在 App 里关掉内置工具「code」。

工作方式：

- 每个对话一个沙箱（Durable Object `Sandbox` + 一个容器，`instance: basic`），按需启动。附件原件复制到 `/workspace/input/`（只有提取文字的附件存为 `.txt`），代码在 `/workspace` 下用 `python3` 运行，运行后把 `output/` 里新增或修改的文件存进 R2 发给用户。
- **每次调用是新的 Python 进程**，变量不保留；同一对话里 `/workspace` 的文件在容器存活期间保留。容器 10 分钟没有操作就回收，磁盘是临时的，回收后文件清空（附件下次调用时会重新复制）。
- 容器启动时 `enableInternet: false`，沙箱里不能联网，也不能 `pip install`；要加库就改 `sandbox/Dockerfile` 重新部署。
- 已装 numpy、pandas、matplotlib、seaborn、scipy、openpyxl、xlrd、tabulate；matplotlib 默认 Agg 后端和 Noto Sans CJK 字体，中文标签直接可用。

限制：单次运行默认 60 秒，最长 300 秒（超时先 TERM、5 秒后 KILL）；最多复制 10 个附件；最多回传 10 个文件，每个不超过 20 MB；stdout 只保留开头约 1.2 万字，stderr 只保留结尾约 6 千字。用户取消任务时会终止正在运行的进程。

## 私有化部署

同一份代码、同一份构建产物也可以装到客户自己的服务器上（网页、Agent、记忆、对话、文件、代码沙盒全部在本地），不需要改代码。见 [selfhost/README.md](selfhost/README.md)。两套部署架构的完整说明（含架构图）见 [docs/architecture](../docs/architecture/README.md)。开发时请遵守那里的「保持云端版和私有化版一致」约定；私有化部署的测试不随每次推送运行，需要时在 GitHub Actions 里手动运行 `selfhost` 工作流。

## 思考强度

推理模型不指定思考强度时通常按 high 思考（Inkling 2 Small 默认就是 high），连「你好」也要想很久。服务商的「思考强度」设为「按问题自动」时（Inkling 没设时也是自动），服务器每一轮按触发它的用户消息选一档，只用规则判断，不额外请求模型（`src/llm/effort.ts`）：

| 档位 | 什么时候 |
|---|---|
| low | 问候、确认、简短的事实问题和简单指令（30 字以内）；用户说「简单说」「一句话」 |
| medium | 一般的问题、带图片、只问文档「讲了什么」、「继续」、定时任务 |
| high | 分析、比较、规划、写作、代码、数学、调试等任务；带代码块或公式；超过 300 字；带文档并提出具体要求；用户说「仔细想想」「一步一步」 |

网页和 iOS 的输入框旁有「思考」选择（iOS 在输入框里麦克风左边）：自动（按上表）、快速（low）、均衡（medium）、深度思考（high）。手动选的档位随消息发给服务器（`ChatMessage.effort`），优先于自动判断；选择记在浏览器里，下次沿用。当前服务商不支持思考强度（没设 effort 的非推理模型）时不显示，服务器也会忽略。

同一轮里处理工具结果的后续各步沿用同一档。翻译用 low，长对话的工作摘要用 low，记忆整理、文档摘要等后台任务用 medium。OpenAI 格式发送 `reasoning_effort`，Anthropic 格式发送 `output_config.effort`。每一步用的档位记在运行记录里（网页「运行统计」的运行详情可以看到）。

## 网页版

`web/` 是网页客户端，构建后作为 Workers 静态资源和 Agent 放在同一个 Worker 里：同一个域名、同一份 wrangler 配置、一次部署，没有跨域问题。部署后直接打开 `https://agent.ardelva.ai`，登录即可。

- **对话**：流式输出、思考过程、工具调用（点开看结果）、生成文件下载、任务进行中插话、停止；需要确认的操作在网页上直接允许 / 拒绝。
- **附件**：图片、PDF、Word / Excel / PowerPoint、各种文本和代码文件，上传后由服务器解析（`POST /api/attachments`，扫描页在沙盒里 OCR）。支持拖放和粘贴。
- **语音输入**：输入框里的麦克风按钮，点一下开始录音、再点一下结束（Esc 取消，最长 5 分钟）。浏览器把录音转成 16 kHz WAV 交给服务器识别（`/api/speech/transcribe`，用设置里当前的语音识别服务和热词），文字插到输入框里，确认后再发送。需要 HTTPS（或 localhost），识别服务要在服务器端可用（选「Apple 系统识别」时网页会提示换一个）。
- **翻译**：侧边栏「翻译」。输入、粘贴、语音或上传文档（PDF、Word、Excel、PPT、文本），选目标语言，流式显示译文，可复制或下载 Markdown；长文档分段翻译并显示进度。用设置里的翻译模型（`/api/translate`，与 iOS 翻译扩展同一个接口）。
- **笔记**：侧边栏「笔记」。左边文件树（文件夹、拖动移动、全文搜索），右边类似 Obsidian 的实时预览编辑器（CodeMirror 6）：光标不在的行隐藏 Markdown 标记，标题、粗体、列表、勾选框、引用、分隔线、图片、表格都排好版（光标进入表格时显示原文），光标所在行显示原文。`[[` 弹出笔记名补全，`[[双链]]` 可点（不存在的显示虚线，点了新建），下方的「反向链接」小按钮点开看哪些笔记链接到这里；粘贴或拖入图片自动上传到「附件」。停止输入 0.8 秒自动保存，别处改了同一篇会自动合并，改到同一处另存冲突副本；菜单里可以看历史版本并恢复。`[[笔记#标题]]` / `[[笔记#^段落ID]]` 跳到那一节 / 那一段（`[[笔记#` 补全标题，`[[笔记#^` 补全段落并自动加 ID），改标题时其他笔记里的链接自动更新；整行的 `![[笔记]]` / `![[笔记#标题]]` / `![[笔记#^段落ID]]` 嵌入显示那篇 / 那一节 / 那一段（原笔记改了自动更新，最多嵌套两层）；编辑器里渲染提示框 `> [!note]`（`[!tip]-` 可折叠）、`$公式$` / `$$公式块$$`（KaTeX）、Mermaid 图、`==高亮==`、`[^脚注]`（悬停看内容）、`%%注释%%`（不在编辑时隐藏），代码块按语言高亮；右侧大纲（点击跳转、当前章节高亮）；⌘O 快速切换（按名字、路径、别名模糊查找，Shift+Enter 新建），⌘P 命令面板。笔记开头的属性显示成表单（文字、列表、数字、勾选、日期，可以改类型；不支持的写法点「</>」直接改 YAML）；表格里以 `=` 开头的单元格是公式（`=SUM(B2:B5)`、`=B2*C2`、`=IF(…)` 等，表头算第 1 行），显示计算结果，鼠标停留看公式；侧栏「标签」按层级浏览标签（`项目/甲` 分层），搜索框输入 `tag:标签` 或 `#标签` 筛选，点正文里的 #标签 直接看；侧栏日历按钮打开今天的日记（按「日记」模板新建），新建笔记时可以选模板，⌘P →「插入模板」在光标处插入（模板的属性合并进当前笔记），第一次使用时自动放进日记、待办、会议记录、人、组织、项目、文档、博客、读书笔记、回顾、视图 11 个模板（在「模板」文件夹，可以随意改；用户没改过的旧默认模板会自动换成新版）。**今日手帐**：每天的日记就是手帐（日程、今日要事、到期待办、随手记），侧栏日历按钮打开；侧栏的笔形按钮或 ⌘⇧J「记一笔」，带上时间记进「随手记」，在助理那里说「记一下…」也一样。鼠标移到一条随手记上，可以「转成页面」「并入…」已有页面或「写成博客」，交给右边的助理去做（改动前会请你确认，原条目后面留下 → [[链接]]）；晚上点「整理今天」，助理把今天的随手记按 转成页面 / 并入 / 写成博客 / 改成待办 / 留着 分好，确认后再动手。**页面类型**：属性 `type` 决定一篇是什么（内置 手帐、会议、邮件〔记录〕，人、组织、项目〔实体〕，文档、博客〔作品：文档是方案、报告这类正式的，博客是随笔、心得、读书笔记这类散记；以前写的 `type: 文章` 按文档处理〕，视图、回顾〔视图〕；日记文件夹里没写 type 的按手帐）；模板就是类型的定义，模板属性里写 `大类`、`助理`（给助理的规矩）、`快捷指令`（列表）、`输出`（回答 / 写进这篇 / 新建笔记），新建笔记时这些不带过去；加一个带 `type` 的模板就多一种类型。助理侧栏按类型显示快捷指令、默认的结果去向，助理也知道这类页面的规矩。笔记里写 ` ```pages ` 页面查询块按类型、文件夹、标签、链接、属性、日期列出页面（`type: 会议`、`links: this`、`where: 状态 = 草稿`、`from: this.从`、`days: 30`、`view: timeline|cards|table`、`fields: 状态, 来源`），实体页靠它汇聚提到自己的记录，回顾和视图页也靠它；助理会读到查询结果；⌘P →「笔记设置」改模板文件夹、日记文件夹和文件名格式。待办和 Obsidian Tasks 写法一样：`- [ ] 交报价单 📅 2026-12-10`，日期显示成「明天」「12月10日 周四」这样的小标签（过期标红），点标签弹出日期选择；在待办后面输入 `@明天`、`@周五`、`@下周一`、`@12-20`、`@计划明天`、`@高`、`@每周` 补全到期日、计划日、优先级和重复（工具栏日历按钮给当前行加到期日）；勾选时自动记完成日期，带 `🔁 every week` 的会在上面生成下一次。侧栏「待办」按 已过期 / 今天 / 明天 / 7 天内 / 以后 / 无日期 汇总全部笔记的待办，可以直接勾选、改日期、点击跳到原文；笔记里写 ` ```tasks ` 查询块（如 `not done` / `due on or before today`）显示查询结果，日记模板里自带一个。笔记里写 ` ```calendar ` 日程块（`today`、`this week`、`2026-12-10`、`calendar includes 工作` 等）显示那段时间的日程，点一条打开日历页的那一天；日记模板里自带一个（显示那天的日程，没改过的旧日记模板会自动加上）。有到期日、没完成的待办也显示在「日历」页的「全天」一栏，可以直接勾掉，点文字打开所在笔记。AI 编辑：选中文字按 ⌘J（或点工具栏的 ✨、⌘P →「AI 编辑」），输入指令（「改成正式语气」「变成表格」「把第 2 行第 3 列改成 50」「把甲方都换成客户」）；没选文字时作用在光标处（「插入一个预算表」「续写一段」），也可以单独一行写 `@ai 指令` 回车。改动按行显示（红删绿加），接受后写进笔记（⌘Z 撤销），也可以调整指令重来。右上角「助理」（⌘L）打开右侧的助理侧栏：自动带上这篇笔记（和选中的文字），可以问这篇、让它写进这篇（每次修改前确认）或存成新笔记；回答可以一键插到光标处；在这里开始的对话关联到这篇，下次打开接着聊，也出现在左边的对话列表里（带笔记图标，对话页右上角可以回到这篇）。对话里每条回答下面有「存为笔记」（新建或追加到已有笔记），对话菜单里可以把整段对话存为笔记。接口见 `PROTOCOL.md`「笔记库」。
- **日历**：侧边栏「日历」。在「设置 → 日历」（日历页右上角齿轮也能进）连接 iCloud（Apple ID + App 专用密码）、飞书（飞书「设置 → 日历 → CalDAV 同步」里给的地址和账号）、其他 CalDAV 服务器、Google 日历（「+ Google」跳到 Google 授权，可以顺便勾上同一个账号的 Gmail；需要服务器配置 `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`，见上面的部署步骤）。周视图 / 日视图（手机默认日视图），点空白处新建，点事件看详情、参与者，可以编辑、删除；重复事件可以只改 / 只删这一次，或者删整个系列（整个系列改时间请在原来的日历 App 里改）；别人发来的邀请只能接受 / 待定 / 拒绝；Google 上自己组织的会议可以选是否通知参与者。设置里每个日历可以单独「显示」「算忙」；「助理写入的日历」默认主日历，「允许助理写日历」可以关掉；工作日、工作时间、午休、会议前后间隔决定助理找空档的范围；下面有最近的修改记录。助理可以查日程、忙闲和空档；新建、修改、删除每次都要你确认，而且只能改它自己建的事件。飞书 CalDAV 的写入还没有用真实账号验证过。接口见 `PROTOCOL.md`「日历聚合」。
- **Markdown**：GFM（表格、任务列表、删除线）、KaTeX 公式（`$…$`、`$$…$$`、`\(…\)`、`\[…\]`，金额里的 `$` 不会误判）、Shiki 代码高亮（按需加载语言，浅色 / 深色）。不渲染原始 HTML。
- **字体**：Noto Sans / Noto Serif，中文用 Noto Sans SC / Noto Serif SC（自托管、按 unicode-range 分片，只下载用到的字）。回复正文可选衬线或无衬线，主题可选浅色 / 深色 / 跟随系统。
- **其他页面**：记忆（核心资料、待确认、搜索、知识库、修改记录与撤销）、定时任务（新建 / 编辑 / 立即运行）、运行统计（用量、首字延迟、缓存命中、每次运行的步骤明细）、设置。
- **邮件待办**：在「设置 → 邮件」连接 Gmail（服务器配置了 Google 应用时直接用 Google 账号授权，只申请只读的「查看邮件」权限，Google Workspace 账号也行，可以顺便连同一个账号的日历；也可以用应用专用密码走 IMAP，要先开两步验证）、QQ / 163 / 126 邮箱（授权码）、腾讯企业邮、阿里企业邮、飞书邮箱或其他 IMAP 邮箱（Outlook / Microsoft 365 已不支持密码登录 IMAP，暂时连不了）。服务器每 10 分钟只读检查收件箱，客户报价要求、项目需求、该回复的外部邮件、账单、安全事件等变成「邮件/邮件待办」里的待办（带到期日和优先级），每条链到一篇详情笔记：摘要、建议操作、建议回复（点链接在 Gmail 或邮件 App 里打开回复草稿）、原邮件链接（Gmail）和原文。群发、通知、推广不交给模型；「补充说明」告诉模型你的业务和哪些邮件重要；可以设每天最多分析多少封、关掉自动检查、立即检查，下面是最近处理的邮件和原因。回复了对方之后（服务器看「已发送」），对应的待办自动勾掉；安全事件和高优先级的邮件推送到手机。也可以直接问助理「上个月张三发的合同邮件说了什么」：先查处理记录，查不到再去邮箱里搜（只读）。iPhone 上在「设置 → 邮件」（云端模式）也能管理。接口见 `PROTOCOL.md`「邮件待办」。
- **会议笔记**：笔记侧栏「日程」列出今天、明天和之后 7 天的日程（来自上面连接的日历），点「记笔记」新建这场会议的笔记（在「会议」文件夹，属性里有时间、参会人、转写稿链接；同一场只建一次），也可以「临时会议」，或在任何笔记里 ⌘P →「开始会议记录」。会议笔记上方的录音条：「开始录音」→「只录麦克风」（现场开会，或会议声音外放），或「麦克风 + 会议声音」（网页版的 Google Meet、Teams、飞书等：共享会议所在的标签页并勾选「分享标签页音频」，转写稿里分「我」和「对方」；Mac 上的 Chrome 只能分享标签页的声音，桌面版会议软件请只录麦克风）。录音每 30 秒一段上传、在服务器上转写，按时间写进「会议/转写」里的转写稿（静音段不上传，断网时先留在页面里，恢复后补传，关页面前会提醒）；会后可以「导入转写」（飞书妙记、腾讯会议、Zoom、Teams 导出的 txt / docx / vtt / srt，或直接粘贴）。「整理笔记」把你记的要点和转写稿合成纪要：你写的每一条都保留并补充细节，漏记的决定、数字、分工也会补上，待办写成待办（会上说了日期才带 📅），句末的时间点可以点开转写稿对应的段落，原来的笔记收在末尾折叠的「我的原始记录」里；预览差异后接受才写进笔记，可以重复整理。日历事件详情里也有「会议笔记 / 转写稿」链接或「记笔记」。⌘P →「笔记设置」里可以改会议文件夹和录音保留时间（转写完就删 / 7 天 / 30 天 / 永久）。接口见 `PROTOCOL.md`「会议笔记」。
- **设备工具**：日历、提醒事项等只能在设备上做的操作，服务器选定一台设备执行，网页上会显示「需要在『某某设备』上完成」（服务端照常推送，打开那台设备上的 App 即继续），也可以选择跳过；剪贴板、打开链接、定位可以选择在当前设备执行。
- **设置**：账号与已登录的设备；模型服务商（预设与 iOS 相同）、外部服务（按类别，选当前使用的）、自定义工具、MCP、助理设置（系统提示词、内置工具开关、记忆选项等）都能直接编辑，改动立即同步到其他设备。
- **安全**：会话放在 HttpOnly cookie 里，脚本读不到；页面带严格的 CSP（只允许本域脚本），`/api/blobs` 的文件一律作为下载返回。

WebSocket 连接时网页带 `?client=web`，服务端据此区分：只有网页在线时，需要手机执行的工具仍然会推送到手机。

## 开发与测试

```bash
npm run dev                       # Vite 开发服务器：网页热更新，Worker（含 Durable Object、R2）在 workerd 里一起运行
npm run build                     # 构建网页和 Worker 到 dist/
npm run typecheck                 # 类型检查（服务端 + 网页）
npm test                          # 单元测试：文件生成、工具、记忆、配置合并
node test/e2e.mjs                 # 端到端：启动开发服务器 + 模拟模型服务，跑完整流程
node test/auth-e2e.mjs            # 端到端：模拟 Logto（ES384 签名的 ID Token），测网页 / iOS 登录、跨站防护、用户隔离、配置同步、吊销设备
```

本地 `wrangler dev` 默认不启动容器（`wrangler.jsonc` 里 `dev.enable_containers: false`，不需要 Docker），这时 `run_python` 会返回「容器未启用」。要在本地试沙箱：启动 Docker 后运行 `npx wrangler dev --enable-containers`（第一次会构建镜像）。`test/sandbox.test.ts` 用假的沙箱测试工具逻辑，不需要 Docker。

端到端测试覆盖：流式回复、记忆提取与召回、手机端工具往返、生成 Word 并下载、PDF 转交手机、服务端工具确认（拒绝 / 通过）、取消、断线续传、删除对话、记忆接口、读网页后的注入防护、上下文压缩、服务重启后恢复任务、请求前缀不变（缓存）、插话、读网页防外泄与记忆待确认、运行记录与统计、定时任务（接口、立即运行、到点自动运行、模型工具）、删除对话时清理 R2。

## 限制

- 单个用户的所有任务在同一个 Durable Object 里运行（内存约 128 MB）。附件内容在任务期间缓存在内存里，超大的附件会占用较多内存。
- 生成 PDF 需要手机在线（服务端没有排版引擎）；本机网页提取遇到 PDF 链接也会转交手机。
- 高德 / Google 地图在服务端执行；用 Apple 地图时由手机执行。
