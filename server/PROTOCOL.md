# Ardelva 云端 Agent 协议

iOS App、网页版与 Cloudflare Worker 之间的接口。服务端为每个用户（账号）分配一个 Durable Object，所有数据（配置、密钥、对话、记忆、运行状态）都存在它的 SQLite 里，生成的文件和附件存在 R2。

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
  - 笔记的「写到这里」请求成功时，完整的助理回答带 `noteEditFor`，值为对应的用户消息 id。客户端只在原选区仍有效时写回该条回答。
  - 最新消息是 `isNote: true`、`noteKind: "max_steps"` 且没有运行中的任务时，显示「继续」，点击后在同一对话发送「继续」。
  - 建表成功的工具消息带 `createdTable: { id, name }`，在折叠的工具详情外显示链接，打开 `/tables/<id>`。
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
  { "callId": "call_x", "name": "reminders_create", "arguments": "{...JSON 字符串...}",
    "kind": "client_tool" | "approval",
    "confirm": true,          // 仅 client_tool：执行前需要用户确认
    "detail": "给用户看的说明（approval 时是格式化后的参数）" }
  ```
  - `client_tool`：手机执行这个工具（`confirm` 为 true 时先弹确认框，用户拒绝就回传 `isError: true` 的「用户拒绝了这次操作。」），然后 `POST tool-results`。
  - `approval`：服务端工具需要用户确认，弹框后 `POST approvals`。`deviceId` 是发出这轮消息的设备（它在线时）：只有这台设备弹框、发系统通知，别的设备只在对话里显示确认卡片（也可以在那里处理）；`deviceId` 为空时哪台设备都弹。这台设备在等待确认时断开（没有别的连接了），服务器把 `deviceId` 清空并重新发 `run` 和 `client_call`，在线的设备接手。

## 账号与登录

Worker 是唯一的 OIDC 客户端（Logto「传统网页应用」，client secret 只在服务端），浏览器和 App 不接触 IdP 的令牌。

- `GET /api/preview`（无需鉴权）：网页预览的外壳页。网页把它放进沙箱 iframe，收到 `{type:"ardelva-preview-ready"}` 后 postMessage `{type:"ardelva-preview", html}`，外壳页 document.write 显示（写入前把读不了的 localStorage / sessionStorage 换成内存版本，沙盒里的页面读它们会报错）；消息里带 `snapshot: true` 时外壳页加载 `/vendor/html-to-image.js`，加载后等页面和画布连续两次不再变化（最多约 9 秒，动画、CDN 上的图表库画完）再截图，回 `{type:"ardelva-snapshot", png}`（data URL）或 `{type:"ardelva-snapshot", error}`。交互预览首次发送 HTML 时可附带专用 MessagePort，用户点击触发的 PNG 下载经该通道传递 `{blob, filename}`，由宿主页验证 PNG 后保存。截图模式不提供下载通道。响应头 `Content-Security-Policy: sandbox allow-scripts …; default-src * data: blob: 'unsafe-inline' 'unsafe-eval'`：脚本和外部资源能用，但页面是空白来源，读不到本站数据。
- `GET /api/health`（无需鉴权）→ `{ "ok": true, "login": "oidc" | "token" }`：服务端是否配置了账号登录。
- `GET /auth/login?return=/路径`：网页登录。跳到 IdP，回到 `/auth/callback` 后设置会话 cookie，再跳回 `return`（只接受本站路径）。可加 `prompt=login` 强制重新输入账号。
- `GET /auth/login?client=ios|mac|windows|android&challenge=<S256(verifier)，base64url 43 位>&device=<设备名>`：App 登录（iOS、Mac 录音助手、Windows 版、Android 版）。完成后跳到 `ardelva://auth?code=<一次性兑换码>`。
- `POST /auth/redeem` `{ "code", "verifier", "name", "platform"? }` → `{ "token" }`：App 用 PKCE verifier 兑换设备令牌（`platform` 是 `ios`（默认）、`mac`、`windows` 或 `android`，设备列表里据此显示图标）。兑换码 5 分钟有效、只能用一次。
- `POST /auth/logout`：作废当前设备的会话（Bearer 或 cookie；cookie 需带 `x-ardelva: 1`），并清除 cookie。
- `GET /api/me` → `{ "userId", "sessionId", "email", "name" }`（旧版令牌的 `sessionId` 是 `legacy`）
- `GET /api/sessions` → `[{ "id", "platform": "web"|"ios"|"mac"|"windows"|"android", "name", "created", "lastSeen", "timeZone", "tools": ["工具名"], "current": bool }]`
- `DELETE /api/sessions/:id`：让某台设备退出登录（令牌立即失效、WebSocket 以 4001 断开、它的推送注册一并删除）。

### App 壳与网页的桥接（Windows 版、Android 版）

Windows 版（`Windows/`，Tauri 2）和 Android 版（`Android/`，Capacitor）都直接加载用户设置的服务器上的网页版，桥接接口只有这几样，改动时几边一起改：

- 壳在每个页面加载前注入 `window.ardelvaShell = { platform: "windows" | "android", version, systemAudio? }`（Windows 壳附带 `systemAudio: true`）；网页用 `web/lib/shell.ts` 判断是否在壳里及能力支持。
- 壳向网页派发的自定义事件（均在 `web/lib/shell.ts` 模块加载时缓冲或监听，避免挂起前丢事件）：
  - `ardelva-shell-open`（`detail` 为站内路径）：点击通知后在 SPA 内跳转。
  - `ardelva-shell-auth-error`（`detail` 为错误信息）：OIDC 兑换登录失败时由登录页错误区或 Toast 展示，替代原生 `alert()`。
  - `ardelva-shell-call-decline`（`detail` 为 `meetingId`）：Android / Windows 来电通知点「拒绝」时同步拒接并停铃。
  - `ardelva-ime`（`detail: { height }`，Android）：系统软键盘 IME Insets 高度变化（CSS dp），供移动端底栏与 `--keyboard-height` 适配。
  - `ardelva-shell-action`（`detail: "quit" | "change_server"`，Windows）：通话或会议录音期间托盘触发「退出」「更换服务器」时由网页弹二次确认框。
  - `ardelva-shell-audio` / `ardelva-shell-audio-ended`（Windows）：原生 WASAPI Loopback 采集期间每 100 ms 推送 16 kHz 单声道 16-bit LE PCM（Base64）到会议录音的 `others` 轨；音频输出设备持续不可用时派发结束事件。
  - `window.__ardelvaHandleBack()`（Android 返回键 / 侧滑手势调用）：网页按优先级关闭最顶层 `escStack` 浮层 → 收起全屏 Huddle → 关闭主菜单 / 文件树抽屉，消费返回 `true`，否则交回壳执行后退或退后台。
- 只有服务器那个源的页面能调用壳的命令。Windows 用 `window.__TAURI_INTERNALS__.invoke(cmd, args)`；Android 用 `window.Capacitor.Plugins.ArdelvaShell.invoke({ cmd, args })`，结果在返回值的 `value` 里（插件检查 WebView 当前页面的源）。命令列表：
  - `shell_login({ returnTo })`：网页的「登录 / 注册」在壳里改为调用它，壳用系统浏览器（Android 是 Custom Tab）走上面的 `client=windows|android` 登录，收到 `ardelva://auth` 后兑换设备令牌，核对当前页面与服务器同源后，用 Bearer 和 `x-ardelva-browser: 1` 请求 `GET /api/me`。成功设置 HttpOnly 会话后清除旧令牌并跳到 `returnTo`。
  - `shell_notify({ title, body, path })`：系统通知。网页在窗口不在前台时调用（任务完成、需要确认的 `client_call`）；点通知时壳显示窗口，并在页面上派发 `ardelva-shell-open` 事件（`detail` 是站内路径，如 `/c/<对话 id>`），网页跳过去。
  - `shell_device_tool({ name, arguments })` → 结果文字：执行设备工具。壳里的网页在 `hello` 里上报 `schedule_notification`、`clipboard_read`、`clipboard_write`、`open_url`（按账号的 `disabledBuiltins` 去掉关掉的，配置变了发 `device`）；`client_call` 的 `deviceId` 是自己（`hello_ack.sessionId`）且不需要确认时自动执行并 `POST tool-results`，需要确认的在对话卡片上点「在此设备执行」。
  - `shell_save_file({ filename, mime, base64 })` → 保存后的文件名（Android）：将网页导出的 Blob（PDF、Office、CSV、轻应用成果等）保存到手机 `Downloads/Ardelva` 并弹出可点击打开的系统通知。
  - `shell_print({ title })`（Android）：拉起系统 `PrintManager`（支持「另存为 PDF」），替代 Android WebView 不响应的 `window.print()`。
  - `shell_share({ title, text, url })`（Android）：拉起系统分享面板（`Intent.ACTION_SEND`），替代 Android WebView 缺失的 `navigator.share`。
  - `shell_recording({ active, title })`（Android）：会议录音开始/结束时启停 `FOREGROUND_SERVICE_MICROPHONE` 前台服务，防止锁屏或切后台时麦克风采集被系统中断。
  - `shell_system_audio({ active })`（Windows）：会议录音启停原生 WASAPI Loopback 系统音频直采（无需屏幕共享弹窗），实时通过 `ardelva-shell-audio` 推送 16 kHz PCM。
  - `shell_call_alert({ title, body, path, meetingId? })`（Windows、Android）：团队 Huddle 来电高优先级系统提醒（Windows 弹出带「查看来电 / 拒绝」按钮的 `IncomingCall` 长驻 Toast 并闪烁任务栏；Android 使用 `CallStyle` 原生来电通知与铃声通道），点击拉起窗口并直达 `path`。
  - `shell_call_dismiss({ meetingId? })`（Windows、Android）：来电被接听、拒绝、挂断或他端接听后，清除 Android 来电通知并停止 Windows 任务栏闪烁。
  - `shell_huddle({ active, title, path })`（Android）：启停 `HuddleCallService`（`FOREGROUND_SERVICE_MICROPHONE`）前台服务，切后台/锁屏时保活 WebRTC 通话音频。
  - `shell_audio_route({ route, preferBluetooth? })` → 实际生效路由（Android）：切换通话音频输出（`speaker` / `earpiece` / `bluetooth`）；`preferBluetooth: true` 时若已连蓝牙耳机优先走蓝牙。
  - `shell_keepalive({ active, title })`（Android）：非 GMS / 国产机启停 `ImKeepAliveService`（`FOREGROUND_SERVICE_DATA_SYNC`，`START_NOT_STICKY`）后台保活服务，维持 OrgHub WebSocket 在线。
  - `shell_theme({ dark })`（Android）：随应用内深浅色主题同步更新系统状态栏与导航栏图标明暗。
  - `shell_change_server()`（Windows、Android）：从应用内「设置」进入壳内置的「更换服务器」页（内置页在已有保存地址时提供「取消」返回）。
  - `shell_request_notifications()`（Android）：登录成功后再触发一次 Android 13+ 系统通知权限申请。
  - `shell_notification_status()` → `{ granted }`（Android）：查询系统通知权限是否已开启。
  - `shell_open_notification_settings()`（Android）：跳转系统应用通知设置页。
  - `shell_busy({ busy, reason })`（Windows）：同步当前通话/录音进行状态，用于托盘「退出」和「更换服务器」二次确认保护。
  - `shell_quit()`（Windows）：用户在确认框确认后结束客户端进程。
  - `shell_push_info()` → `{ channel: "fcm" | "selfhost", token, environment }`（Android）：返回当前推送通道与令牌，由网页登记至 `/api/devices`。
- 退出登录和浏览器一样调用 `POST /auth/logout`，让服务器清除 Cookie 并撤销设备会话。固定令牌换得的加密 Cookie 有效期为 12 小时，每次请求重新核对令牌配置。退出只清除浏览器里的 Cookie，要统一撤销固定凭据需轮换配置。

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
- 预置的免费搜索 MCP（`MCPServer.defaultSearch: true`，固定 id `5EA4C400-0000-4000-8000-0000000000A1` = Exa、`…A2` = Parallel）每个账号都有：删除或改名称、地址的改动保存时被纠正回来（`delete` 仍会清掉它的密钥），只能改 `enabled`、`requiresApproval`、`headers` 和密钥 `mcp.<id>`。只在账号没有搜索类服务、也没有关掉 `search` 内置工具时使用。部署设置了 `DEFAULT_SEARCH_MCP=off` 时它们被移除，也加不进来。所以客户端以响应里的 `config` 为准。
- `settings` 按字段合并（值为 null 表示恢复默认）。`brand`（公司品牌，见「品牌」）整个替换，服务器会规整（颜色转成 6 位大写十六进制、去掉无效的 Logo 引用等），格式不对返回 400。`timeZone` 由服务端根据设备上报维护，这里改不了。
- `secrets` 是增量：给出的键覆盖，空字符串表示删除。键名与 iOS 钥匙串一致：`provider.<id>`、`service.<id>`、`tool.<id>`、`mcp.<id>`。密钥只写不读。
- 任何一项无效时整批不生效，返回 400。成功时返回同 `GET /api/config`，并向所有连接广播 `config_changed`。

iOS 的做法：记住上次和服务端一致的配置，本机保存后与之比较得出 ops；收到 `config_changed` 时先提交本机未提交的改动，再整体套用服务端返回的配置。第一次登录到已有配置的账号时以服务端为准，只把本机独有的条目加上去。

### `PUT /api/config`（旧版 App）
`{ "config": UserConfig, "secrets": {...} }` 整体替换配置（时区和设备工具除外），新客户端不要使用。

