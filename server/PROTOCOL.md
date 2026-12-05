# Ardelva 云端 Agent 协议

iOS App（云端模式）、网页版与 Cloudflare Worker 之间的接口。服务端为每个用户（账号）分配一个 Durable Object，所有数据（配置、密钥、对话、记忆、运行状态）都存在它的 SQLite 里，生成的文件和附件存在 R2。

## 通用约定

- 地址：`https://<worker>/api/...`；WebSocket：`wss://<worker>/api/ws`
- 网页版和接口在同一个 Worker 上：`/api/*` 走下面的接口，其余路径是网页静态资源。
- 鉴权（见下文「账号与登录」）：
  - iOS：`Authorization: Bearer <设备令牌>`，令牌形如 `<用户ID>~<会话ID>~<密钥>`，登录后获得。
  - 网页：HttpOnly cookie `ardelva_session`（内容同上）。用 cookie 的非 GET 请求必须带 `x-ardelva: 1` 头；WebSocket 握手的 Origin 必须是 Worker 本身。
  - 旧版访问令牌：`AUTH_TOKENS`（`{"令牌": "用户ID"}`）里的令牌仍然可以用 Bearer 或 WebSocket 的 `?token=` 发送。
  - 令牌失效时接口返回 401；设备被退出登录时它的 WebSocket 以关闭码 **4001** 断开。
- JSON 字段名与 iOS 端 Codable 模型一致（camelCase）。**所有时间都是毫秒时间戳（number）**，iOS 端用 `.millisecondsSince1970` 编解码。UUID 用大写字符串。
- 错误：HTTP 4xx/5xx，响应体 `{"error": "说明"}`。

## 数据结构

与 iOS 模型相同，区别如下（完整定义见 `src/types.ts`）：

- `ChatMessage`：`createdAt` 为毫秒；`anthropicContent` 为任意 JSON；`attachments` 用下面的云端附件结构；`files` 里的 `OutputFile` 多一个 `remoteKey`。
- `Attachment`（云端）：`{ id, kind: "image"|"pdf"|"text"|"office", filename, mimeType, summary?, fileKey?, textKey?, imageKeys? }`。`*Key` 是 R2 key，由 `POST /api/attachments` 生成（见下面「附件」）。
  - image：`fileKey` = 原图（JPEG/PNG），可选 `textKey` = OCR 文字
  - pdf：`fileKey` = 原 PDF，`textKey` = 文字层 + OCR，`imageKeys` = 扫描页渲染图
  - office / text：`textKey` = 转换出的 Markdown / 原文，`imageKeys` = 内嵌图片
- `OutputFile`：`{ id, filename, size, remoteKey? }`。有 `remoteKey` 的文件用 `GET /api/blobs/<remoteKey>` 下载。
- `Conversation`：`{ id, title, createdAt, updatedAt }`。
- `RunRecord`（某个对话正在进行的任务）：
  ```json
  { "convId": "...", "state": "running" | "waiting_client" | "waiting_approval",
    "step": 3, "tainted": false, "status": "思考中…",
    "pending": [PendingCall], "updatedAt": 1733300000000 }
  ```
- `PendingCall`（等手机处理的事项）：
  ```json
  { "callId": "call_x", "name": "calendar_create_event", "arguments": "{...JSON 字符串...}",
    "kind": "client_tool" | "approval",
    "confirm": true,          // 仅 client_tool：执行前需要用户确认
    "detail": "给用户看的说明（approval 时是格式化后的参数）" }
  ```
  - `client_tool`：手机执行这个工具（`confirm` 为 true 时先弹确认框，用户拒绝就回传 `isError: true` 的「用户拒绝了这次操作。」），然后 `POST tool-results`。
  - `approval`：服务端工具需要用户确认，手机弹框后 `POST approvals`。

## 账号与登录

Worker 是唯一的 OIDC 客户端（Logto「传统网页应用」，client secret 只在服务端），浏览器和 App 不接触 IdP 的令牌。

