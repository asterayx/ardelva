# Ardelva 云端 Agent（Cloudflare Workers）

App 开启「云端模式」后，agent 循环跑在这里：手机锁屏、切后台、断网都不影响任务，完成后推送通知。日历、提醒事项、定位、剪贴板这些只能在手机上做的操作，会转交给手机执行。

同一个 Worker 还提供**网页版**（`web/`，Vite + React）：打开 Worker 的地址、输入访问令牌即可在浏览器里对话，功能见下文「网页版」。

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
- **可观测性**：每次运行记录 token（含缓存命中）、首字延迟、模型与工具耗时、每步工具调用；`/api/runs`、`/api/stats` 查看。
- **存储清理**：删除对话时一并删除 R2 里的附件和生成的文件。
- **其他**：模型请求在 429 / 5xx 时指数退避重试；Anthropic 官方 API 自动开启提示词缓存；同一步里的多个服务端工具并行执行。

代码：

| 文件 | 内容 |
|---|---|
| `src/index.ts` | 入口、令牌鉴权 |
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

# 访问令牌：{"令牌": "用户ID"}，可以给家人各配一个
npx wrangler secret put AUTH_TOKENS        # 例如 {"一串足够长的随机字符串":"me"}
# 加密保存 API Key 的主密钥（任意长随机字符串，设置后不要改，否则已保存的 Key 无法解密）
npx wrangler secret put MASTER_KEY

# 可选：推送通知（Apple 开发者后台创建 APNs Key，.p8 文件内容整段粘贴）
npx wrangler secret put APNS_KEY
npx wrangler secret put APNS_KEY_ID
npx wrangler secret put APNS_TEAM_ID
npx wrangler secret put APNS_TOPIC         # 即 App 的 Bundle ID：com.ardelva.app

npm run deploy                     # = vite build（网页 + Worker）&& wrangler deploy
```

生成随机令牌：`openssl rand -base64 32`。

部署后在 App 的 设置 > 云端 Agent 里填 Worker 地址（例如 `https://ardelva-agent.<账号>.workers.dev`）和令牌，打开「云端模式」。App 会自动把服务商、外部服务、自定义工具、MCP 配置和对应的 API Key 同步上来。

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

## 网页版

`web/` 是网页客户端，构建后作为 Workers 静态资源和 Agent 放在同一个 Worker 里：同一个域名、同一份 wrangler 配置、一次部署，没有跨域问题。部署后直接打开 `https://ardelva-agent.<账号>.workers.dev`，输入访问令牌即可。

- **对话**：流式输出、思考过程、工具调用（点开看结果）、生成文件下载、任务进行中插话、停止；需要确认的操作在网页上直接允许 / 拒绝。
- **附件**：图片（过大的缩到 2048）、PDF（pdf.js 提取文字，几乎没有文字的页渲染成图片）、Word / Excel / PowerPoint（浏览器里转成 Markdown）、各种文本和代码文件。支持拖放和粘贴。
- **Markdown**：GFM（表格、任务列表、删除线）、KaTeX 公式（`$…$`、`$$…$$`、`\(…\)`、`\[…\]`，金额里的 `$` 不会误判）、Shiki 代码高亮（按需加载语言，浅色 / 深色）。不渲染原始 HTML。
- **字体**：Noto Sans / Noto Serif，中文用 Noto Sans SC / Noto Serif SC（自托管、按 unicode-range 分片，只下载用到的字）。回复正文可选衬线或无衬线，主题可选浅色 / 深色 / 跟随系统。
- **其他页面**：记忆（核心资料、待确认、搜索、知识库、修改记录与撤销）、定时任务（新建 / 编辑 / 立即运行）、运行统计（用量、首字延迟、缓存命中、每次运行的步骤明细）、设置。
- **手机端工具**：日历、提醒事项等只有手机能做的操作，网页上会显示「需要在手机上完成」（服务端照常推送到手机，打开 App 即继续），也可以选择跳过；剪贴板、打开链接、定位可以选择在当前设备执行。
- **配置**：模型服务、密钥、工具和 MCP 以 iPhone 为准（App 会把它们同步上来并覆盖服务端），网页只显示概况，不修改。
- **安全**：令牌存在浏览器 localStorage；页面带严格的 CSP（只允许本域脚本），`/api/blobs` 的文件一律作为下载返回。

WebSocket 连接时网页带 `?client=web`，服务端据此区分：只有网页在线时，需要手机执行的工具仍然会推送到手机。

## 开发与测试

```bash
npm run dev                       # Vite 开发服务器：网页热更新，Worker（含 Durable Object、R2）在 workerd 里一起运行
npm run build                     # 构建网页和 Worker 到 dist/
npm run typecheck                 # 类型检查（服务端 + 网页）
npx tsx --test test/*.test.ts     # 单元测试：文件生成、工具、记忆
node test/e2e.mjs                 # 端到端：启动 wrangler dev + 模拟模型服务，跑完整流程
```

本地 `wrangler dev` 默认不启动容器（`wrangler.jsonc` 里 `dev.enable_containers: false`，不需要 Docker），这时 `run_python` 会返回「容器未启用」。要在本地试沙箱：启动 Docker 后运行 `npx wrangler dev --enable-containers`（第一次会构建镜像）。`test/sandbox.test.ts` 用假的沙箱测试工具逻辑，不需要 Docker。

端到端测试覆盖：流式回复、记忆提取与召回、手机端工具往返、生成 Word 并下载、PDF 转交手机、服务端工具确认（拒绝 / 通过）、取消、断线续传、删除对话、记忆接口、读网页后的注入防护、上下文压缩、服务重启后恢复任务、请求前缀不变（缓存）、插话、读网页防外泄与记忆待确认、运行记录与统计、定时任务（接口、立即运行、到点自动运行、模型工具）、删除对话时清理 R2。

## 限制

- 单个用户的所有任务在同一个 Durable Object 里运行（内存约 128 MB）。附件内容在任务期间缓存在内存里，超大的附件会占用较多内存。
- 生成 PDF 需要手机在线（服务端没有排版引擎）；本机网页提取遇到 PDF 链接也会转交手机。
- 高德 / Google 地图在服务端执行；用 Apple 地图时由手机执行。