### 设备工具与时区
日历、提醒、定位、通知、剪贴板、打开链接这些只能在用户设备上做的事（`clientTools`），以及设备时区，不属于账号配置，由每台设备在 WebSocket `hello` 里上报（见下）。服务端把最近 90 天活跃设备的工具合并后提供给模型，调用时转交给其中**一台**设备执行（见「按设备路由」）。
```json
[{ "name": "reminders_create", "description": "...", "schema": { JSON Schema },
   "sideEffect": true, "requiresApproval": false }]
```

**设备工具标准**（`src/devicetools.ts` 的 `STANDARD_DEVICE_TOOLS`）：

| 工具 | 作用 | 副作用 |
|---|---|---|
| `calendar_list_events` | 列出系统日历里的事件（只读；日程建在 Ardelva 日历里，系统日历通过 CalDAV 读到，旧版 App 上报的 `calendar_create_event` 服务器不再使用） | 无 |
| `reminders_list` / `reminders_create` / `reminders_complete` | 提醒事项（没有系统提醒库的平台不上报） | 后两个有 |
| `schedule_notification` | 本地通知 | 有 |
| `clipboard_read` / `clipboard_write` | 剪贴板 | 写有 |
| `open_url` | 在设备上打开链接（网页、tel:、sms:、mailto:、地图），需要用户确认 | 有 |
| `get_current_location` | 当前位置 | |
| `search_places` / `geocode` / `travel_time` | 用设备自带地图搜索地点、地理编码、估算路程；只有当前地图服务是设备地图（Apple 地图）时才上报，其他地图服务由服务器直接调用 | |

- 各平台（iOS、将来的安卓、Mac、Linux 桌面）用同样的名字上报。**标准工具的说明、参数、副作用以服务器为准**，设备上报的 description / schema 会被替换；设备上报只表示「这台设备能做」。参数格式（例如时间都用本地时间 `yyyy-MM-dd HH:mm` 或 ISO8601）各平台要按标准实现。
- 不在标准里的工具原样使用，例如 `create_file`（服务端遇到 PDF 时转交设备生成；设备只需支持 format=pdf，也可以全部支持）。
- 尊重 `settings.disabledBuiltins`：用户关掉的工具不上报。
- 改标准时先改 `devicetools.ts`，再改各平台实现和这张表。

**按设备路由**：服务器合并工具时记下每个工具有哪些设备（`ClientToolSpec.devices`，最近活跃的在前），模型调用时选一台：
1. 只在在线（有 WebSocket 连接）的设备里选；都不在线时同样按下面的顺序选一台，并给它发推送（它没有登记推送时推给所有设备）。
2. 定位类工具（`get_current_location`、`travel_time`、`search_places`）优先手机（`platform` 为 ios / android），因为手机随身携带。
3. 其他工具优先发出这条消息的设备（用户消息的 `deviceId`，服务端在 `send` 时填写）。
4. 再退到最近活跃的那台。

选中的设备写在 `PendingCall.deviceId` / `deviceName` 里。客户端从 `hello_ack.sessionId` 得知自己的会话 id：`deviceId` 不为空且不等于自己时**不执行**（还没收到 `hello_ack` 时也先不执行，`hello_ack.runs` 里会再给一次）。`deviceId` 为空（旧版访问令牌上报的工具、`approval`）时任何设备都可以处理。网页版可以显示「这一步在某某设备上完成」，用户主动选择时也可以代为执行或跳过（服务器接受任何已登录设备的结果，先到为准）。

## 对话

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/conversations` | `[{ ...Conversation, "preview": "最后一条消息开头", "run": RunRecord\|null }]`，按 updatedAt 倒序 |
| POST | `/api/conversations` | 请求 `{ "id"?: UUID, "title"?: string }`，返回 Conversation。可以由客户端指定 id |
| POST | `/api/conversation-search` | `{query, trashed, paged: true, before?}` → `{hits: [{id, snippet}], next?}`。只搜索用户和助理正文。每批最多扫描 1024 条，处理 100 条候选。将 next 原样作为下次 before，按对话保留首次命中，next 缺省才表示全部完成。省略 paged 时合并最多 12 批，扫完返回去重数组，超出预算返回 409 提示升级。 |
| GET | `/api/conversations/:id` | `{ "conversation": Conversation, "messages": [ChatMessage], "run": RunRecord\|null }` |
| PATCH | `/api/conversations/:id` | `{ "title": "..." }` |
| DELETE | `/api/conversations/:id` | 删除对话并取消当前运行。若关联定时任务，必须附带对应的 `taskId`、`taskRevision`（旧记录为 0）与 `taskAction=pause` 或 `keep`，否则返回 409。任务获得新的空对话。 |
| POST | `/api/conversations/:id/send` | 发送用户消息并开始任务，见下 |
| POST | `/api/conversations/:id/cancel` | 停止任务 |
| POST | `/api/conversations/:id/tool-results` | 回传手机端工具结果 |
| POST | `/api/conversations/:id/approvals` | 回传确认结果 |

### `POST /api/conversations/:id/send`
```json
{ "message": ChatMessage }   // role 必须是 user；可带 attachments（云端附件结构）
```
对话不存在时自动创建。已有任务在跑时返回 409。响应 `{ "ok": true }`，之后的进展都通过 WebSocket 推送（同时也可以轮询 `GET /api/conversations/:id`）。

用户消息可以带 `effort`（`low` / `medium` / `high`）：用户手动选的思考强度，优先于服务器按问题的自动判断；不带或 null 表示自动。服务商不支持思考强度时忽略。

用户消息可以带 `context`（`MessageContext`，Agent 侧栏用）：`{ note?: { id, path }, selection?: 选中的文字, output?: "answer" | "note" | "new_note", anchor?: { selected, before, after } }`。服务端在这一轮的动态上下文里附上：这篇笔记的最新内容（这个对话里已经给过同一版本的只说「没有改动」，最多 2.4 万字）、它 `[[引用]]` 的附件清单、选中的文字，以及结果放哪的要求（`answer` 只回答不改笔记；`note` 用 `note_edit` 改这篇，照常需要用户确认；`note` 且带 `anchor`（网页点 ✨ 时记下的选区或光标，`before` / `after` 是前后各几百字原文）时，模型的回答本身就是要写在那个位置的内容（选中时是替换后的整段），不调用 note_edit，客户端按原文和前后文重新定位后显示改动、用户确认后写入；`new_note` 用 `note_create` 新建并注明来源）。带 `context.note` 新建的随心聊下 `subject: { kind: "note", id, path }`（`Conversation.subject`），笔记页的侧栏据此列出这篇的对话。表格页的侧栏带 `context.table`（见「表格」一节），新建的对话 `subject.kind` 是 `"table"`。

### `POST /api/conversations/:id/tool-results`
```json
{ "callId": "call_x", "requestId": "...", "text": "工具输出", "isError": false,
  "files": [OutputFile]   // 可选：手机生成的文件（没有 remoteKey，只在这台手机上有）
}
```

### `POST /api/conversations/:id/approvals`
`{ "callId": "call_x", "approved": true, "requestId": "..." }`

工具结果与审批都必须原样回传 pending 中的 requestId。标识不符或新请求缺失标识时返回 409，保留待处理项，刷新或升级客户端后继续。仅旧待办未分配标识时允许省略。设备按账号、对话和 requestId 去重，模型给出的 callId 可以跨轮次复用。

工具执行中的 `run.results` 用于展示进度，长正文可能仅含前 256 个 UTF-16 代码单元和省略号，文件与图片可省略。完整内容以结算时的 `message` 或重连快照为准。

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

### 检索命中后核对原文

个人库自动召回和 `memory_search` 返回索引片段。笔记命中附带 `note_read` 路径，当前对话仍持有的上传附件命中附带 `read_attachment` ID。跨对话的命中不授予原件读取权限。已知文件可直接用 `query` 查完整解析结果，并按位置核对命中片段。搜索原件不增加向量片段和重排候选数。企业库继续按组织授权和版本校验检索，不使用个人附件缓存。

### 在对话里读取上传的附件

普通对话有上传附件时，模型可用 `read_attachment` 读取本次和此前消息中的附件。直接上传无需先存进笔记库。长文档在模型请求中只显示带附件 ID 的预览，单份正文最多 6000 字符，多份按 18000 字符分配。完整读取和关键词搜索使用服务器保存的解析结果或原件。短文档保留原有输入方式。

- 不传参数列出当前对话的上传附件。传 `filename` 或 `attachment_id` 选文件，同名时按 ID 区分。工具不接受存储路径。
- 用 `query` 在文件或选定范围内搜索。按位置读取原文时去掉 `query`，清除旧的 `offset`。例如 `{"filename":"账单.xlsx","query":"尾款"}`，再用 `{"filename":"账单.xlsx","sheet":"明细","rows":"2300","columns":"B:D"}`。
- PDF 和 PPTX 用 `pages`，DOCX 用 `section`（标题文字）或 `paragraphs`，XLSX 用 `sheet`、`rows`、`columns`。范围和分段规则与下文 `note_read` 相同。单段最多 18000 字符，沿用相同参数并传入返回的 `offset` 可继续读原文或搜索结果。
- PDF 与 Office 的完整解析缓存跟随对话附件清理。旧附件有原件时可重新解析，只有预览时会注明可能不完整。普通文本从原件解码。图片仅搜索已有的 OCR 文字，扫描 PDF 可按页补识别，需要沙盒。

## 翻译、问答、语音

这些单次能力不经过 Agent 循环，也由服务器用**服务器上保存的密钥**调用第三方服务。客户端不需要持有任何 API Key，新设备登录后马上能用；调用也计入「外部 API 调用」统计。

- `POST /api/translate`：`{ "text", "target"?: "auto"|"zh-Hans"|"en"|…, "document"?: bool, "providerId"? }`。`target` 默认用设置里的 `translateTarget`，模型默认用 `translateProviderID`。`document: true` 时按段落切成约 3000 字的块逐块翻译，块之间输出 `\n\n`。
- `POST /api/ask`：`{ "prompt", "attachments"?: Attachment[], "providerId"? }`。不带工具的一次性问答（快捷指令、分享扩展）。附件先用 `POST /api/attachments` 上传。
- `POST /api/notes/ai-edit`：`{ "content": 笔记全文, "instruction": 指令, "from", "to": 选区（UTF-16 偏移，相等表示光标）, "path"?, "providerId"? }`。按指令修改笔记：选区和光标用 `⟦选中⟧…⟦/选中⟧`、`⟦光标⟧` 标给模型，模型只输出「原文 → 改后」替换块（`<<<<<<< 原文` / `=======` / `>>>>>>> 修改`），服务器套用（对不上时忽略标记、行尾空白再找；多处相同取离选区最近的；空行上插入自动补空行）。流式事件同上（delta 是模型的原始输出），最后 `done.text` 是 JSON `{ "content": 新全文, "summary": 一句说明, "failed": 没对上的原文片段[] }`；一处都没改成时返回 `error`。不保存，客户端预览后自己保存。

两者都返回 NDJSON 流（`application/x-ndjson`），每行一个事件：`{"delta":"…"}`（文字增量）、`{"progress":[已完成,总数]}`（只有 document），最后一行是 `{"done":true,"text":"完整结果"}` 或 `{"error":"说明"}`。客户端断开连接即取消。

- `POST /api/speech/transcribe?serviceId=<可选>`：请求体是录音（`Content-Type` 如 `audio/m4a`、`audio/webm`，最大 25 MB），返回 `{ "text" }`。用指定的或当前选中的语音识别服务（OpenAI 兼容转写、Deepgram）；热词（自定义热词 + 记忆里的人名地名）由服务器加上，识别结果按确认过的语音识别纠错替换（和会议转写一样）。
- `GET /api/speech/stream?serviceId=<可选>`（WebSocket，Web 与 App 共用）：笔记默认实时预览。聊天默认关闭实时连接和 HTTP 预览，用户可在本机开启。会议字幕有独立开关，默认关闭。服务端返回带有 opus: true 的 ready 且本机支持编码时，客户端先发 {"type":"opus"}，再发送压缩语音。否则发送二进制帧（16 kHz 单声道 PCM16，小端）、`{"type":"commit"}`（一句说完：浏览器的说话检测判断静音 500 ms，服务器马上让识别服务把这一句识别完，下一句等再有声音时开始，同一个连接）、`{"type":"end"}`（整个说完了），开头可以发 `{"type":"hello","partial":true}`（认 partial：服务器改发 `{"type":"partial","sentence","text"}`，第 `sentence` 句（从 0 数，第 n 句是浏览器第 n 个 commit 之前说的）现在的全文，覆盖显示，preview 的 `revision` 在每句内递增，`stable_chars` 是去掉语言标签并纠错后已稳定的前缀长度（Unicode 码点数）。即使文字不变也要更新稳定边界，后续快照可改写或缩短未稳定的尾部。`final: true` 表示上游这一段定稿，以定稿全文为准，硬切分段后同一句还可继续增长。重连后重新计数。兼容旧版，尚无稳定字时附带 `provisional: true`；不发 hello 的旧版照旧收 delta）；服务器回 `{"type":"ready","chunkMs"?,"mode"?}`（`chunkMs` 是上游确认的分段时长（未确认时用请求值），不代表灰字刷新间隔，`mode` 是识别服务确认的识别模式，例如 `preview` 或 `rolling`）、`{"type":"unavailable","reason","disabled"?}`（`disabled`：用户在识别服务里关掉了实时识别）、`{"type":"delta","text"}`（追加的文字，不回改；同样按识别纠错替换）、`{"type":"done","text"}`、`{"type":"error","message"}`，或者 unavailable（这个识别服务没有实时接口，客户端改用上面的整段识别）。服务器把声音转发给 OpenAI 兼容转写服务的 `{Base URL}/realtime`（vLLM 的实时接口，比如 `vllm serve` 部署的 Qwen3-ASR），只认 vLLM 的协议；默认（`SPEECH_REALTIME_MODE=auto`）Qwen3-ASR 使用 `{"type":"session.update","model":"Qwen3-ASR-1.7B","transcription_mode":"preview","input_audio_format":"pcm16"}`，保留配置的模型名、语言和热词，不发送 `chunk_duration_ms`。客户端的 Opus 在转发前解码。其他 vLLM 模型默认用 `rolling`。增强模式收到 `session.updated` 才发送音频，协商失败按 preview → rolling → 旧版依次回退；连不上、协议不对、模型不支持都算 unavailable，记 10 分钟。令牌可以放在查询参数 `token` 里（同 `/api/ws`）。
- `POST /api/tts`：`{ "text", "serviceId"? }`（最多 4000 字），返回音频（`audio/mpeg`）。用指定的或当前选中的朗读服务（OpenAI 兼容）。

Apple 语音识别、Apple 系统朗读是设备能力，仍在设备上做（服务器返回 409）。语音和朗读服务自己没填 Key 时，借用同一主机上的模型服务商的 Key。没有配置对应服务时返回 409，`{ "error" }` 是给用户看的说明。

## 文件（R2）

- `PUT /api/blobs/att/<文件名>`：上传附件相关的文件（旧接口：客户端自己解析附件时用，新客户端用 `POST /api/attachments`），请求体是原始字节，`Content-Type` 写真实类型。返回 `{ "key": "u/<用户>/att/<uuid>/<文件名>" }`。
- `GET /api/blobs/<key>`：下载（只能下载自己的 key）。生成的文件 key 形如 `u/<用户>/files/<uuid>/<文件名>`。

## 设备与推送

- `POST /api/devices` `{ "token": "<设备令牌或安装 ID>", "environment": "sandbox" | "production", "channel"?: "apns" | "apns_voip" | "fcm" | "selfhost", "platform"?: "ios" | "android" | "windows" | "web" }`
  - `apns`（默认）：iOS 标准 APNs Alert，用于离线任务、笔记提醒、团队 IM 消息，以及无 VoIP 令牌时的来电降级提醒。
  - `apns_voip`：iOS PushKit VoIP 令牌，**仅**路由 `call_invite`（来电响铃）与 `call_handled`（多端停铃），绝不推送普通文本通知。
  - `fcm`：Google Play Android FCM HTTP v1 令牌（服务端用服务账号 RS256 JWT 直连），普通消息带通知栏，来电与停铃走高优 `data-only` 消息。
  - `selfhost`：非 GMS / 国产 Android 自建保活登记，不走外部推送网关，依赖 OrgHub 持久 WebSocket 与前台保活服务。
- `DELETE /api/devices` `{ "token": "<设备令牌>" }`：主动注销失效或轮换前的令牌。
- 推送时机：任务完成、需要手机执行工具或确认、团队 IM 离线/@提醒、以及 Huddle 1:1 来电（不受桌面焦点抑制）与多端停铃。

## 记忆

`/api/memory/...`，见 `MEMORY_API.md`（个人记忆 + 工作知识两种 `kind`、页面修改建议、`/knowledge/rebuild`、`/migrate`；设计见 `docs/memory-cache.md`）。另有：
- `GET /api/speech-hints` → `{ "hints": ["词1", ...] }`（语音识别纠错的正确写法 + 自定义热词 + 记忆热词，已去重，最多 100 个；纠错见 `MEMORY_API.md`）

## 笔记库

用户的 Markdown 知识库，网页和 iOS 都能编辑，服务器汇总同步（`src/notes`）。每篇笔记有固定的 `id`（改名、移动不变）和递增的 `rev`（内容版本）；每次变化分配一个全局 `seq`。数据结构见 `protocol.ts` 的 `NoteMeta`、`NoteSaveBody`、`NoteSaveResult`。

路径规则：`/` 分隔，不以 `/` 开头，NFC，不含 `.` / `..` / 空段 / 以 `.` 开头的段，不含 `< > : " | ? *`；大小写不敏感地唯一（iOS 文件系统不区分大小写）。Markdown 以 `.md` 结尾，单篇不超过 1 MB；附件（图片等）不超过 20 MB。