- `GET /api/health`（无需鉴权）→ `{ "ok": true, "login": "oidc" | "token" }`：服务端是否配置了账号登录。
- `GET /auth/login?return=/路径`：网页登录。跳到 IdP，回到 `/auth/callback` 后设置会话 cookie，再跳回 `return`（只接受本站路径）。可加 `prompt=login` 强制重新输入账号。
- `GET /auth/login?client=ios&challenge=<S256(verifier)，base64url 43 位>&device=<设备名>`：iOS 登录。完成后跳到 `ardelva://auth?code=<一次性兑换码>`。
- `POST /auth/redeem` `{ "code", "verifier", "name" }` → `{ "token" }`：iOS 用 PKCE verifier 兑换设备令牌。兑换码 5 分钟有效、只能用一次。
- `POST /auth/logout`：作废当前设备的会话（Bearer 或 cookie；cookie 需带 `x-ardelva: 1`），并清除 cookie。
- `GET /api/me` → `{ "userId", "sessionId", "email", "name" }`（旧版令牌的 `sessionId` 是 `legacy`）
- `GET /api/sessions` → `[{ "id", "platform": "web"|"ios", "name", "created", "lastSeen", "timeZone", "tools": ["工具名"], "current": bool }]`
- `DELETE /api/sessions/:id`：让某台设备退出登录（令牌立即失效、WebSocket 以 4001 断开、它的推送注册一并删除）。

用户 ID 为 `lt-<IdP 的 sub>`；`USER_ALIASES`（`{"<sub>": "<用户ID>"}`）可以把账号映射到已有的用户 ID。

## 配置与密钥

配置属于账号，以服务端为准。结构 = iOS `AppStore` 持久化内容中的 `providers, selectedProviderID, settings, services, activeServiceIDs, customTools, mcpServers`。

### `GET /api/config`
`{ "config": UserConfig, "rev": 12, "secretKeys": ["provider.<id>", ...] }`（不返回密钥值；`rev` 每次修改加一）

### `POST /api/config/ops`
各设备只提交改动，按条目合并：
```json
{ "ops": [
    { "op": "put", "coll": "providers", "item": { "id": "<UUID>", ... 完整条目 } },
    { "op": "delete", "coll": "services", "id": "<UUID>" },
    { "op": "move", "coll": "providers", "ids": ["<UUID>", ...] },
    { "op": "select", "providerID": "<UUID>" | null },
    { "op": "active", "category": "search", "serviceID": "<UUID>" | null },
    { "op": "settings", "patch": { "systemPrompt": "...", "maxSteps": 20 } }
  ],
  "secrets": { "provider.<UUID>": "sk-...", "service.<UUID>": "" } }
```
- `coll`：`providers`、`services`、`customTools`、`mcpServers`。`put` 按 id 新增或整条替换；`delete` 同时删除该条目的密钥，并清理当前选择；`move` 按给出的顺序排列，没列出的条目放在后面。
- `settings` 按字段合并（值为 null 表示恢复默认）。`timeZone` 由服务端根据设备上报维护，这里改不了。
- `secrets` 是增量：给出的键覆盖，空字符串表示删除。键名与 iOS 钥匙串一致：`provider.<id>`、`service.<id>`、`tool.<id>`、`mcp.<id>`。密钥只写不读。
- 任何一项无效时整批不生效，返回 400。成功时返回同 `GET /api/config`，并向所有连接广播 `config_changed`。

iOS 的做法：记住上次和服务端一致的配置，本机保存后与之比较得出 ops；收到 `config_changed` 时先提交本机未提交的改动，再整体套用服务端返回的配置。第一次登录到已有配置的账号时以服务端为准，只把本机独有的条目加上去。

### `PUT /api/config`（旧版 App）
`{ "config": UserConfig, "secrets": {...} }` 整体替换配置（时区和设备工具除外），新客户端不要使用。

### 设备工具与时区
手机能执行的工具（`clientTools`）和设备时区不属于账号配置，由每台设备在 WebSocket `hello` 里上报（见下）。服务端把最近 90 天活跃设备的工具合并后提供给模型，调用时转交给手机。
```json
[{ "name": "calendar_create_event", "description": "...", "schema": { JSON Schema },
   "sideEffect": true, "requiresApproval": false }]
```
手机应上报：calendar_*, reminders_*, schedule_notification, clipboard_read/write, open_url, get_current_location, travel_time，以及当前地图服务是 Apple 地图时的 search_places / geocode，还有 `create_file`（服务端遇到 PDF 时转交手机生成；手机只需支持 format=pdf，也可以全部支持）。尊重 `settings.disabledBuiltins`。