| 接口 | 说明 |
|---|---|
| `GET /api/notes?since=<seq>` | `{ seq, changes: [NoteMeta] }`：`seq` 之后的全部变化，删除的带 `deleted: true`（墓碑）。第一次用 0。可选 `limit=1..512` 分页，返回 `more: true` 时用本页 `seq` 继续，拉完再上传 |
| `GET /api/notes/file?id=` 或 `?path=` | `{ note, content }` |
| `PUT /api/notes/file` | 保存 Markdown，body 是 `NoteSaveBody`。返回 `NoteSaveResult`，见下 |
| `DELETE /api/notes/file?id=&baseRev=` | 删除；`baseRev` 和服务器不一致（别处刚改过）返回 409。`?path=<文件夹>` 删除整个文件夹。同步客户端删除已跟踪的目录时传 `id` 和 `emptyOnly=1`，目录非空返回 409 |
| `PUT /api/notes/blob?path=&id=` | 上传附件，body 是文件内容，`Content-Type` 是文件类型。同路径覆盖 |
| `GET /api/notes/raw?id=` | 附件原文，支持可选 hash 校验和单段 Range（支持 bytes=start-end、bytes=start- 和 bytes=-N，成功 206，不可满足 416，多段回退 200）。原文（图片、PDF 内联显示，带 `download=1` 作为下载；一律 `CSP: sandbox`） |
| `POST /api/notes/import?name=&folder=` | 请求体是原始文件，单个文件最大 50 MiB，ZIP 最大 100 MiB。返回 `{ notes, files, tables, root, skipped, warnings, report?, document? }`。单独导入 PDF、PPT 或 PPTX 时可带 `direct=1`，成功后返回附件元数据 `document`，省去单独的清单笔记。其余导入保留原清单流程。 |
| `GET /api/notes/reading?id=&hash=` | 返回 `{page, marks:[{id,page,quote,comment,previous?}]}`，进度按当前内容版本读取，旧批注以 previous 标出原内容 hash，页码从 1 开始。 |
| `POST /api/notes/reading` | 传入 `{id,hash,change}`，change 为 `{page}`、`{add:{id,page,quote,comment}}` 或 `{remove:批注ID}`。新增使用客户端 UUID 去重，每文件最多 500 条。删除或恢复旧版本批注时在 change 中附 version（原 hash）。返回最新阅读记录。 |
| `POST /api/notes/brief` | 传入 `{id, hash, lang?, retry?}`，按当前文件内容与语言缓存。返回 `{summary, ai, partial, points:[{page,text}], folder?, automatic?}`，页码从 1 开始。模型不可用时 `ai=false`，仅列出可提取的原文片段。可选 ocr 字段含 pending、recognized 页数。retry 可触发扫描页补识别，每次最多 30 页，同实例同文件重试间隔 10 秒。超过 5 MiB 的旧版 PPT 跳过服务端解析。此接口只建议目录。网页仅为根目录新导入且内容明确匹配的文件自动调用现有 move 接口，带原路径与版本，支持撤销。 |
| `POST /api/notes/dir` | `{ path }` 新建空文件夹（有内容的文件夹不用建，由文件路径隐含） |
| `POST /api/notes/folder-icon` | `{ path, icon }` 设置文件夹图标（emoji 或内置图标名，`null` 去掉）→ `{ note }`；由文件路径隐含的文件夹会先建一行。图标随改名、移动跟着走 |
| `POST /api/notes/move` | `{ id 或 from, to }` 改名 / 移动笔记、附件或文件夹，返回 `{ moved, relinked }`。Markdown 改名后，其他笔记里指向它的 `[[链接]]` 一并改写（`relinked` 是被改写的笔记） |
| `GET /api/notes/backlinks?path=` | `[{ note, lines }]`：链接到这篇的笔记和链接所在的行；`path` 是附件时，列出用 `[[附件]]` / `![[附件]]` 引用它的笔记 |
| `GET /api/notes/search?q=` | `[{ note, snippet }]`：路径、标题、正文包含全部关键词 |
| `GET /api/notes/tags` | `[{ tag, count }]` |
| `GET /api/notes/revisions?id=`（`&rev=`） | 历史版本列表 / 某个版本的内容（最近 10 分钟的全留；更早的同一客户端连续自动保存每 10 分钟留一版，再往前最多 50 个） |
| `POST /api/notes/pdf-export` `{id, force?}` | 导出 PDF（后台任务）：马上返回 `{job: PdfExport}`。同一篇正在生成时返回那个任务；上次生成后笔记、读到的嵌入页面和图片、品牌设置、日期都没变时直接返回上次那份（`status: "done"`），`force: true` 时照样重新生成。没有沙盒时 503 |
| `GET /api/notes/pdf-export?id=<笔记>` | 这篇最近一次导出 `{job: PdfExport \| null}`；`stale: true` 表示生成之后改过 |
| `GET /api/notes/pdf-export/<任务>/file` | 下载生成好的 PDF（过期或不存在时 404）。每篇笔记只留最新一份，7 天后删除 |
| `GET /api/notes/pdf?id=` | 旧版客户端用：同步等生成完直接返回 PDF |
| `GET /api/notes/trash` | 回收站：`{days, entries: [{id, path, kind, deletedAt, expiresAt, count, size, items}]}`（顺带清掉过期的） |
| `GET /api/notes/trash/file?id=` | 回收站里一篇笔记删除前的内容 `{path, content}` |
| `POST /api/notes/trash/restore` `{ids}` | 恢复（`ids` 是回收站条目的 id）→ `{restored: [NoteMeta]}`；用原来的 id 复活，原位置被占时改名「名字 (恢复).md」 |
| `POST /api/notes/trash/purge` `{ids}` / `DELETE /api/notes/trash` | 彻底删除选中的 / 清空回收站 |
| `POST /api/notes/from-chat` | `{ convId, messageIds?, title?, folder?, path?, appendTo? }`：把几条消息（不给就是整段对话）存成新笔记（默认放在「AI 对话」文件夹，带 frontmatter），或追加到 `appendTo` 那篇的末尾。那一轮生成的文件（挂在工具结果消息上）复制进「附件」，写成 `![[文件名]]`。Markdown 保存为笔记，按完整路径嵌入，例如 `![[附件/译文.md]]` |
| `POST /api/notes/chat-files` | `{ convId, messageId }` → `{ names }`：把这条回答那一轮生成的文件复制进「附件」（同样内容不重复存），返回附件名，网页「插入到笔记」用 |
| `POST /api/notes/attach` | 存一个附件：JSON `{ key, filename }`（对话生成的文件，`key` 必须是自己的文件）或原始内容 + `?filename=` → `{ name }`。按内容去重，重名自动加序号。`.md` 和 `.markdown` 在「附件」文件夹里存为可编辑的 `.md` 笔记（上限 1 MB），仅复用该文件夹中内容相同的笔记 |
| `POST /api/notes/clip` | `{ convId?, markdown?, markdownKey?, verbatim?, title?, folder?, appendTo? }` → `SaveResult`。传 `markdown` 保存剪藏内容（附件先用 attach 存好，带来源对话属性），或传 `markdownKey` 将本人生成的 Markdown 文件原样存为新笔记（保留 frontmatter）。仅本机存储时先下载原文，再传 `markdown` 和 `verbatim: true` 保留原文。两种方式都可用 `appendTo` 追加到已有笔记 |

保存（`PUT /api/notes/file`）：
- 客户端带上 `baseRev`（改之前的版本，新建为 0）。和服务器一致就直接保存，`rev + 1`。
- 不一致（别处已经改过）：用 `baseRev` 那一版做三方合并。改的是不同段落就自动合并，返回 `merged: true` 和合并后的 `content`，客户端换成这份内容。
- 同一个客户端接连上传的各版是一条线：服务器给每一版记下写它的客户端（登录会话；网页每个标签页在 body 里再带一个 `client`，拼在会话后面）和合并前交上来的原文。`baseRev` 之后这个客户端自己又写过（上传成功了但客户端没记下新版本号，比如上传途中被取消），就用它最后一次交上来的原文做合并基准，后一版直接接着前一版，不会把自己上一版当成别处的修改；那之后别处的修改照常合并。
- 两边只是在同一处插入新行时都留下（服务器上已有的在前），但插入的是同一句话的不同版本（一行是另一行的开头）时算冲突。
- 改到同一处（或紧挨着）：服务器上的版本不动，提交的内容另存为「名字（冲突副本 设备 MM-DD HHmm）.md」，返回 `conflict`（副本的 `NoteMeta`）和服务器版本的 `content`。
- 新建时 `id` 可以由客户端生成（大写 UUID），离线新建的文件也能跟踪；路径上已有别的笔记时按上面的规则合并或另存副本。

链接和笔记结构（`src/notes/structure.ts`，iOS 的 `NoteStructure.swift` 同一套规则，用例在 `test/fixtures/note-structure.json`）：
- `[[笔记#标题]]` 指向一节（从这个标题到下一个同级或更高级的标题），`[[笔记#上级#标题]]` 按最后一段匹配；`[[笔记#^abc123]]` 指向段落末尾写了 ` ^abc123` 的那一段（表格的 ID 单独放在表格下一行）；`[[#标题]]` 指向本篇。标题按「去掉 `# | ^ : [ ]`、合并空白、不区分大小写」匹配。
- 保存时如果同一位置只有一个标题改了文字，其他笔记里的 `[[这篇#旧标题]]` 自动改成新标题（以保存者的设备名改写）；增删标题、一次改多个不处理。
- `NoteMeta.aliases`：frontmatter 的 `aliases` / `alias`（快速切换、`[[` 补全时也按别名找），没有时省略。
- `NoteMeta.icon`：笔记是 frontmatter 的 `icon`，文件夹是 `POST /api/notes/folder-icon` 设的（emoji 或内置图标名，见 `src/notes/icons.ts`；文件树、最近打开里显示在名字前面），没有时省略。

笔记有变化时服务端通过 WebSocket 发 `{"type":"notes_changed","notesSeq":N}`（不持久化，不带 `seq`），客户端收到后用 `since` 增量拉取。

模板和日记：`POST /api/notes/seed-templates` 在模板文件夹里放进默认模板（日记、会议、人、组织、项目、文档、博客、回顾、视图，每种类型一个），返回 `{ seeded: [路径] }`；服务器记着放过哪些名字，每个只放一次（删掉后不再补，以后新加的默认模板会补放一次）。设置在用户配置的 `settings` 里：`notesTemplateFolder`（默认「模板」）、`notesDailyFolder`（默认「日记」，空字符串为最外层）、`notesDailyFormat`（默认 `YYYY-MM-DD`，可以带 `/` 分文件夹）、`notesDailyTemplate`（默认「日记」）。模板变量、日期格式、插入时合并属性的规则见 `src/notes/template.ts`，用例 `test/fixtures/note-template.json`（iOS 对照同一组）。

属性（frontmatter）的解析和写回规则见 `src/notes/properties.ts`，用例 `test/fixtures/note-properties.json`：只支持一层的键值和列表，类型按值推断（文字、列表、数字、勾选、日期、日期时间），没改过的属性按原文写回。

待办：写法和 Obsidian Tasks 一样，`- [ ] 交报价单 ⏫ 🔁 every week ⏳ 2026-12-08 📅 2026-12-10`（📅 到期、⏳ 计划、🛫 开始、✅ 完成、➕ 创建、❌ 取消；优先级 🔺⏫🔼🔽⏬；🔁 重复规则 every day / every 2 weeks / every week on Monday, Friday / every weekday / every month on the 15th / every month on the last / every year，末尾 `when done` 从完成那天算，也认中文「每周一、五」「每月最后一天」「工作日」「完成后」）。勾选时加 `✅ 今天`；有 🔁 的在上面一行生成下一次（各日期按规则一起顺延，块 ID 留在原来那条）。笔记里的 ` ```tasks ` 代码块是查询（每行一个条件：`not done`、`done`、`due|scheduled|starts [on|before|after|on or before|on or after] today|tomorrow|2026-12-10`、`due this week|next week`、`no due date`、`has due date`、`path includes …`、`tag includes …`、`description includes …`、`priority is [above|below] high`、`limit 10`、`sort by due|priority|path`），各端显示查询结果。规则见 `src/notes/todo.ts`，用例 `test/fixtures/note-todo.json`（iOS 对照同一组）。

| 方法 路径 | 说明 |
| --- | --- |
| `GET /api/notes/tasks` | `{ today, tasks: [待办] }`，全部笔记里没完成的待办（模板文件夹除外）；`?all=1` 也包括完成和取消的。每条：`noteId, path, rev, line`（从 0 开始）`, raw, status, done, cancelled, text, due, scheduled, start, doneDate, created, cancelledDate, priority, recurrence, blockId, tags` |
| `POST /api/notes/tasks/undo` | 原样回传 toggle 或 date 返回的 undo。仅写后版本和被改动的行仍匹配时恢复原行，变化返回 409。 |
| `POST /api/notes/tasks/toggle` | `{ id: 笔记 ID, line, raw }` 勾选 / 取消勾选（`raw` 是那一行原文，行号挪了按原文找，找不到返回 409），返回保存结果 |
| `POST /api/notes/tasks/date` | `{ id, line, raw, field: "due"|"scheduled"|"start", value: "2026-12-10" 或 null }` 设置或去掉日期 |
| `POST /api/notes/tasks/add` | `{ text, due?: "2026-12-10", defaultDue?: "2026-12-09" }` 快速添加一条待办，写进今天手帐的「随手记」（没有手帐按模板新建）；没给 `due` 时末尾的 `@明天`、`@周五`、`@12-20` 当作到期日并从文字里去掉，没有 @ 时句子里的「后天」「周五」等也算（原文不动），还认不出但像是写了时间的（「月底前」）问一次模型；都没有时用 `defaultDue`。返回保存结果加 `line`（写进去的那一行） |
| `GET / POST / DELETE /api/notes/tasks/feed` | （旧功能，界面上已去掉，日历页直接显示到期日；已生成的地址照常可用）日历订阅地址 `{ url }`：GET 查看（没生成为 null），POST 生成或重新生成（旧地址立即失效），DELETE 停用 |
| `GET /api/cal/<id>/<令牌>.ics` | 订阅地址本身，不需要登录（凭令牌）：有到期日、没完成的待办作为全天事件（iCalendar），UID 按笔记和描述生成，改到期日不会变成新事件 |

日程块：笔记里的 ` ```calendar ` 代码块显示一段时间的日程（只读，数据实时来自日历，笔记里只存查询）。每行一个条件：时间 `today|tomorrow|yesterday|this week|next week|last week|this month|next month|next 3 days|2026-12-10|2026-12-10 to 2026-12-14`（也认 今天 / 明天 / 本周 / 下周 / 本月 / 未来 3 天，`至` `到` `~`；没写就是今天，最多 62 天，周一开始），`calendar includes 工作`（日历名，多行是「或」）、`title includes 评审`（标题或地点）、`hide all-day`、`hide declined`、`limit 10`。网页查服务器同步的日历（`GET /api/calendar/events`），iPhone 阅读模式查手机上的日历。日记模板里是 ` ```calendar\n{{date}}\n``` `（新建日记时换成那天的日期）。规则见 `src/notes/calquery.ts`，用例 `test/fixtures/note-calquery.json`（iOS 对照同一组）。用户没改过的旧版默认日记模板会自动升级成带日程块的（服务器和 iPhone 本机模式各做一次，改过的不动）。

页面类型：笔记的属性 `type` 是它的类型。内置 9 种（`src/notes/pagetypes.ts` 的 `BUILTIN_TYPES`）：手帐、会议、邮件（大类「记录」），人、组织、项目（「实体」），文档、博客（「作品」），视图、回顾（「视图」）。旧名字 `文章` 按 `文档` 处理（`TYPE_ALIASES`，页面索引和查询都换成新名字）；日记文件夹里（不含子文件夹）没写 type 的页面按「手帐」。模板文件夹里带 `type` 的模板就是那个类型的定义：模板属性 `大类`（记录 / 实体 / 作品 / 视图）、`助理`（写给助理的规矩）、`快捷指令`（列表）、`输出`（回答 / 写进这篇 / 新建笔记）覆盖内置的同名项，或定义一种新类型；套用模板时这四项不带进新笔记（`stripTypeKeys`，iOS 的 `NoteTemplates.swift` 同样处理）。模板变量支持日期偏移 `{{date-6}}`、`{{date+1:M-D}}`。`GET /api/notes/types` → `{types: PageType[]}`。