## 对话

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/conversations` | `[{ ...Conversation, "preview": "最后一条消息开头", "run": RunRecord\|null }]`，按 updatedAt 倒序 |
| POST | `/api/conversations` | 请求 `{ "id"?: UUID, "title"?: string }`，返回 Conversation。可以由客户端指定 id |
| GET | `/api/conversations/:id` | `{ "conversation": Conversation, "messages": [ChatMessage], "run": RunRecord\|null }` |
| PATCH | `/api/conversations/:id` | `{ "title": "..." }` |
| DELETE | `/api/conversations/:id` | 删除对话（同时取消任务、清除它的知识库片段） |
| POST | `/api/conversations/:id/send` | 发送用户消息并开始任务，见下 |
| POST | `/api/conversations/:id/cancel` | 停止任务 |
| POST | `/api/conversations/:id/tool-results` | 回传手机端工具结果 |
| POST | `/api/conversations/:id/approvals` | 回传确认结果 |

### `POST /api/conversations/:id/send`
```json
{ "message": ChatMessage }   // role 必须是 user；可带 attachments（云端附件结构）
```
对话不存在时自动创建。已有任务在跑时返回 409。响应 `{ "ok": true }`，之后的进展都通过 WebSocket 推送（同时也可以轮询 `GET /api/conversations/:id`）。

### `POST /api/conversations/:id/tool-results`
```json
{ "callId": "call_x", "text": "工具输出", "isError": false,
  "files": [OutputFile]   // 可选：手机生成的文件（没有 remoteKey，只在这台手机上有）
}
```

### `POST /api/conversations/:id/approvals`
`{ "callId": "call_x", "approved": true }`

## 附件

`POST /api/attachments?filename=<文件名>`：请求体是原文件的字节，`Content-Type` 写真实类型（不知道就用 `application/octet-stream`）。服务器解析后返回云端附件结构 `Attachment`，客户端原样放进消息的 `attachments`。**客户端不需要自己提取文字**，所有平台的规则都在服务器上（`src/attach`）：

| 类型 | 判断 | 服务器做什么 |
|---|---|---|
| `office` | .docx .xlsx .pptx | 转 Markdown（`textKey`）；内嵌的 JPEG/PNG/GIF/WebP 图片放进 `imageKeys`（最多 8 张） |
| `pdf` | .pdf | 文字层（`textKey`）；几乎没有文字的页（扫描件）在沙盒里渲染成图片（`imageKeys`，最多 8 张）并 OCR（最多 30 页） |
| `image` | 图片 | JPEG/PNG/GIF/WebP 且不超过 3.75 MB 时原样保存；更大的、或 HEIC 等格式在沙盒里转成长边 1568 的 JPEG，并 OCR（`textKey`） |
| `text` | 其他 | 按 UTF-8 / UTF-16 / GB18030 解码（`textKey`）；二进制文件返回 415 |

所有类型都保存原文件（`fileKey`，给模型看图片和 PDF、给 `run_python` 读取）。上限 30 MB（413）；旧版 Office 格式（.doc .xls .ppt）和 Pages/Numbers/Keynote 返回 415；文件损坏、有密码返回 422。错误体是 `{ "error": "给用户看的说明" }`。

客户端可以先把图片缩小（长边 1568 的 JPEG）再上传，省流量。扫描件要启动沙盒，可能需要几十秒，超时时间设长一些。服务器没有沙盒（私有化部署 `--no-sandbox`）时跳过渲染、OCR 和图片转换，扫描页在文字里注明「无法识别」。

`imageKeys` 的图片类型按 key 的扩展名判断（`.png` `.gif` `.webp`，其余是 JPEG）。

## 文件（R2）

- `PUT /api/blobs/att/<文件名>`：上传附件相关的文件（旧接口：客户端自己解析附件时用，新客户端用 `POST /api/attachments`），请求体是原始字节，`Content-Type` 写真实类型。返回 `{ "key": "u/<用户>/att/<uuid>/<文件名>" }`。
- `GET /api/blobs/<key>`：下载（只能下载自己的 key）。生成的文件 key 形如 `u/<用户>/files/<uuid>/<文件名>`。

## 设备与推送

- `POST /api/devices` `{ "token": "<APNs device token 十六进制>", "environment": "sandbox" | "production" }`
- 推送时机：任务完成、需要手机执行工具或确认，而当时没有 WebSocket 连接。推送内容 `aps.alert` + 自定义字段 `{ "convId": "...", "kind": "done" | "client_call" }`。

## 记忆

`/api/memory/...`，见 `MEMORY_API.md`。另有：
- `GET /api/speech-hints` → `{ "hints": ["词1", ...] }`（自定义热词 + 记忆热词，已去重，最多 100 个）

## WebSocket

网页客户端连接时带 `?client=web`（iOS 不带，按手机处理）。服务端只在没有**手机**连接时才为「需要手机执行的工具」发推送；确认（approval）和任务完成只要有任意客户端在线就不推送。

连接后客户端先发：
```json
{ "type": "hello", "lastSeq": 0, "device": { "tools": [ClientToolSpec], "timeZone": "Asia/Shanghai" } }
```
`device` 可选：这台设备能执行的工具和时区。连接期间工具有变化（比如关掉了某个内置工具）时发 `{ "type": "device", "tools": [...], "timeZone": "..." }`。网页版上报空的工具列表。
`lastSeq` 是客户端处理过的最大事件序号（第一次连接或刚做完全量同步时填 0 或服务端返回的当前序号）。

服务端回复：
```json
{ "type": "hello_ack", "seq": 1234, "runs": [RunRecord], "resync": false }
```
随后补发 `seq > lastSeq` 的已持久化事件。如果客户端落后太多（事件已被清理），`resync` 为 true：客户端应重新拉取 `GET /api/conversations` 和当前打开对话的消息，然后把 `lastSeq` 记为 `hello_ack.seq`。

心跳：客户端每 30 秒发 `{"type":"ping"}`，服务端回 `{"type":"pong"}`。

### 服务端事件

每个事件都有 `type`；持久化事件带递增的 `seq`（客户端据此去重和续传），流式增量 `delta` 不带 `seq`、断线后不补发（断线重连后 `message` 事件会给出完整内容）。

| type | 字段 | 说明 |
|---|---|---|
| `conversation` | `conversation` | 新建或改名 |
| `conversation_deleted` | `convId` | |
| `message` | `convId`, `message` | 新消息或整条替换（按 `message.id` upsert）。助理开始回复时先发一条空的 assistant 消息 |
| `message_deleted` | `convId`, `messageId` | 删除消息（模型请求失败时，撤掉还没有内容的占位回复） |
| `delta` | `convId`, `messageId`, `text`?, `reasoning`? | 流式追加到该消息 |
| `run` | `convId`, `run` (RunRecord 或 null) | 任务状态变化；null 表示任务结束 |
| `client_call` | `convId`, `call` (PendingCall) | 需要手机执行工具或用户确认（也包含在 `run.pending` 里，客户端按 callId 去重） |
| `memory_changed` | | 记忆数据有变化，记忆页面应刷新 |
| `config_changed` | `rev` | 账号配置有变化，重新 `GET /api/config` |
| `error` | `message` | |

### 客户端处理手机端工具的流程

1. 收到 `client_call`（或连接时 `hello_ack.runs[].pending` 里有未处理的调用）。
2. `kind == client_tool`：按 `name` 找到本地工具，用 `arguments` 执行（`confirm` 为 true 先确认）；结果 `POST tool-results`。
3. `kind == approval`：弹确认框，结果 `POST approvals`。
4. 同一个 `callId` 只处理一次（本地记一下已处理的 callId）。

---

# 第二版新增

## 任务进行中插话

任务进行中再 `POST /api/conversations/:id/send` 不再返回 409，而是返回 `{ "ok": true, "queued": true }`。消息先排队（`run.queued` 里能看到），等当前这一步的工具结果到齐、下一次请求模型之前插入对话（届时推送 `message` 事件），模型会看到并据此调整。任务恰好结束时还有排队消息，会接着处理，不需要重新发送。

客户端可以像平时一样先把消息显示出来（同一个 id），收到服务端的 `message` 事件后按 id 合并。

任务被取消或出错结束时，还没插入的排队消息不会丢：服务端把它们照常写进对话（推送 `message` 事件），但不会再触发模型回复。每次模型回复结束时服务端都会推送一条完整的 `message` 事件（流式增量之后）。

## 定时任务

```json
ScheduledTask {
  "id": "UUID", "title": "早间新闻", "prompt": "汇总今天的科技新闻，三条以内",
  "schedule": Schedule, "enabled": true, "notify": true,
  "convId": "UUID",            // 任务专用对话，每次运行的结果都追加在这里
  "createdAt": 0, "nextRunAt": 0 | null, "lastRunAt": 0 | null,
  "lastStatus": "ok" | "error" | "skipped" | null
}
Schedule =
  { "type": "once", "at": 毫秒时间戳 }