子页面：页面属性 `上级: "[[某篇]]"` 表示它是那篇的子页面（wiki 式本地链接，和文件夹无关；`src/notes/pages.ts` 的 `PARENT_KEY` / `parentTarget` / `withParent`）。` ```pages ` 查询 `children|子页面: this` 列出上级是这篇的页面；助理侧栏带上这篇时会告诉模型它的上级和子页面；`note_create` 多一个可选参数 `parent`（写进「上级」）。类型的默认文件夹：模板属性 `文件夹`（也是定义类型用的属性，套用模板时不带过去），内置类型默认放同名文件夹（`BUILTIN_FOLDERS`），`PageType.folder`；网页新建页面时用它决定默认位置。`POST /api/notes/today` → `{note}`：今天的手帐，没有就按日记模板新建（网页首页用）。

回收站：`DELETE /api/notes/file` 照旧同步成一条删除（客户端看到的是墓碑），但删除前的内容和附件文件留在服务器的回收站（`note_trash` 表），保留天数是设置 `notesTrashDays`（7、30〔默认〕、90，-1 = 一直保留），过期由 alarm 彻底删除。一次删除算一项（删文件夹时连同里面的内容；手机上逐个删掉的文件和随后删掉的文件夹在 2 分钟内也合成一项）。恢复时同一个 id 以新的 rev 复活，各端按普通更新下载；已删除的 id 又被别处写回来时，回收站里那条作废。

附件作为助理输入：`MessageContext.files`（笔记库附件的 id 列表）随侧栏消息发来时，服务器用对话附件的同一套解析（PDF、Office、文本、图片）把它们变成这条消息的附件发给模型；解析结果按附件内容 hash 缓存在 `note_extracts` 表，文件放在 R2 的 `u/<用户>/notes-x/` 下（删除对话时不删）。`note_read` 也能读附件，返回其中的文字。笔记、章节和附件均可用 `max_chars` 分段读取（默认和上限为 18000 字符），保持 `path` 和查询条件不变并传入上一段末尾的 `offset` 续读，省略时从头开始。笔记和对话上传的 PDF、Office、文本附件按完整可提取正文建关键词索引，纯图片不进。每份文档最多选 60 段生成向量，详见[覆盖范围与预算](../docs/memory-rag/document-read.md)。

笔记库中的 PDF、DOCX、PPTX、XLSX 另存完整解析结果，`note_extracts.att.documentKey` 仅在服务端使用。旧笔记附件在后台重新索引或首次通过工具读取时补建。随消息发送的预览仍限制在 20 万字符内，Excel 预览每张表最多 2000 行。工具读取完整解析结果，不受这两个预览限制。

| `note_read` 可选参数 | 范围与示例 |
| --- | --- |
| `query` | 在全文或选定范围内做忽略大小写的字面搜索。每个命中的页、段或单元格返回位置和首个匹配片段。读取原文时去掉 `query`，重置 `offset`。 |
| `pages` | PDF、PPTX 的页码，如 `"5-10"`。PDF 最初尝试 OCR 前 30 个缺少文字的页面。指定页码时可补识别，一批最多 30 个待识别页，需要启用沙盒。 |
| `paragraphs` | DOCX 的非空段落，如 `"8-12"`，标题、列表项、整张表各计一段。也可以用 `path="报告.docx#交付"` 选章节。 |
| `sheet`、`rows`、`columns` | Excel 工作表名、实际行号和列字母，可分别省略。例如 `{"path":"账单.xlsx","sheet":"明细","rows":"2001-2050","columns":"B:AD"}`。 |

页、段、行从 1 开始，范围包含两端。`offset` 从 0 开始，相对当前选择或搜索结果。`fetch_webpage` 同样接受 `query`，网上 PDF 还可使用 `pages`。

#### 个人轻应用

以下接口需登录。Demo 单点登录用户使用个人同步库时走相同接口。纯本机库的服务器数据接口仍返回 403。类型见 `src/apps/types.ts`。生成仅返回预览，保存的版本归当前账号所有。两者均不执行任务或授予权限。

| 请求 | 用途 |
|---|---|
| `POST /api/light-apps/generate` | 提交 `{sources,request,previous?,language?}`，返回 `{definition,bindings}`。可传入上次预览的定义 `previous` 进行修改。 |
| `POST /api/light-apps` | 提交 `{definition,bindings}` 新建。更新时同时提交 `id` 和当前 `version`。返回包含新版本号的 `SavedApp`。版本冲突返回 409。 |
| `GET /api/light-apps` | 返回 `{items: SavedApp[]}`，每个应用只列最新版本。 |
| `DELETE /api/light-apps?id=…&version=…` | 删除当前账号的应用。可选 version 为预期最新版本，冲突返回 409。一次事务清除所有版本、运行和成果索引、领取凭据。保留原表、对话和独立副本，已发布链接需另行撤销。 |

`sources` 包含三个数组，未选时传空数组。新建预览至少选一项素材。

- `questions` 每项为 `{conv,id}`，最多 20 项。服务端按用户消息 ID 读取选中的问题和该轮助理答复。
- `tables` 每项为 `{id,name,seq,view?,rows}`，其中 rows 为选中行 ID。生成和保存时按最新提交序号校验。空选区使用整视图，指定行必须仍存在且在视图内，否则返回 409。绑定的可选字段 `fields:{name?,value?}` 以本账号列 ID 指定名称和价格或链接列，不随分享发布。领取共享副本时仍严格核对所选资源的 seq。表格向模型提供表名、视图名、选中行数和列结构，不提供单元格值。
- `activities` 每项为 `{day,table,id}`，最多 20 项，按每日手帐核实。涉及修改或删除时须填写 `request`。合并后最多绑定 10 张表。

定义包含名称、输入字段、步骤和输出类型。个人表格绑定单独存储。保存接口不接收原始对话作为素材，保存前仍需检查生成文本和默认值中的个人信息。

##### 运行已保存的应用

| 请求 | 用途 |
|---|---|
| `GET /api/light-apps/sources` | 返回当前账号的 `{seq,tables}` 供重新绑定，每张表包含 ID、名称、文本及数字列清单和带隐藏列 ID 的视图清单。更改绑定沿用更新应用接口。 |
| `POST /api/light-apps/runs` | 提交 `{run,id,version,values,trial}`。run 为每次新运行生成的 UUID。values 为按输入字段顺序填写的非空字符串数组。返回 `AppRun`。 |
| `GET /api/light-apps/runs?id=…&version=…` | 返回 `{item:AppRun或null}`，仅查询该版本最近一次正式运行。状态为 running、failed 或 done。 |
| `POST /api/light-apps/review` | 提交 `{run,token,rows,confirm}`。confirm 为 false 时保存修改后的预览并换发 token。为 true 时仅允许提交与当前预览完全一致的行，成功后 proposal.committed 为 true。 |

执行只使用服务端最新定义和绑定。整视图和指定行均按本次运行开始时的已提交数据读取，指定行按 ID 校验视图成员资格。运行期间或写入确认前表格发生变化会返回 409，需要重新运行。旧写入提案如缺少运行序号也须重新运行。通用应用每张表最多读取 100 行，指定行选区仍限 50 行。报价按每页 1000 行读取产品清单，运行时只校验所选明细。隐藏列、关联列不发送。输入和表格等序列化后合计上限 48,000 字符。通用应用使用当前模型，工具列表为空。只有搜索获客经逐次授权可由服务器查询网页。所有模式均无发信权限。版本或选区失效返回 409。

试跑不保存结果、创建对话或产生可提交的预览。正式运行按 run 去重，相同标识和参数返回已记录状态。成功后 conv 指向新对话，消息携带 `appRun:{id,version,run}`。永久删除该对话也清除对应运行记录。

表格输出跳过引用和表头，提取第一个非空 JSON 对象数组。null 表示空单元格，数字列接受有效数字字符串，文本列中的数字转为字符串。proposal.numericColumns 标记可编辑的数字列。更新预览时按列转换，确认时严格匹配预览。正式运行无法追加时返回 appendIssue。仅单表绑定且输出列匹配可见文本、数字列时提供追加预览，最多 50 行。确认时表格 ID 取自服务器记录。旧 token 或内容不匹配返回 409。相同确认重复提交返回已提交状态。

##### 专项应用和成果

定义新增可选的 `scenario`。未设置时沿用通用模式。预览可以切换应用类型，保存时验证输出、输入类型和绑定数量。从对话生成报价或获客应用后，在预览中选择要绑定的表和视图。

| 场景 | 参数和输出 |
|---|---|
| `quote` | 一张产品表。GET `/api/light-apps/runs?products=1&id=…&version=…` 取得 `products:[{id,name,cents}]`。列表跳过名称或价格无效的行。运行时若选中的产品已无效，报错包含产品名或行号。运行时 values 为客户信息，lines 为 1 到 30 项 `{product,quantity,percent}` 字符串。product 为行 ID，quantity 为正整数，percent 为 0 至 100 的成交比例，最多两位小数。服务器重新取价，金额以分计算，逐行四舍五入再求和，输出 PDF。 |
| `weekly` | 保存时清空表格绑定，运行时忽略旧版残留绑定。首个输入是日期，其余多行输入的标签为栏目名。至少填写一个栏目。仅发送已填材料给模型，固定输出顺序和缺失材料清单，生成 Markdown。 |
| `leads` | 一张客户表。values 依次为市场、客户类型、邮件语言和产品介绍。试跑和正式运行均需显式 `search:true`。服务器用前两项检索，最多取 10 个结果。优先使用已配置的搜索服务。账号没有自配服务时，从允许免额外审批的预置服务中优先选 Parallel，其次 Exa。遵守部署、组织和账号限制，失败后不跨服务重试。按公司名与整张个人客户表查重。无论路径深度，只有域名主体匹配公司名称且不属于已知名录或社交网站的链接才建立域名去重记录。结果 `leads:[{name,url,draft}]` 的 URL 仅取自搜索结果。正式运行允许用 `confirm:true` 追加原 proposal.rows 的非空无重复子集，禁止修改或新增候选值。 |

`AppRun.file` 可含 `{name,format,content}`。PDF 为 ASCII 序列化的完整文件，Markdown 为 UTF-8 文本。正式运行按次保留成果快照，`GET /api/light-apps/runs?run=…` 返回当前账号的 `{item}`，不存在时为 null。试跑文件随响应返回，不写入历史。对话消息的 appRun.filename 用于展示下载入口。

#### 每日手帐表格动态

每日手帐的表格动态由服务器按账号和提交时间派生，独立于日记正文。纯本机个人库不支持该接口。以下请求均需登录，返回 `{ enabled, items: TableActivity[], results?: ActivityResult[] }`，类型见 `src/tables/types.ts`。活动以 `table` 和 `id` 组合标识，表名取当前可见的表，`conv` 可指向原对话。results 指向当日正式运行的对话及文件，关闭记录或清除当天动态同时适用于这些引用，不删除运行成果。连续手动操作按 10 分钟间隔归组，同一动作按记录去重。

| 请求 | 用途 |
|---|---|
| `GET /api/journal/table-activity?day=YYYY-MM-DD` | 查看账号时区指定日期的动态 |
| `POST /api/journal/table-activity?day=YYYY-MM-DD` | 请求体 `{"enabled":false}` 关闭整个账号的新动态记录，传 true 重新开启，不补录 |
| `DELETE /api/journal/table-activity?day=YYYY-MM-DD` | 仅清除当日活动，保留记录设置、手帐正文、原表和行历史 |

今日手帐的随手记和随心聊（`src/notes/journal.ts`）：今天的日记（按日记设置的文件夹和文件名，类型「手帐」）里「## 随手记」（用户自己写的，助理的 note_jot 也记在这里）和「## 随心聊」（首页说的话，`POST /api/notes/journal` 记在这里；没有这一节时加在随手记后面）两节，每条一行 `- HH:MM 内容`（多行的后续行缩进两格）。`POST /api/notes/journal {text}` → `SaveResult`：在这一节末尾加一条（时间按请求设备的时区；今天的日记不存在就按日记模板新建；没有这一节就在「## 明天」前面或文末新建）。助理工具 `note_jot {text}` 记进「随手记」（不需要确认，只在用户明确让它记时用）。网页首页（`/`）是对话式的今日手帐：每条消息先 `POST /api/notes/journal` 记一条（客气话不记），再发给助理，对话的 `subject` 是今天的手帐，消息的 `context` 为 `{ note, output: "answer", source: "home" }`——服务器不附手帐全文，只告诉模型这条已经记进随心聊、不要再 note_jot。对话的 `subject.via` 记下从哪里开始：`home`（首页）或 `note`（笔记的助理面板），首页只接着 `via` 不是 `note` 的对话。网页编辑器在这两节的每条后面（悬停时）显示「转成页面 / 并入… / 写成博客」，点了把对应的话发给这篇旁边的助理侧栏（带上这一条作为选中文字、结果放「写进这篇」）。随心聊的一条先挑素材：`GET /api/notes/journal/chats?id=<手帐 id>` → `{ items: [{ id, convId, title, time, text, links }] }`，这篇手帐「随手记」「随心聊」里对得上最近 90 天首页某句话的条目（`id` 是那条用户消息，`text` 去掉了时间和 `→ [[…]]`，`links` 是条目后面已经加的 `→ [[页面]]`）。客户端默认挑同一次对话的几条，发出时 `context.chats` 是挑中的消息 id：服务器只把这几问连同助理对它们的回答附给模型（按对话分组、按时间排）；`chats` 是空数组时什么都不附。没有 `chats` 时（旧客户端），选中的文字对得上随心聊的一条就附上它所在的整次对话，请模型只用同一个话题的部分。以前放进去的日记模板有「## 随手记」、没有「## 随心聊」（或旧名「## 对话记」）的，在放模板（`POST /api/notes/seed-templates`）或新建今天的手帐时一次性在随手记后面补上「## 随心聊」（`withChatSection`，只做一次，记在 `notes_meta.daily_chat_v1`）。今天的手帐被新建时（`POST /api/notes/today`、`/notes/journal`，或客户端 `PUT /api/notes/file` 新建这个路径，比如删掉后重建），服务器把今天在首页发的用户消息（`context.source = "home"`，客气话除外）按时间补进「随心聊」（同一时间同样的话不重复），客户端新建时把补好的内容放在 `SaveResult.content`（`merged: true`）返回。首页按 `subject.id` 或 `subject.path` 是今天手帐的对话接着聊（手帐删掉重建后 id 变了也认）。过时的默认模板（`OBSOLETE_TEMPLATES`：待办、会议记录、读书笔记、周回顾、文章）在放模板时一次性移进回收站，不再自动升级旧版模板。助理侧栏的消息带上笔记时，服务器把这篇的类型、所属大类的规矩、页面里查询块的结果一起给模型。

页面查询块：笔记里的 ` ```pages ` 代码块列出符合条件的页面，每行一个条件（中英文键都可以）：`type|类型`（多个是「或」）、`folder|文件夹`、`tag|标签`、`links|链接到`（`this` = 这篇）、`where|条件`（`属性 = 值`，运算 `= != > < >= <= 包含`，可多行）、`from|从` / `to|到`（日期，值可以写 `this.属性`）、`days|最近`、`sort|排序`（`date` / `updated` / `created` / `title` / 属性名，`asc` / `desc`）、`limit|数量`（默认 50）、`view|显示`（`list|cards|timeline|table`）、`fields|列`（表格的列）。页面的日期是属性 `date` / `日期` / `start`，没有就用创建日期；模板文件夹不参与查询，也不列出查询块所在的这篇。`GET /api/notes/pages` → `{today, exclude, pages: PageEntry[]}`（id、path、title、type、props、tags、links、date、mtime、created、excerpt），网页拉一次在本地算（`src/notes/pages.ts` 的 `parsePageQuery` / `runPageQuery`，服务器给助理用同一套）；助理工具 `note_pages` 按同样的写法查询。

助理的待办工具：`note_tasks`（按 已过期 / 今天 / 明天 / 7 天内 / 以后 / 无日期 分组列出，或传 `query` 按上面的查询语法查）直接执行；`note_task_update`（勾选或改日期，行号从 1 开始）也直接执行。

Markdown 笔记进知识库（修改后约 30 秒建索引），记忆召回和 `search_memory` 的 documents 范围都包含笔记。助理的笔记工具：`note_search`、`note_list`、`note_read`（路径后加 `#标题` / `#^块ID` 只读那一节 / 那一段）、`note_create` 直接执行；`note_daily_append` 记到今天的日记（没有就按日记模板新建）；`note_append`、`note_edit` 改已有笔记的内容，直接写入（笔记有历史版本，可以退回）；`note_move`、`note_delete` 需要用户确认。改笔记内容、写表格行的工具标了 `reversible`：这一轮读过网页等外部内容时也直接执行（有历史版本和修改记录兜底），其他有副作用的工具照旧先确认。

## 表格

结构化数据（`src/tables`），和笔记库并行：每张表有带类型的列，一行是一条记录，存在用户自己的 SQLite（`tbl_tables`、`tbl_rows`）。表、列、行、视图的 id 都是服务器生成的短字符串（`t…`、`c…`、`r…`、`v…`）。

- **列** `Column`：`{ id, name, type, choices?, time?, format?, target?, inverse?, single?, formula?, description? }`。`type`：`text` 文本、`number` 数字、`date` 日期（`YYYY-MM-DD`，`time` 为 true 时 `YYYY-MM-DD HH:MM`）、`select` 单选、`multi` 多选（`choices: [{ name, color }]`，写入新值时自动加选项）、`checkbox` 勾选、`relation` 关联、`formula` 公式。`format: { style: plain|percent|currency, decimals, symbol }` 是数字和公式结果的显示方式。第一列是每条记录的名字（不能是关联列）。
- **关联**：`target: { table }` 指向另一张表的行，或 `{ note: true }` 指向知识库笔记（存笔记 id）。指向别的表时，目标表里自动建一列反向关联（两列的 `inverse` 互相指向），两边存的是同一份关联，改哪边都同步另一边；`single` 为 true 时只能关联一条。删除关联列时反向列一起删除；改成别的类型时对方那一列变成单向关联。
- **公式**（`src/tables/formula.ts`）：`{列名}` 引用同一行的列，`{关联列.目标列}` 取关联记录的值（一组）；运算 `+ - * / ^ & = <> < > <= >=`；函数 IF IFS SWITCH AND OR NOT IFERROR ISBLANK、SUM AVERAGE MIN MAX COUNT COUNTA ROUND ROUNDUP ROUNDDOWN ABS INT MOD POWER SQRT、CONCAT JOIN LEN UPPER LOWER TRIM LEFT RIGHT MID FIND SUBSTITUTE CONTAINS TEXT VALUE、TODAY NOW DATE YEAR MONTH DAY WEEKDAY DATEADD DATEDIF。读的时候算，不存；写错或循环引用时保存列返回 400；出错的格子在行的 `errors` 里（`#DIV/0!` 等）。列改名时本表和别的表公式里的引用跟着改。
- **行** `RowOut`：`{ id, rev, seq, created, mtime, values: { 列 id: 值 }, links: { 关联列 id: [{ id, title, missing? }] }, errors? }`。值：文本、日期、单选是字符串，数字是数字，多选和关联是数组，勾选是布尔；公式列是算好的值。写入时按列 id 或列名，值会规整成列的类型（`"1,200"`、`"¥88"`、`"15%"`、`"2026/1/5"`、`"2026年1月5日"` 都认），关联可以写目标记录的名字（第一列）或笔记标题；不合格时 400。改一行只写传上来的那几格（按格合并，后写的为准）。
- **视图** `TableView`：`{ id, name, filters: [{ column, op, value }], match: all|any, sorts: [{ column, desc }], hidden: [列 id], widths: { 列 id: 像素 } }`。`op`：`eq ne gt gte lt lte contains not_contains empty not_empty in`；多选、关联列的 `eq` 表示含有这一项；日期可以写 `today`、`today-7`、`today+30`。
- **限制**：每个用户最多 200 张表，每张表最多 120 列、20000 行，一格最多 10000 字。

| 接口 | 说明 |
|---|---|
| `GET /api/tables` | `{ tables: TableMeta[], trash, seq, suggestions }`（`suggestions`：`{ 表 id: 待确认的记录建议条数 }`）。`TableMeta`：`{ id, name, description, columns, views, rev, seq, created, mtime, rows }`（`rows` 是行数）；`trash` 是回收站里的表（`mtime` 是删除时间，30 天后彻底删除） |
| `POST /api/tables` | `{ name, description?, columns?: Column[] }`（列不带 id）→ `TableMeta`。同名时自动加编号 |
| `GET /api/tables/:id` | `TableMeta` |
| `PATCH /api/tables/:id` | `{ name?, description?, views? }`（`views` 整份替换，没有 id 的视图新建）→ `TableMeta` |
| `DELETE /api/tables/:id` | 进回收站；别的表指向它的关联列一起删除 |
| `POST /api/tables/:id/restore` | 从回收站恢复 |
| `POST /api/tables/:id/columns` | `{ column, after? }`（`column` 可带 `inverseName`：反向列的名字，默认是本表的名字）→ `TableMeta` |
| `PATCH /api/tables/:id/columns/:col` | 要改的字段；换类型时已有的值按显示的文字转换。改选项时可带 `renames: { 旧名: 新名 }`，已有的值跟着改，删掉的选项从值里去掉。关联列不能改目标 |
| `DELETE /api/tables/:id/columns/:col` | 删除列（至少留一列） |
| `POST /api/tables/:id/columns/order` | `{ ids }` 列的新顺序 |
| `GET /api/tables/:id/columns/:col/candidates?q=` | 关联列的候选：`{ items: [{ id, title }] }`（目标表的行或笔记） |
| `POST /api/tables/:id/query` | `{ view?, filters?, match?, sorts?, search?, offset?, limit?（≤1000，默认 200）, ids? }` → `{ total, rows: RowOut[] }`。给了 `view` 时用视图的条件，`filters`/`sorts` 优先 |
| `POST /api/tables/:id/rows` | `{ rows: [{ 列: 值 }], after? }` → `{ rows }`。`after` 是行 id，新行放在它后面，默认放最后；一次最多 1000 行 |
| `GET /api/tables/:id/rows/:row` | `RowOut` |
| `PATCH /api/tables/:id/rows/:row` | `{ values: { 列: 值 } }` → `RowOut` |
| `POST /api/tables/:id/rows/delete` | `{ ids, revisions?, seq? }` → `{ deleted }`。批量删除时提交同行序的版本及查询序号，有变化则整批返回 409。关联到这些行的地方一起断开 |
| `GET /api/tables/:id/history?row=&before=&limit=` | 行的修改记录，新的在前 → `{ entries: RowLogEntry[], more }`。`RowLogEntry`：`{ n, rowId, ts, action: add\|update\|delete, actor: user\|assistant\|suggestion\|import\|restore, title, fields: [{ id, name, old, value }]（显示用的文字）, undone, restorable, reason? }`。`row` 只看一行；`before` 是上一页最后一条的 `n`；`limit` 默认 50、最多 200。新增、修改、删除行都记（因为关联跟着变的对方那一行、导入整张新表不记），保留 90 天、最多 5 万条 |
| `POST /api/tables/:id/history/:n/restore` | 把那一次改动撤回去：新增的删掉，修改的改回去，删除的放回来（行 id 不变，关联两边都恢复）→ `{ ok, rowId }`。恢复本身也记一条（`actor: restore`）。已经恢复过、行或列已经不在时返回 400 |
| `GET /api/tables/:id/suggestions` | 助理从对话里提的记录建议（等用户确认）→ `{ suggestions: RowSuggestionView[] }`：`{ id, action: add\|update, rowId, rowTitle, missing（要改的行已经不在）, fields: [{ id, name, old, value }], reason, source（对话标题）, ts }`。`GET /api/tables` 的 `suggestions` 是各表的条数 |
| `POST /api/tables/:id/suggestions/:sid/accept` | 接受：写进表格（修改记录里 `actor: suggestion`）→ `{ row }` |
| `POST /api/tables/:id/suggestions/:sid/reject` | 忽略这条建议 |
| `POST /api/tables/:id/rows/move` | `{ ids, before }`：拖动排序，放到 `before` 这一行前面（null 放最后） |
| `POST /api/tables/:id/sheets` / `PATCH /api/tables/:id/sheets` | 传 `{name}` 新增同工作簿工作表或重命名当前工作表。成员元数据为 `workbook:{id,name,sheet,position}`，表和视图 ID 保持独立，删除和恢复沿用表接口 |
| `PATCH /api/tables/:id/workbook` | 传 `{name}` 修改整个工作簿名称 |
| `GET /api/tables/:id/export?format=csv\|xlsx&view=` | XLSX 未指定 view 时导出整个工作簿，包含工作簿内可转换的公式与关联。指定 view 时仅导出当前工作表筛选、排序后的可见列。跨工作簿引用仅导出显示值。CSV 带 BOM |
| `POST /api/tables/import?filename=&name=&sheet=&plan=` | 请求体是 CSV / TSV / .xlsx 文件，新建一张表导入 → `TableMeta`。不带 `plan` 时第一行是列名，类型按内容推断；带 `plan`（`ImportPlan` 的 JSON）时按方案导入 |
| `POST /api/tables/import?filename=&workbook=1` | 多工作表 XLSX 跳过开头的空行和空列，按首个非空行的列名导入同一工作簿，范围为非空可见工作表。返回第一张表及 `tableIds`、`workbook`。支持直接引用、四则运算、ROUND、精确匹配的 VLOOKUP / XLOOKUP、跨工作表整列 INDEX/MATCH 精确查找和单列区域的 SUM、AVERAGE、MIN、MAX、COUNT。整列查找覆盖新行，固定范围按原始行号绑定到记录 ID。混合公式列保留手填数字和空单元格，无法转换的公式保留已保存的值或公式文本。 |
| `POST /api/tables/import/preview?filename=&sheet=` | 请求体同上，只预览不导入 → `{ sample: [{ index, cells }]（前 25 行和最后 5 行，带行号）, totalRows, width, plan, workbook?: { sheets, linked, staticCells } }`。`plan`（`ImportPlan`，见 `src/tables/importPlan.ts`）是程序猜的方案：`{ name, headerRow, skipRows, skipWhen, columns: [{ source, name, type, keep, time? }], note? }`——表头在第几行（上面的标题行不要）、跳过哪些行、某格正好是哪些文字的行跳过（「合计」）、每列叫什么、什么类型、要不要 |
| `POST /api/tables/import/suggest` | `{ preview }`（上面的预览，`plan` 可以是用户改过的）→ `ImportPlan`：请模型看预览提整理方案（`note` 是它的说明）。方案先校验（行号、列号在范围内，类型只能是文本、数字、日期、单选、多选、勾选，列名不重复），不合格时把问题告诉模型再试一次，仍不行返回 422。没有模型时 409 |
| `POST /api/tables/:id/formula/suggest` | `{ prompt, column? }`：一句话写公式。`column` 是正在编辑的公式列。→ `{ formula, name, explain, preview: [{ title, value }] }`（`preview` 是用前 5 行试算的结果）。公式先校验（能解析、不循环引用），不合格时把错误告诉模型再试一次，仍不行 422；不会改表 |
| `POST /api/tables/:id/import?filename=&sheet=` | 往已有的表追加，按列名对应 → `{ added, skippedCells, unknownColumns }` |
| `GET /api/tables/backlinks?note=` | 关联到这篇笔记的行：`{ links: [{ table, tableName, column, columnName, rows: [{ id, title }] }] }` |
| `POST /api/tables/view` | `{ spec: ViewSpecV1, page?: { offset } }` → `ViewResultV1`。唯一的动态视图接口；协议见 `src/views/protocol.ts` 和 `docs/architecture/views.md`。严格稳定 ID、字段裁剪、分组筛选；只读、同用户鉴权。 |
| `POST /api/tables/from-markdown` | 笔记里的 Markdown 表格转成表格（编辑器表格工具条上的「转成表格…」）：`{ name, markdown }` → `TableMeta`。表头是列名，单元格里的行内 Markdown 只留文字（加粗、代码、`[[笔记\|别名]]`、`[文字](地址)` 等），全空的行跳过，列的类型按内容推断（和导入 CSV 一样），重名时加编号。不是 Markdown 表格时 400。网页随后把笔记里的这张表换成 ```view 嵌入（可以撤销）；App 的编辑器（内置网页）同样，请求由 App 转给服务器 |
| `GET /api/tables/changes?since=` | 增量同步：`{ seq, tables（含 deleted）, rows（每行带 tableId、deleted，最多 2000 条）, more }`。`more` 为 true 时用返回的 `seq` 接着拉 |

表格页的助理侧栏：消息带 `context.table: { id, name, view?, rows? }`（`rows` 是勾选的行 id，最多 200 个）。服务器在这一轮的上下文里附上表结构、当前视图的筛选和排序，以及勾选的行（最多 50 行），没勾选时当前视图不超过 30 行就全部附上，否则只说行数、让模型用 `table_query` 查。新建的对话 `subject: { kind: "table", id, path: 表名 }`。「让助理添加行」和笔记助理面板的「加进表格…」都是发给助理的一条普通消息（把文字或附件按表的列整理成行，用 `table_insert` 加进去）。

App 里对话回复中的 ```view 块也用网页的图表组件画（内置网页 `reader.html`），取数的 `POST /api/tables/view` 由 App 转给服务器，「打开表格」打开 App 的表格页。

iPhone / iPad / Mac App 里的表格页和笔记里嵌入的表格，是网页端同一套代码（内置网页 `tables.html`、`editor.html`）：网页发出的 `/api/tables/…` 请求由 App 带上登录信息转给服务器，表格只在服务器上，本机模式下不能用。App 的表格页没有网页那样的助理侧栏：点 ✨ 时内置网页发 `agent` 消息（`{ id, name, view, viewName, rows }`），App 用自己的对话界面打开表格助理，消息带 `context.table`，和网页的侧栏一样。

助理的表格工具：`table_list`（说明里附上全部表格的名字、说明和列，助理据此知道该查哪张表）、`table_query`（筛选、排序、搜索，或者 `group_by` + `aggregates` 分组汇总；日期列可以写「列名:month」按月分组，也可以 year、quarter、week、day）、`table_export`（导出成对话里的文件）直接执行；`table_create`、`table_insert`、`table_update`、`table_import`（把对话里的 CSV / Excel 附件导入成表）有副作用，本轮读过外部内容后要用户确认；`table_alter`（改结构、删整张表）和 `table_delete_rows` 每次都需要用户确认。不让模型写 SQL：查询都是结构化的条件，由服务器执行。

## 日历聚合

服务器连接用户的 iCloud、飞书、其他 CalDAV 日历和 Google 日历（`src/calendar`），每 10 分钟同步一次（前 30 天到后 120 天，重复事件展开成每一次）存在用户的 SQLite 里，给网页显示、给助理查忙闲。手动修改直接写回原日历（CalDAV 带 `If-Match`，Google 带 etag），被别处改过时返回 409「这个事件刚在别处改过」。CalDAV 密码、Google refresh token 加密保存（和 API Key 一样用 `MASTER_KEY`）。

| 接口 | 说明 |
|---|---|
| `GET /api/calendar/accounts` | `{ accounts, calendars, prefs, agentCalendar, google, logs }`：账户（`id, kind: caldav/google, preset: icloud/feishu/other/google, name, username, emails, error, syncedAt`）、日历（`id, account, name, color, writable, enabled` 显示并同步、`busy` 计入忙闲、`primary`）、偏好、助理实际写入的日历 id、服务器是否配置了 Google 应用、最近 30 条修改记录 |
| `POST /api/calendar/accounts` | 添加 CalDAV：`{ preset: icloud\|feishu\|other, url?, username, password, name? }`，iCloud 固定 `https://caldav.icloud.com/`（要用 App 专用密码）；先连一次，能找到日历才保存。节假日类日历默认不计入忙闲 |
| `DELETE /api/calendar/accounts?id=` | 断开（只删本地同步的数据，不动原日历） |
| `POST /api/calendar/google` | `{ mail?: true }` → `{ url }`：Google 授权地址（`mail` 时顺便申请同一个账号的 Gmail 只读权限）。授权后回到 `/auth/google/callback?state=<用户 DO ID>.<一次性随机串>&code=`，Worker 转给用户的 DO 换 refresh token，再跳回 `/settings?google=ok|error&msg=说明#calendar`（从邮件发起的回 `#mail`）。授权按 Google 账号保存（`google_grants` 表，refresh token 加密存在 `google.<邮箱>`），日历和 Gmail 共用；带 `include_granted_scopes`，新授权包含以前给过的权限；日历和邮件都断开后才删掉并在 Google 撤销。旧版存在 `calendar.<账户 id>` 的授权第一次用到时搬过去 |
| `PATCH /api/calendar/calendars` | `{ id, enabled?, busy? }` |
| `PUT /api/calendar/prefs` | `{ workDays: [1..7], workStart, workEnd, lunchStart, lunchEnd, buffer: 0–60 分钟, agentCalendar: 日历 id 或 null（默认主日历：Google 主日历，或名叫「日历 / Calendar / Home」的）, agentWrite }` |
| `POST /api/calendar/sync` | 立刻同步全部 |
| `GET /api/calendar/events?from=&to=` | 毫秒，最多 100 天。`{ events, calendars, syncedAt }`；事件：`id, calendar, start, end, allDay, startDate, endDate`（全天，结束日期不含）`, title, location, description, status, transparent, organizer, isOrganizer, selfStatus`（别人的邀请里自己的回复 ACCEPTED/DECLINED/TENTATIVE/NEEDS-ACTION，其他为 null）`, attendees, recurring, agent`（助理建的）`, url` |
| `POST /api/calendar/events` | `{ calendar, title, start, end }` 或全天 `{ allDay: true, startDate, endDate }`，可带 `location, description` |
| `POST /api/calendar/draft` | 新建日程「助理填写」：`{ text, busy?: [{start,end}] }`（`busy` 是客户端本机日历的忙碌时段，毫秒，最多 500 段，和服务器同步的忙闲合在一起给模型参考）。返回 `{ draft: { title, allDay, start, end`（毫秒）或全天 `startDate, endDate`（结束不含）`, location, description, attendees, note } }`，只填表单、不建事件；说不清日期或时间返回 400。带 `classify: true` 时先让模型判断是待办还是日程（今天页、iOS「新建待办或日程」）：待办返回 `{ kind: "task", due }`（截止日期 `YYYY-MM-DD` 或 null），日程返回 `{ kind: "event", draft }` |
| `PATCH /api/calendar/events` | `{ id, scope: single\|series, notify, …要改的字段 }`。别人的邀请不能改（只能回复）；重复事件 `single` 改这一次（CalDAV 加 RECURRENCE-ID 例外，Google 改实例），`series` 只能改标题、地点、备注，改时间返回 400「请在原来的日历 App 里改」；`notify` 只对 Google 有效（`sendUpdates=all`） |
| `DELETE /api/calendar/events?id=&scope=&notify=1` | 重复事件 `single` 删这一次（CalDAV 加 EXDATE），`series` 删整个系列 |
| `POST /api/calendar/rsvp` | `{ id, status: ACCEPTED\|DECLINED\|TENTATIVE }`，只对别人发来的邀请 |
| `GET /api/calendar/freebusy?from=&to=` | 按天的忙闲：`{ days: [{ date, weekday, busy: [{start,end}], free: [{start,end}] }] }`（free 是工作时间里的空闲） |