| { "type": "daily", "time": "08:00", "weekdays": [1,2,3,4,5] | null }   // 1=周一 … 7=周日，null 为每天
| { "type": "monthly", "day": 1, "time": "09:30" }                        // 当月没有这一天时用最后一天
| { "type": "interval", "minutes": 120 }                                  // 最少 30
```
时间按 `settings.timeZone` 计算。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/tasks` | `ScheduledTask[]` |
| POST | `/api/tasks` | `{ title, prompt, schedule, notify?, enabled? }` → ScheduledTask（同时创建对话「⏰ 标题」） |
| PATCH | `/api/tasks/:id` | 可改 `title, prompt, schedule, notify, enabled` → ScheduledTask |
| DELETE | `/api/tasks/:id` | 删除任务（对话保留） |
| POST | `/api/tasks/:id/run` | 立即运行一次 |

- 到点后服务端以用户身份把 `prompt` 发到任务对话里（消息 `origin: "scheduled"`），完成后按 `notify` 推送结果（无论手机是否在线）。上一次还没跑完时本次跳过，`lastStatus` 记为 `skipped`。
- 模型也可以通过工具 `schedule_task` / `list_scheduled_tasks` / `update_scheduled_task` / `delete_scheduled_task` 管理定时任务（用户说「每天早上 8 点提醒我看新闻」）。
- 任务列表有变化时推送 WebSocket 事件 `{ "type": "tasks_changed" }`。