助理的日历工具（只有连接了日历才出现）：`calendar_agenda`、`calendar_free_busy`、`calendar_find_slots`（按工作时间、午休、会议前后间隔，由代码算空档，对齐到 15 分钟）直接执行；`calendar_add_event`、`calendar_update_event`、`calendar_delete_event` 每次都需要用户确认，只写到助理的日历、只能改删自己建的事件（CalDAV 里是 `X-ARDELVA-AGENT:1`，Google 是 `extendedProperties.private.ardelva=agent`），不能邀请别人；设置里关掉「允许助理写日历」后只能查不能写。定时任务里调用写入工具时同样停在待确认，等用户批准。每次写入（人或助理）都记在修改记录里。

## 邮件待办

服务器每 10 分钟只读检查用户连接的邮箱（Gmail 可以用 Google 账号授权走 Gmail API，其他用 IMAP）（`src/mail`：`EXAMINE` 收件箱，`BODY.PEEK` 取信，不改已读状态），先按规则跳过群发、通知、自动回复、自己发的（标题里有账单、安全、报价等词的照样分析；Gmail 的推广 / 社交 / 论坛分类直接跳过），其余每 6 封一批交给用户的模型判断要不要跟踪。要跟踪的在 `邮件/邮件待办.md` 加一行待办（`- [ ] 回复张三：A 项目报价 [[邮件/…|详情]] 📅 到期日 ⏫`），并新建一篇详情笔记：摘要、建议操作、建议回复（带「在 Gmail 里回复」或 `mailto:` 链接）、Gmail 的原邮件链接、折叠的原文。到期日：邮件里有截止日期就用，安全事件当天，其他 2 个工作日后。同一会话（Gmail 按 thread id，其他按 References / In-Reply-To）后来的邮件补进原来那篇详情，原来的待办已完成才再加一行。第一次连接只看最近 3 天；每次最多 40 封；每天交给模型的邮件数有上限（默认 200）。模型出错时这批下次重试。密码加密保存（`MASTER_KEY`）。

- **回复后自动勾掉**：每次检查也看一眼「已发送」（IMAP 用 `LIST` 找带 `\Sent` 标记或常见名字的文件夹，例如 `Sent`、`已发送`；Gmail 查 `in:sent`，只取头部）。自己发出的邮件属于跟踪中的会话（Gmail 按 thread id，其他按 In-Reply-To / References 对上收到的邮件），并且晚于这个会话最后一封收到的邮件，就算回复过了：报价要求、项目需求、需要回复这三类的待办自动勾掉，详情笔记末尾加一段「已回复」。每个会话记一次（`mail_threads.replied_at`），对方再来信、又要处理时照常加新待办。账单、安全事件不因为回复而勾掉。
- **紧急邮件推送**：安全事件和高优先级的邮件（1 天内收到的），偏好 `push` 开着时（默认开）推送到登录了的 iPhone，通知带 `{ kind: "note", notePath }`，点开在「笔记」里打开详情。
- **助理查邮件**（连了邮箱才出现，结果标记为外部内容）：`mail_search`（`query, from, since, until, category, folder: inbox|sent, source: auto|records|mailbox, limit`）先查处理记录（已经分析过的邮件：摘要、分类、详情笔记路径），记录里没有、问的是已发送、或者时间早于开始记录的时候，自动直接搜邮箱：Gmail 用它自己的搜索（含正文）；IMAP 用 `SEARCH` 按发件人和日期，关键词在本地按主题筛（QQ / 163 等不支持中文全文搜索，所以不搜正文）。结果每封带 id：`g:<账户>:<Gmail id>` 或 `i:<账户>:<inbox|sent>:<uidvalidity>:<uid>`；`mail_read`（`id`）取全文。都是只读的，不能发信。

| 接口 | 说明 |
|---|---|
| `GET /api/mail` | `{ accounts, prefs, log, today, presets, google }`：账户（`id, preset, name, host, port, username, email, gmail, auth: password|google, error, checkedAt`）、偏好（`enabled, instructions, dailyLimit, folder, push`）、最近 50 封的处理记录（不含规则跳过的；`id, account, at, from, subject, verdict: todo/followup/ignored/limit/failed, category, reason, notePath`）、今天按 verdict 的计数、预设（gmail、qq、163、126、exmail、aliyun、feishu：`id, name, host, port`） |
| `POST /api/mail/google` | `{ calendar?: true, hint?: 邮箱 }` → `{ url }`：用 Google 账号连 Gmail 的授权地址（权限 `gmail.readonly`；`calendar` 时顺便连同一个账号的日历）。回调同上，回到 `#mail`。之后用 Gmail API 检查：按时间查收件箱（`in:inbox after:`，从上次查到的时间往前留 1 小时），已处理的按 id 跳过，推广 / 社交 / 论坛分类按标签跳过；`format=full` 取正文，不下载附件。已经用应用专用密码连过的同一个邮箱会改成 Google 授权 |
| `POST /api/mail/accounts` | `{ preset?, host?, port?, username, password, name? }`：先登录一次，成功才保存（失败 400，带针对邮箱服务商的提示）。只允许 SSL/TLS（993）；`localhost` / `127.0.0.1` 可以明文（测试用）。保存后马上检查一次 |
| `DELETE /api/mail/accounts?id=` | 断开（已生成的待办和笔记保留） |
| `PUT /api/mail/prefs` | `{ enabled?, instructions?（给模型的补充说明，最多 4000 字）, dailyLimit?, push?（紧急邮件推送） }` |
| `POST /api/mail/check` | 立刻检查全部账户：`{ processed, todos }` |

## 会议笔记

一场会议 = 一篇**会议笔记**（用户自己记）+ 一篇**转写稿**（录音逐段转写或导入的转写），两篇都是普通笔记、互相链接、进知识库（`src/meetings`）。会议笔记在「会议」文件夹（设置 `notesMeetingFolder`），frontmatter 有 `type: 会议`、`date`、`time`、`event`、`calendar`、`location`、`attendees`（知识库里认得出的人写成 `[[人]]`）、`组织`（参会人所属的组织，认得出时才有）、`transcript: "[[转写稿]]"`、`tags: [会议]`；转写稿在「会议/转写」，每段一行：`**[00:03:12] 我**：这一段说的话 ^t000312`（时间从这场会议第一次开始录音算起；「我」= 麦克风，「对方」= 共享的会议声音（网页共享标签页，或 Mac 录音助手录的电脑播放的声音），只录现场时不写说话人；块 ID 供纪要引用）。不往原日历里写任何东西。

| 接口 | 说明 |
|---|---|
| `GET /api/meetings` | `{ meetings: [Meeting] }`，`Meeting = { id, eventKey, title, start, noteId, notePath, transcriptId, transcriptPath, chunks: { pending, done, failed, recordedMs }, lastAt }`（路径为 null 表示那篇被删了；`lastAt` 是最后一段录音结束的时间，没录过为 null） |
| `POST /api/meetings` | 新建或找到已有的会议：`{ eventKey?, title?, start?, end?, allDay?, calendar?, location?, attendees?, people? }`（`people: [{ name?, email? }]` 是参会人的名字和邮箱，没有时按 `attendees` 的文字认人；认得出的参会人在会议笔记的 `attendees` 里写成 `[[人]]`，涉及的组织写进属性 `组织`，规则见 `src/notes/entities.ts`），或给已有笔记开会议记录 `{ noteId \| notePath }`（只在 frontmatter 加 `transcript`）。`eventKey` 网页是 `cal:<事件 id>`，iOS 是 `ek:<calendarItemIdentifier>:<开始毫秒>`；同一个 `eventKey` 只建一次，找不到时同标题、开始时间相差 1 分钟内的也算同一场。返回 `{ meeting, created }` |
| `GET /api/meetings/:id` | `{ meeting }`（转写进度） |
| `POST /api/meetings/:id/chunks?session=&track=me\|others\|room&seq=&at=&start=&duration=` | 一段录音（完整的音频文件，≤ 25 MB，`Content-Type` 是音频类型）。`at` 这一段开始的时间、`start` 这次录音开始的时间（毫秒）；同一 `session/track/seq` 重传会忽略。存进 R2（`u/<用户>/meetings/`），按 `at` 顺序逐段用当前的语音识别服务转写（热词加上会议标题、参会人），按时间插进转写稿；失败 30 秒起退避重试，5 次后在转写稿里留一行「（这一段没能转写：原因）」。识别服务对静音给出的套话会丢掉 |
| `POST /api/meetings/:id/audio?name=` | 导入音频：请求体是音频文件本身（默认最大 100 MB，`MAX_AUDIO_IMPORT_MB`），返回 `{ id, status: "pending" }`。服务器在沙盒里切成 30 秒一段后按录音的流程转写；进度看会议的 `imports: { pending, failed: [{ name, error }] }` 和 `chunks` |
| `DELETE /api/meetings/:id/audio` | 清掉切分失败的记录 |
| `POST /api/meetings/:id/import` | 导入转写：JSON `{ text }`，或文件本体（`?name=xx.txt\|.vtt\|.srt\|.docx`）。认识 WebVTT（`<v 说话人>`）、SRT，以及「张三 00:00:05」下一行是内容、「[00:01:23] 张三：内容」「张三：内容」等写法，插进转写稿 |
| `POST /api/meetings/:id/enhance` | 整理笔记（NDJSON 流，见「翻译、问答、语音」）：`{ content? }`（客户端编辑器里的当前内容，不给用服务器上的）。最后一行的 `text` 是 JSON `{ content, noteId, path, baseRev, sourceHash }`：服务器返回整理后的会议笔记全文。客户端核对笔记 ID、整理时使用的原文指纹（UTF-8 的 SHA-256 十六进制）和编辑器当前内容，三者匹配后自动写入并通过笔记编辑器保存，可撤销。断线恢复同样校验，原文改过或结果缺少指纹时保留当前笔记。用户写的每一条都保留，围绕它补充转写稿里的细节，也补上漏记的决定、数字、分工；不编造，听不清的写「（录音里没听清）」；待办写成 `- [ ] 张三：事情 📅 2026-12-09`（会上说了日期才加）；`[03:12]` 换成 `[[转写稿#^t000312\|03:12]]`；第一次整理时把原来的笔记放进末尾折叠的 `> [!note]- 我的原始记录`，再整理时原样保留它、只重写上面的部分 |
| `GET /api/meetings/:id/enhance` | 最近一次整理的状态：`{ status: "none" }`、`{ status: "running", started }`、`{ status: "done", result: { content, noteId, path, baseRev, sourceHash }, finished }` 或 `{ status: "failed", error, finished }`。整理是服务器后台任务：客户端断开（手机锁屏、切到别的 App）也会做完并存下结果，没有客户端在等时推送「会议笔记整理好了」；正在整理时再 `POST` 会接上那一次。客户端断线后用这个接口等结果 |
| `DELETE /api/meetings/:id/enhance` | 写入或取消后清掉结果；正在整理的做完后直接丢掉，不推送 |

录音保留（设置 `meetingAudioRetention`）：`0` 转写完就删（默认），`7` / `30` 天，`-1` 永久；过期的由 alarm 按最早过期的时间清理（清理失败一小时后再试）。转写进度变化时发 `meeting_changed` 事件。

## 品牌