## 运行记录与统计

```json
RunLog {
  "id": "UUID", "convId": "UUID", "trigger": "user" | "scheduled", "model": "inkling-2-small",
  "startedAt": 0, "endedAt": 0 | null,
  "status": "running" | "ok" | "error" | "cancelled" | "max_steps" | "refused",
  "steps": 3, "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0,
  "firstTokenMs": 820,          // 第一步从发出请求到收到第一个字
  "llmMs": 0, "toolMs": 0, "error": null,
  "stepDetails": [               // 仅 GET /api/runs/:id 返回
    { "index": 1, "startedAt": 0, "firstTokenMs": 0, "durationMs": 0,
      "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "stopReason": "tool_calls",
      "tools": [{ "name": "search_web", "where": "server" | "client", "durationMs": 0, "isError": false }] }
  ]
}
```
- `GET /api/runs?limit=50&convId=…` → `RunLog[]`（不含 stepDetails，最新在前）
- `GET /api/runs/:id` → 含 stepDetails 的 RunLog
- `GET /api/stats?days=7` →
  ```json
  { "days": [{ "date": "2026-12-04", "runs": 0, "ok": 0, "errors": 0, "inputTokens": 0, "outputTokens": 0,
               "cacheReadTokens": 0, "avgFirstTokenMs": 0, "avgDurationMs": 0 }],
    "totals": { "runs": 0, "ok": 0, "errors": 0, "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0,
                "cacheHitRate": 0.0, "avgFirstTokenMs": 0, "avgDurationMs": 0, "toolCalls": 0, "toolErrors": 0 },
    "topTools": [{ "name": "search_web", "count": 0, "errors": 0, "avgMs": 0 }] }
  ```
  `cacheHitRate` = cacheReadTokens / inputTokens（服务商返回缓存命中数时才有意义；vLLM 需开启 `--enable-prefix-caching` 并在用量里返回 cached_tokens）。

## 外部 API 调用统计

服务器（Durable Object 里）发出的每一次外部 HTTP 请求都会记一条：模型服务商、向量 / 重排、搜索、网页提取、地图、MCP、自定义工具、`http_request`、推送等。保留 30 天。手机上直接调用的服务（本机模式、语音识别、朗读）不在其中。

- `GET /api/api-calls/summary?days=7`（1–30）→ 按 kind + service + model + note 汇总，次数多的在前：
  ```json
  [{ "kind": "llm", "service": "Inkling 2 Small", "model": "inkling-2-small", "note": "对话",
     "calls": 31, "errors": 0, "avgMs": 1840, "p95Ms": 4200, "avgTtfbMs": 610,
     "bytesIn": 120394, "bytesOut": 88310, "inputTokens": 52000, "outputTokens": 3100, "cacheReadTokens": 40000,
     "lastAt": 1764800000000 }]
  ```
- `GET /api/api-calls?kind=&service=&errors=1&limit=100&since=` → 最近的调用（最新在前）：
  ```json
  [{ "ts": 1764800000000, "kind": "search", "service": "Tavily", "model": null, "method": "POST",
     "host": "api.tavily.com", "path": "/search", "status": 200, "ok": true, "ttfbMs": 420, "durationMs": 455,
     "bytesIn": 8123, "bytesOut": 96, "error": null, "inputTokens": null, "outputTokens": null,
     "cacheReadTokens": null, "note": "search_web" }]
  ```
  `kind`：`llm` `embedding` `rerank` `speech` `search` `extract` `maps` `mcp` `custom` `http` `push` `auth` `sandbox` `other`。

`sandbox` 是每次 `run_python`（`path` 为 `/run_python`）或附件处理（`/attachment`）：service 为「Cloudflare 沙盒」，note 为「冷启动」或「热启动」（容器原本是否在运行），`ttfbMs` 是容器准备好（含冷启动）的时间，`durationMs` 是整次调用（含复制附件、运行、取回文件），`bytesOut` 是复制进去的附件，`bytesIn` 是取回的生成文件；`status` 200 成功、500 Python 出错（`error` 里是退出码和最后一行 stderr）、504 超时、499 被取消、0 容器启动失败。`status` 为 0 表示网络错误或超时。`note` 是用途：模型调用为「对话」「辅助」（标题、记忆整理等），工具里发出的请求为工具名。路径不含查询参数，不记录请求头和请求体。

### 代码沙盒的次数和时长

`GET /api/sandbox-stats?days=7`（1–30）→ 按用户本地日期统计沙盒的使用（`run_python` 和附件处理）：

```json
{ "runs": 12, "errors": 1, "coldStarts": 3, "totalMs": 84210, "avgMs": 7018, "maxMs": 21500, "avgColdStartMs": 4200,
  "days": [{ "date": "2026-12-04", "runs": 5, "totalMs": 30120 }],
  "recent": [{ "ts": 1764800000000, "durationMs": 6400, "prepMs": 120, "cold": false, "ok": true, "status": 200, "error": null, "purpose": "run_python" }] }
```

`purpose` 是 `run_python` 或 `attachment`。每次时长从准备容器算到取回生成文件；累计时长是它们相加。Cloudflare 按容器在线时间计费（最后一次运行后还会空闲保留约 10 分钟），所以计费时长更长。`recent` 最多 50 条。

## 搜索结果格式

`search_web` 的结果每条是 Markdown 链接 `1. [标题](URL)` 加摘要；系统提示要求模型引用来源时照抄这些链接。客户端显示工具结果时把 Markdown 链接和裸网址渲染成可点的链接。

## 删除对话

删除对话时，服务端会一并删除这个对话里的附件和生成的文件（R2）。

## 请求结构（前缀缓存）

- 系统提示只包含不常变化的内容：固定说明、时区、核心资料、用户的额外指令，以及（压缩后才变化的）对话摘要。
- 每一轮开始时，服务端把「当前本地时间 + 本轮召回的记忆和资料」写进触发这一轮的用户消息的 `contextBlock` 字段，发给模型时放在 `<context>…</context>` 里、用户原话前面。之后的请求原样发送，所以同一对话的每次请求都是上一次请求加上新内容，模型服务的前缀缓存可以命中。
- 插话的消息 `contextBlock` 是一句说明（"用户在你执行任务的过程中追加了这条消息"）；定时任务的消息会注明"用户此刻可能不在手机前"。
- 客户端显示消息时忽略 `contextBlock`。

## 防注入补充

- 一轮里读过外部内容后，`fetch_webpage` 访问的网址如果带有长参数 / 长编码串，或者是对话里（用户消息、搜索结果）没出现过的网站并且带参数，需要用户确认（`client_call` 的 `kind: "approval"`，`detail` 里说明原因）。这是为了防止网页里的指令让模型把对话内容拼进网址发出去。
- 读过外部内容的一轮，自动提取的记忆一律进入待确认列表（`GET /api/memory` 的 `pending`），并在对话里加一条提示。