账号设置里的 `settings.brand`（`src/notes/brand.ts` 的 `BrandConfig`，iOS `BrandSettings`）：
```json
{ "enabled": true,
  "colors": { "primary": "1E3A5F", "heading": "1E3A5F", "text": "333333", "link": "2E75B6", "tint": "EEF3F8", "accents": ["1E3A5F", "F28C28"] },
  "fonts": { "heading": { "latin": "Georgia", "cjk": "微软雅黑" }, "body": { "latin": "Calibri", "cjk": "微软雅黑" } },
  "logo": { "light": LogoRef, "dark": LogoRef },
  "header": { "left": "logo", "right": "title+date", "text": "", "firstPage": false },
  "footer": { "text": "内部资料", "showFolder": true, "showPageNumber": true },
  "company": "某某有限公司" }
```
颜色都是不带 `#` 的 6 位十六进制，可以不填；页眉两格取 `logo`、`title`、`date`、`title+date`、`text`、`none`。`enabled` 只管导出 PDF；「品牌」技能不管开关都读这里。`LogoRef = {hash, mime, name, size}`：`hash` 是文件内容的 SHA-256，`mime` 是 `image/png`、`image/jpeg`、`image/webp`、`image/svg+xml` 之一。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/brand/logo?name=` | 请求体是图片（不超过 2 MB，按内容识别格式；SVG 不能有脚本、`foreignObject`、事件属性、`javascript:` 和 ENTITY）。返回 `{logo: LogoRef}`。只存文件，要再用 `settings` 写进 `brand.logo` 才生效 |
| POST | `/api/brand/logo?note=<id>` | 把知识库里的一个图片附件复制成 Logo（「从品牌规范页导入」用），返回同上 |
| GET | `/api/brand/logo/<hash>` | 读 Logo 文件（`Content-Security-Policy: sandbox`） |
| GET | `/api/brand/logo/light`、`/api/brand/logo/dark` | 设置里当前的浅色 / 深色背景用 Logo，没有时 404 |

文件按哈希存在 R2 的 `u/<用户>/brand/`，上传时顺带删掉设置里不再引用、超过一天的旧文件。

## 技能

技能放在笔记库的「技能」文件夹（`技能/<文件夹>/SKILL.md` + 同一文件夹里的其他文件，Anthropic Agent Skills 格式：SKILL.md 开头 YAML 的 `name`、`description`，正文是做法）。文件本身就是笔记库里的笔记和附件，照常同步；下面的接口只是列出和导入。SKILL.md 里的 `[[链接]]` 引用技能文件夹以外的知识库页面和附件：`skill_load` 把引用的页面正文一起返回（最多 20 篇、共 4 万字），附件复制到沙盒的 `skills/<文件夹>/refs/`；引用的页面里再链到的附件（比如品牌规范页里的 Logo、模板）也一起复制。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/skills` | `{dir, skills: [{folder, name, description, path, id, files, size, mtime, source}], builtin: [{id, name, description, folder, installed, page}]}`，`source` 是导入来源（zip 文件名、GitHub 地址，内置技能是 `builtin:<id>`），自己写的为 null；`builtin` 是随应用发布的技能（名字和说明按账号语言），`page` 是它需要的知识库页面 |
| POST | `/api/skills/builtin` | `{id}`：添加内置技能（文件复制进技能文件夹，已有的整个换成内置版本）；技能需要的知识库页面（`page`）不存在时用模板新建，已有的不动。返回 `{imported, errors, created: [新建的页面路径]}` |
| POST | `/api/skills/import?filename=x.zip` | 请求体是 zip（`application/zip`）。包里每个带 SKILL.md 的文件夹装成一个技能，同名的整个替换（多出来的旧文件进回收站）。返回 `{imported: [技能], errors: [说明]}` |
| POST | `/api/skills/import` | JSON `{url}`：GitHub 公开仓库地址（`github.com/o/r`、`…/tree/<分支>/<路径>`、`…/blob/<分支>/<路径>/SKILL.md`、`o/r`），服务器从 codeload.github.com 下载 zip 后同上 |
| POST | `/api/skills/update` | `{folder}`：从 GitHub 导入的技能按原地址重新导入；内置技能恢复成内置版本 |
| DELETE | `/api/skills?folder=` | 整个技能文件夹移进回收站 |

助理这边：系统提示里列出每个技能的名字和说明；工具 `skill_load({name, file?})` 返回 SKILL.md 全文和文件列表，并把技能文件复制到这个对话的沙盒 `/workspace/skills/<文件夹>/`（`run_python` 里可以直接运行脚本、读模板）；传 `file` 时只读那个文件的文字。

## 最近打开

按账号同步的「最近打开」列表（笔记和对话，最新在前，最多 60 条），网页侧栏「最近打开」、⌘O 快速切换和 iOS 快速切换都按它排序。存在用户的 Durable Object 里（`src/recent.ts`）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/recent` | `{items: [RecentItem]}`。`RecentItem = {kind: "note" \| "conv", id, ts, path?}`：笔记带当前路径；已删除的笔记和对话不列出 |
| POST | `/api/recent` | `{kind: "note", id}` 或 `{kind: "note", path}`（服务器按路径找到笔记 id）或 `{kind: "conv", id}`：记一次打开，返回新的 `{items}`。笔记 / 对话不存在时 404 |

有变化时推送 `recent_changed` 事件（带完整的 `items`）。离线时客户端先用本机缓存，连上后重新 `GET`。类型见 `src/protocol.ts` 的 `RecentItem`、`RecentTouchBody`。

### 置顶

按账号同步的置顶笔记和对话（先置顶的在前，最多 50 条），列在手机主菜单和侧栏的最上面。和最近打开存在一起（`src/recent.ts`）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/pins` | `{items: [RecentItem]}`，`ts` 是置顶时间；已删除的笔记和对话不列出 |
| POST | `/api/pins` | `{kind, id}` 或 `{kind: "note", path}`，加 `pinned: false` 是取消置顶；返回新的 `{items}`。已经置顶的再置顶不改顺序；满了返回 400 |

有变化时推送 `pins_changed` 事件（带完整的 `items`）。类型见 `src/protocol.ts` 的 `PinBody`、`PinsChangedEvent`。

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
{ "type": "hello_ack", "seq": 1234, "runs": [RunRecord], "resync": false, "sessionId": "本设备的会话 id" }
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
| `notes_changed` | `notesSeq` | 笔记库有变化（不持久化），`GET /api/notes?since=` 增量拉取 |
| `pdf_export` | `job` | 后台导出 PDF 的状态变了（`pending` → `running` → `done` / `error`，不持久化）。`PdfExport`：`{id, noteId, path, title, status, error?, name?, size?, created, doneAt?, stale?}`。完成或失败时，发起导出的设备不在线就推送通知（`kind: "note"`，`notePath`），点开回到那篇笔记 |
| `note_suggestions_changed` | `noteIds`, `counts`, `newPages` | 页面修改建议有变化（不持久化）：打开着 `noteIds` 里某一页的客户端重新拉 `GET /api/notes/:id/suggestions`，`counts`（笔记 id → 条数）更新笔记列表的小圆点，见 MEMORY_API.md「页面上的建议」 |
| `calendar_changed` | | 日历同步或修改后有变化（不持久化），日历页重新拉取 |
| `tables_changed` | `tableId`, `tablesSeq` | 表格有变化（不持久化）：`tableId` 为 null 时是表格清单变了，否则是这张表的结构或行变了 |
| `mail_changed` | | 邮件检查有新结果或设置有变化（不持久化），设置页重新拉取 |
| `recent_changed` | `items` | 最近打开有变化（不持久化），整份替换本地列表（见「最近打开」） |
| `pins_changed` | `items` | 置顶有变化（不持久化），整份替换本地列表（见「置顶」） |
| `meeting_changed` | `meetingId` | 会议录音转写有进度（不持久化） |
| `error` | `message` | |

### 客户端处理手机端工具的流程

1. 收到 `client_call`（或连接时 `hello_ack.runs[].pending` 里有未处理的调用）。
2. `kind == client_tool`：`deviceId` 指定了别的设备时跳过（见「按设备路由」）；否则按 `name` 找到本地工具，用 `arguments` 执行（`confirm` 为 true 先确认）；结果 `POST tool-results`。
3. `kind == approval`：弹确认框，结果 `POST approvals`。
4. 同一个 `callId` 只处理一次（本地记一下已处理的 callId）。

消息和回传的类型定义在 `src/protocol.ts`（`HelloMessage`、`HelloAck`、`RunEvent`、`ClientCallEvent`、`PendingCall`、`ToolResultBody`、`ApprovalBody` 等）。iOS 的对应结构在 `Ardelva/Cloud/CloudModels.swift`，`test/protocol.test.ts` 检查两边字段一致（Swift 的字段 TS 里都有；Swift 解码时不可选的字段 TS 里必有且不为 null）。改协议时两边一起改，新平台的客户端照 `protocol.ts` 实现。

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
| PATCH | `/api/tasks/:id` | 仅发送有改动的 `title, prompt, schedule, notify, enabled`，同时在 `base` 传相应字段的原值。缺少 base 的旧版全量表单（同时提交 title、prompt 和 schedule）或字段冲突返回 409，否则返回 ScheduledTask |
| DELETE | `/api/tasks/:id?revision=…` | 按确认时的 revision 删除任务（旧记录为 0，对话保留），缺失或过期返回 409 |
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

- `GET /api/api-calls/summary?days=7`（1–30，账号时区的自然日，可加 `&period=1` 返回 `{since, items}`，明细复用 since。未传 period 时优先沿用旧客户端显式传入的 since 毫秒值）→ 按 kind + service + model + note 汇总，次数多的在前：
  ```json
  [{ "kind": "llm", "service": "Inkling 2 Small", "model": "inkling-2-small", "note": "对话",
     "calls": 31, "errors": 0, "avgMs": 1840, "p95Ms": 4200, "avgTtfbMs": 610,
     "bytesIn": 120394, "bytesOut": 88310, "inputTokens": 52000, "outputTokens": 3100, "cacheReadTokens": 40000,
     "lastAt": 1764800000000 }]
  ```
- `GET /api/api-calls?kind=&service=&model=&note=&errors=1&limit=100&since=` → 在分组内取最近的调用。空字符串按原值匹配，匹配 NULL 时传 `modelNull=1` 或 `noteNull=1`。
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

## 表格链接分享

与笔记共用 `POST /api/links/preview` 和 `POST /api/links`。表格传 `kind: "table"`，`source` 为 `表格ID:已保存视图ID`，创建和重新发布时需要预览返回的 `revision`。支持实时只读、固定快照和可更新快照。删除表格或该视图会撤销实时链接，快照需单独撤销。

公开内容的 `author` 为分享账号的显示名，无可公开名称时为 `null`。表格的 `blocks` 为空，`table` 包含视图名 `view`、可见列名 `columns` 和按视图筛选排序后的显示文字 `rows`。临时搜索与勾选不限制分享范围。仅存于设备的个人库不提供公开分享。

## 轻应用副本分享

Demo SSO 用户在「我的应用」取得接收码，创建者在「分享给同事」填写该码。创建链接时使用 `recipient`（接收者账号标识加用途前缀哈希后的 24 位十六进制字符串），`org` 留空。只接受已审核的非公开固定副本。接收码用于指定接收者，打开和领取都要核对登录身份，不接受客户端声明的查看者身份。链接不进入企业库，不创建组织成员或权限。链接撤销后，已领取的副本仍可使用。

Demo 本机库在当前浏览器的个人 SQLite 中保存应用及运行结果，不创建云端运行对话。由浏览器调用 `POST /api/light-apps/device`（`action` 为 generate、execute 或 search，`data` 为字符串）请求当前账号的模型或搜索，报价计算和客户查重在本机完成。通用应用运行会将绑定范围内可见数据交给模型。分享预览和创建时附带 `localCopy`，服务器重新校验定义并移除默认值。领取时浏览器重新读取受保护的快照，按本机表和视图校验后保存。切换到同步库不会自动迁移本机应用。

正式账号使用服务器个人库或同步库创建和接收。复用组织内部链接、成员校验、访问密码、过期时间、链接轮换和撤销。链接可交给所选组织内任何成员，不能公开。组织管理员可撤销链接。原作者后续更新、撤销链接或成员离开组织，都不修改接收者此前保存的独立副本。

| 请求 | 行为 |
|---|---|
| `POST /api/links/preview` | 提交 `{kind:"app",source,appVersion}`，source 是自己的应用 ID，appVersion 必须是当前保存版本。服务端生成副本预览和 revision。 |
| `POST /api/links` | 预览参数加 `{revision,mode:"fixed",public:false,org,reviewed:true}`，可设 password、expires。禁止实时分享、更新快照和夹带附件。应用在预览后改变时返回 409。 |
| `POST /api/links/read` | 传 key 和可选 password 或 ticket。按已登录身份校验组织成员资格或 Demo 定向接收者。返回的 content.app 含应用版本 version、脱敏 definition 和需重绑的表数 tables。外层 version 为链接版本。 |
| `GET /api/light-apps/sources` | 在接收者账号查询当前可选表格、视图和已提交序号。不使用原作者的表格与选区。 |
| `POST /api/light-apps/import` | 提交 `{key,ticket?,version,appVersion,reviewed:true,bindings:[{id,view,seq,fields?}]}`。服务端重新按接收者身份读固定快照，再核对每张表的归属、视图、版本和场景要求。只信任服务端定义。返回 `{id,existing}`，同一账号重复接收相同链接返回已有副本。 |

共享定义只含名称、参数名称和类型、执行说明、场景和输出格式。参数默认值清空。资源 ID 替换为占位符。参数名和应用名保留普通词汇，说明中较长的表名及默认值按匹配规则隐藏，短词需要作者核对。发布前发现疑似凭证、联系方式及网址会阻止发布。自由文本仍须人工复核。分享包不含原始对话、附件、手帐、运行记录、个人绑定、模型配置或凭证。

接收时不会运行应用。周报无需绑定。报价需要产品名称文本列和目录价数字列。获客需要客户名称和来源链接文本列。选择的是接收者自己的完整视图。获客运行仍按整张客户表在接收者账号查重，每次联网和表格追加各自确认。任何分享都不授予向原表读写或代原作者运行的权限。
